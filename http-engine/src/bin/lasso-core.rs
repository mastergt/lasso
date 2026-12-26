#[path = "../bindings.rs"]
mod bindings;
#[path = "../core/calendar.rs"]
mod calendar;
#[path = "../core/http.rs"]
mod http;
#[path = "../core/process.rs"]
mod process;
#[path = "../core/recovery.rs"]
mod recovery;

use serde_json::{json, Value};
use std::{
    cell::RefCell,
    collections::BTreeMap,
    io,
    os::unix::fs::{MetadataExt, PermissionsExt},
    path::PathBuf,
    rc::Rc,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{UnixListener, UnixStream},
    sync::{Mutex, Semaphore},
    time::timeout,
};

type Shared = Rc<RefCell<State>>;
#[derive(Default)]
struct State {
    calendar: calendar::Calendar,
    scheduler: process::reserve::Scheduler,
    streams: BTreeMap<u64, process::Channel>,
    web: http::Http,
}
fn invalid() -> io::Error {
    io::ErrorKind::InvalidInput.into()
}
fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

async fn request(
    mut socket: UnixStream,
    state: Shared,
    lock: Rc<Mutex<()>>,
    store: Rc<recovery::Store>,
) -> io::Result<()> {
    let mut line = Vec::new();
    timeout(
        Duration::from_secs(3),
        BufReader::new((&mut socket).take(1048576)).read_until(b'\n', &mut line),
    )
    .await??;
    if line.last() != Some(&b'\n') {
        return Err(invalid());
    }
    let req: Value = serde_json::from_slice(&line)?;
    let op = req["op"].as_str().ok_or_else(invalid)?;
    let id = req["id"].as_u64().unwrap_or_default();
    if op == "tap" {
        let mut rx = state
            .borrow()
            .streams
            .get(&id)
            .and_then(|c| c.subscribe(req["pid"].as_u64()?))
            .ok_or_else(invalid)?;
        while let Ok(data) = rx.recv().await {
            timeout(Duration::from_secs(2), socket.write_all(&data)).await??;
        }
        return Ok(());
    }
    let response = if op == "status" {
        if req["controller"] == true {
            let mut s = state.borrow_mut();
            s.scheduler.heartbeat();
            if let (Ok(_guard), Some(policies)) = (lock.try_lock(), req["policies"].as_object()) {
                if process::reserve::configure(&mut s, policies) {
                    store.dirty()
                }
            }
        }
        let s = state.borrow();
        let streams: Vec<_> = s.streams.values().map(|c| c.status()).collect();
        let results = if lock.try_lock().is_ok() {
            s.calendar.results()
        } else {
            vec![]
        };
        json!({"streams":streams,"http":s.web.status(),"recovery":store.status(),"reserve":s.scheduler.status(),"calendar":results,"corePid":std::process::id()})
    } else {
        let _guard = timeout(Duration::from_secs(4), lock.lock()).await?;
        // Persist stop intent first: a confirmed stop must survive power loss.
        let stopping = match op {
            "stop" if id > 0 => Some(id),
            "http"
                if req["action"] == "stop"
                    || (req["action"] != "ensure" && req["settings"]["enabled"] == false) =>
            {
                Some(0)
            }
            _ => None,
        };
        let mut result = if stopping.is_some() && store.save(&state, stopping).await.is_err() {
            Err(invalid())
        } else if op == "calendar" {
            state
                .borrow_mut()
                .calendar
                .sync(&req["tasks"])
                .map(|_| json!({"ok":true}))
        } else if op == "http" {
            http::change(&state, &req).await
        } else if id > 0 {
            process::change(&state, id, &req).await
        } else {
            Err(invalid())
        };
        if result.is_ok() {
            if store.save(&state, None).await.is_err() && op == "calendar" {
                result = Err(invalid());
            }
        } else if stopping.is_some() {
            store.dirty()
        }
        result.unwrap_or_else(|_| json!({"error":true}))
    };
    timeout(
        Duration::from_secs(3),
        socket.write_all(&serde_json::to_vec(&response)?),
    )
    .await??;
    Ok(())
}
async fn run(path: PathBuf, storage: Option<PathBuf>) -> io::Result<()> {
    let parent = path.parent().ok_or_else(invalid)?;
    let meta = std::fs::symlink_metadata(parent)?;
    let uid = unsafe { libc::geteuid() };
    if !path.is_absolute()
        || !meta.is_dir()
        || meta.uid() != uid
        || meta.permissions().mode() & 0o077 != 0
    {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let guard = std::fs::File::open(parent)?;
    use std::os::fd::AsRawFd;
    if unsafe { libc::flock(guard.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return Err(io::ErrorKind::AddrInUse.into());
    }
    if path.exists() {
        use std::os::unix::fs::FileTypeExt;
        if !path.symlink_metadata()?.file_type().is_socket() {
            return Err(invalid());
        }
        std::fs::remove_file(&path)?;
    }
    let listener = UnixListener::bind(path)?;
    let state = Shared::default();
    let store = recovery::Store::load(storage, &state).await?;
    let lock = Rc::new(Mutex::new(()));
    let limit = Rc::new(Semaphore::new(512));
    let mut tick = tokio::time::interval(Duration::from_millis(200));
    let mut flush = tokio::time::interval(Duration::from_secs(2));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            _=tick.tick()=>{
                if process::tick(&state){store.dirty()}
                calendar::tick(&state,&lock,&store);
                process::reserve::tick(&state,&lock,&store);
                http::tick(&state,lock.clone());
            }
            _=flush.tick()=>store.flush(&state,&lock),
            conn=listener.accept()=>{
                let Ok((socket,_))=conn else{continue};
                if !socket.peer_cred().is_ok_and(|cred|cred.uid()==uid)||limit.available_permits()==0{continue}
                let (s,l,cap,store)=(state.clone(),lock.clone(),limit.clone(),store.clone());
                tokio::task::spawn_local(async move{
                    let Ok(_permit)=cap.try_acquire() else{return};
                    let _=request(socket,s,l,store).await;
                });
            }
        }
    }
}
fn main() -> io::Result<()> {
    let path = std::env::args_os().nth(1).ok_or_else(invalid)?;
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    tokio::task::LocalSet::new().block_on(
        &rt,
        run(path.into(), std::env::args_os().nth(2).map(PathBuf::from)),
    )
}
