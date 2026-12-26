use super::*;
use std::{
    os::{fd::OwnedFd, unix::process::CommandExt},
    process::{Child, Command, Stdio},
    time::Instant,
};
use tokio::sync::{mpsc, oneshot};

#[derive(Default)]
pub struct Http {
    settings: Option<Value>,
    worker: Option<Worker>,
    retry: Option<Instant>,
    stopped: bool,
    recovering: bool,
    gaps: std::collections::BTreeSet<u64>,
    dropped: u64,
}
struct Worker {
    child: Child,
    tx: mpsc::Sender<Vec<u8>>,
    report: Rc<RefCell<(Instant, Value)>>,
    ack: Rc<RefCell<Option<oneshot::Sender<bool>>>>,
    started: u64,
}
impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
fn frame(id: u64, data: &[u8]) -> Vec<u8> {
    let mut buffer = Vec::with_capacity(data.len() + 12);
    buffer.extend_from_slice(&(data.len() as u32).to_be_bytes());
    buffer.extend_from_slice(&id.to_be_bytes());
    buffer.extend_from_slice(data);
    buffer
}
impl Worker {
    fn send(&self, msg: Value) -> io::Result<()> {
        self.tx
            .try_send(frame(0, &serde_json::to_vec(&msg)?))
            .map_err(|_| invalid())
    }
    fn configure(&self, s: &Value) -> io::Result<oneshot::Receiver<bool>> {
        let (tx, rx) = oneshot::channel();
        self.ack.replace(Some(tx));
        self.send(json!({"op":"configure","settings":s,"seq":1}))?;
        Ok(rx)
    }
    async fn bind(s: &Value) -> io::Result<Self> {
        let hosts = bindings::addresses(s)?
            .iter()
            .map(ToString::to_string)
            .collect::<Vec<_>>()
            .join(",");
        let (local, remote) = std::os::unix::net::UnixStream::pair()?;
        local.set_nonblocking(true)?;
        let (reader, mut writer) = UnixStream::from_std(local)?.into_split();
        let mut cmd = Command::new(std::env::current_exe()?.with_file_name("lasso-http"));
        cmd.arg(hosts)
            .stdin(OwnedFd::from(remote.try_clone()?))
            .stdout(OwnedFd::from(remote))
            .stderr(Stdio::null());
        unsafe {
            cmd.pre_exec(process::parent_guard());
        }
        let child = cmd.spawn()?;
        drop(cmd);
        let (tx, mut rx) = mpsc::channel::<Vec<u8>>(320);
        let report = Rc::new(RefCell::new((
            Instant::now(),
            json!({"channels":[],"families":[]}),
        )));
        let ack = Rc::new(RefCell::new(None));
        let worker = Self {
            child,
            tx,
            report: report.clone(),
            ack: ack.clone(),
            started: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64,
        };
        let mut lines = BufReader::new(reader).lines();
        let ready = timeout(Duration::from_secs(3), lines.next_line())
            .await??
            .ok_or_else(invalid)?;
        if serde_json::from_str::<Value>(&ready)?["ready"] != true {
            return Err(invalid());
        }
        tokio::task::spawn_local(async move {
            while let Some(bytes) = rx.recv().await {
                if !matches!(
                    timeout(Duration::from_secs(5), writer.write_all(&bytes)).await,
                    Ok(Ok(()))
                ) {
                    break;
                }
            }
        });
        tokio::task::spawn_local(async move {
            while let Ok(Some(line)) = lines.next_line().await {
                if let Ok(msg) = serde_json::from_str::<Value>(&line) {
                    if msg["seq"] == 1 {
                        if msg["families"].is_array() {
                            report.borrow_mut().1["families"] = msg["families"].clone();
                        }
                        if let Some(tx) = ack.take() {
                            let _ = tx.send(msg["ok"] != false);
                        }
                    } else if msg["channels"].is_array() {
                        report.replace((Instant::now(), msg));
                    }
                }
            }
        });
        Ok(worker)
    }
}
impl Http {
    pub fn snapshot(&self) -> Value {
        json!({"settings":self.settings,"stopped":self.stopped})
    }
    pub fn status(&self) -> Value {
        let mut channels = json!([]);
        let mut families = json!([]);
        if let Some(w) = &self.worker {
            let report = w.report.borrow();
            if report.0.elapsed() < Duration::from_secs(4) {
                channels = report.1["channels"].clone();
                families = report.1["families"].clone();
            }
        }
        json!({"settings":self.settings,"started":self.worker.as_ref().map_or(0,|w|w.started),"channels":channels,"families":families,"retry":self.retry.is_some(),"dropped":self.dropped})
    }
    pub fn control(&mut self, msg: Value) {
        if self.worker.as_ref().is_some_and(|w| w.send(msg).is_err()) {
            self.failed()
        }
    }
    pub fn data(&mut self, id: u64, bytes: &[u8]) {
        let Some(w) = &self.worker else { return };
        // Keep capacity for channel changes and ACL updates under overload.
        if w.tx.capacity() <= 224 {
            self.gaps.insert(id);
            self.dropped += bytes.len() as u64;
            return;
        }
        if self.gaps.remove(&id) {
            self.control(json!({"op":"reset","id":id}))
        }
        if self
            .worker
            .as_ref()
            .is_some_and(|w| w.tx.try_send(frame(id, bytes)).is_err())
        {
            self.failed()
        }
    }
    fn failed(&mut self) {
        self.worker.take();
        self.retry = Some(Instant::now() + Duration::from_secs(3));
    }
}
pub async fn restore(state: &Shared, entry: &Value) {
    let settings = &entry["settings"];
    if settings.is_null() {
        return;
    }
    let enabled = settings["enabled"] == true && entry["stopped"] == false;
    {
        let web = &mut state.borrow_mut().web;
        web.settings = Some(settings.clone());
        web.stopped = !enabled;
    }
    if enabled
        && change(state, &json!({"action":"apply","settings":settings}))
            .await
            .is_err()
    {
        eprintln!("lasso-core: HTTP restore deferred");
        state.borrow_mut().web.failed();
    }
}
async fn confirm(rx: oneshot::Receiver<bool>) -> io::Result<bool> {
    timeout(Duration::from_secs(4), rx)
        .await?
        .map_err(|_| invalid())
}
pub async fn change(state: &Shared, req: &Value) -> io::Result<Value> {
    let action = req["action"].as_str().ok_or_else(invalid)?;
    let s = &req["settings"];
    if action == "ensure" && state.borrow().web.settings.is_some() {
        return Ok(state.borrow().web.status());
    }
    if action == "stop" || s["enabled"] == false {
        let web = &mut state.borrow_mut().web;
        web.worker.take();
        web.stopped = true;
        web.retry = None;
        if action != "stop" {
            web.settings = Some(s.clone())
        }
        return Ok(web.status());
    }
    if s["enabled"] != true {
        return Err(invalid());
    }
    let requested = bindings::addresses(s)?;
    let same = state
        .borrow()
        .web
        .settings
        .as_ref()
        .and_then(|old| bindings::addresses(old).ok())
        .is_some_and(|old| old.iter().any(|a| requested.contains(a)));
    if same && action == "restart" {
        state.borrow_mut().web.failed()
    }
    let mut staged = if same && state.borrow().web.worker.is_some() {
        None
    } else {
        Some(Worker::bind(s).await?)
    };
    let rx = {
        let st = state.borrow();
        if let Some(w) = &staged {
            for c in st.streams.values() {
                if let Some(msg) = c.open() {
                    w.send(msg)?
                }
            }
        }
        staged
            .as_ref()
            .or(st.web.worker.as_ref())
            .ok_or_else(invalid)?
            .configure(s)?
    };
    match confirm(rx).await {
        Ok(true) => {}
        Ok(false) => return Err(invalid()),
        Err(e) => {
            if staged.is_none() {
                state.borrow_mut().web.failed()
            }
            return Err(e);
        }
    }
    let web = &mut state.borrow_mut().web;
    if let Some(w) = staged.take() {
        web.gaps.clear();
        web.dropped = 0;
        web.worker = Some(w)
    }
    web.settings = Some(s.clone());
    web.stopped = false;
    web.retry = None;
    Ok(web.status())
}
pub fn tick(state: &Shared, lock: Rc<Mutex<()>>) {
    let web = &mut state.borrow_mut().web;
    if web
        .worker
        .as_mut()
        .is_some_and(|w| w.tx.is_closed() || w.child.try_wait().ok().flatten().is_some())
    {
        web.failed()
    }
    if web.recovering || web.stopped || !web.retry.is_some_and(|t| t <= Instant::now()) {
        return;
    }
    web.recovering = true;
    let shared = state.clone();
    tokio::task::spawn_local(async move {
        let _guard = lock.lock().await;
        let settings = {
            let web = &mut shared.borrow_mut().web;
            web.recovering = false;
            if web.stopped || web.worker.is_some() {
                return;
            }
            web.retry = Some(Instant::now() + Duration::from_secs(3));
            web.settings.clone()
        };
        let _ = change(&shared, &json!({"action":"apply","settings":settings})).await;
    });
}
