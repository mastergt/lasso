use super::*;
use serde::{Deserialize, Serialize};
use std::{
    cell::Cell,
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    os::{fd::AsRawFd, unix::fs::OpenOptionsExt},
    sync::Arc,
};

const LIMIT: u64 = 64 * 1024 * 1024;
const FILE: &str = "recovery.json";

#[derive(Serialize, Deserialize)]
struct Snapshot {
    #[serde(default)]
    calendar: Value,
    version: u32,
    http: Value,
    streams: Vec<Value>,
}

struct Directory {
    path: PathBuf,
    lock: File,
}
impl Directory {
    fn open(path: PathBuf) -> io::Result<Self> {
        let lock = File::options()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
            .open(&path)?;
        let meta = lock.metadata()?;
        if !path.is_absolute()
            || meta.uid() != unsafe { libc::geteuid() }
            || meta.mode() & 0o077 != 0
        {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            return Err(io::ErrorKind::AddrInUse.into());
        }
        Ok(Self { path, lock })
    }
    fn read(&self) -> io::Result<Option<Snapshot>> {
        let file = match File::options()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(self.path.join(FILE))
        {
            Ok(file) => file,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e),
        };
        let meta = file.metadata()?;
        if !meta.is_file()
            || meta.uid() != unsafe { libc::geteuid() }
            || meta.mode() & 0o077 != 0
            || meta.len() > LIMIT
        {
            return Err(invalid());
        }
        let mut bytes = Vec::new();
        file.take(LIMIT + 1).read_to_end(&mut bytes)?;
        let snapshot: Snapshot = serde_json::from_slice(&bytes)?;
        if bytes.len() as u64 > LIMIT || snapshot.version != 1 {
            return Err(invalid());
        }
        Ok(Some(snapshot))
    }
    fn write(&self, data: &[u8]) -> io::Result<()> {
        if data.len() as u64 > LIMIT {
            return Err(invalid());
        }
        let tmp = self.path.join(".recovery.tmp");
        // The directory lock excludes concurrent writers, including a second core.
        if let Err(e) = fs::remove_file(&tmp) {
            if e.kind() != io::ErrorKind::NotFound {
                return Err(e);
            }
        }
        let mut file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&tmp)?;
        file.write_all(data)?;
        file.sync_all()?;
        fs::rename(tmp, self.path.join(FILE))?;
        self.lock.sync_all()
    }
}

#[derive(Default)]
pub struct Store {
    directory: Option<Arc<Directory>>,
    previous: RefCell<Vec<u8>>,
    dirty: Cell<bool>,
    saving: Cell<bool>,
    failed: Cell<bool>,
    skipped: Cell<usize>,
    restored: Cell<usize>,
}
impl Store {
    pub async fn load(path: Option<PathBuf>, state: &Shared) -> io::Result<Rc<Self>> {
        let Some(path) = path else {
            return Ok(Rc::default());
        };
        let dir = Arc::new(Directory::open(path)?);
        let store = Rc::new(Self {
            directory: Some(dir.clone()),
            ..Self::default()
        });
        match dir.read() {
            Ok(None) => {}
            Ok(Some(snapshot)) => {
                store.previous.replace(serde_json::to_vec(&snapshot)?);
                state.borrow_mut().calendar.restore(snapshot.calendar);
                for entry in &snapshot.streams {
                    if process::restore(state, entry).await.is_ok() {
                        store.restored.set(store.restored.get() + 1);
                    } else {
                        store.skipped.set(store.skipped.get() + 1);
                        eprintln!("lasso-core: skipped invalid channel in recovery file");
                    }
                    tokio::task::yield_now().await;
                }
                http::restore(state, &snapshot.http).await;
            }
            Err(_) => {
                eprintln!("lasso-core: invalid or unreadable recovery file; waiting for NestJS");
                store.skipped.set(1);
                // Preserve the damaged file for inspection. Never fall back to
                // an older snapshot that may include a manually stopped channel.
                let bad =
                    dir.path
                        .join(format!("recovery.invalid-{}-{}", now(), std::process::id()));
                if dir.path.join(FILE).symlink_metadata()?.is_file() {
                    fs::rename(dir.path.join(FILE), bad)?;
                    dir.lock.sync_all()?;
                } else {
                    return Err(invalid());
                }
            }
        }
        Ok(store)
    }
    pub fn status(&self) -> Value {
        json!({"enabled":self.directory.is_some(),"saved":!self.previous.borrow().is_empty(),
          "failed":self.failed.get(),"restored":self.restored.get(),"skipped":self.skipped.get()})
    }
    // Called with the mutation lock held. No disk I/O on the media loop.
    pub async fn save(&self, state: &Shared, stop: Option<u64>) -> io::Result<()> {
        let Some(dir) = self.directory.clone() else {
            return Ok(());
        };
        self.dirty.set(false);
        let bytes = {
            let s = state.borrow();
            let mut http = s.web.snapshot();
            if stop == Some(0) {
                http["stopped"] = json!(true);
            }
            let streams = s
                .streams
                .iter()
                .filter(|(id, _)| Some(**id) != stop)
                .map(|(_, c)| c.snapshot())
                .collect();
            serde_json::to_vec(&Snapshot {
                calendar: s.calendar.snapshot(),
                version: 1,
                http,
                streams,
            })?
        };
        if *self.previous.borrow() == bytes && !self.failed.get() {
            return Ok(());
        }
        let result = tokio::task::spawn_blocking(move || dir.write(&bytes).map(|_| bytes))
            .await
            .map_err(io::Error::other)
            .and_then(|v| v);
        match result {
            Ok(bytes) => {
                self.previous.replace(bytes);
                self.failed.set(false);
                Ok(())
            }
            Err(e) => {
                if !self.failed.replace(true) {
                    eprintln!("lasso-core: failed to persist recovery state")
                }
                self.dirty.set(true);
                Err(e)
            }
        }
    }
    pub fn dirty(&self) {
        self.dirty.set(true)
    }
    pub fn flush(self: &Rc<Self>, state: &Shared, lock: &Rc<Mutex<()>>) {
        if self.directory.is_none() || !self.dirty.get() || self.saving.replace(true) {
            return;
        }
        let (store, state, lock) = (self.clone(), state.clone(), lock.clone());
        tokio::task::spawn_local(async move {
            let _guard = lock.lock().await;
            if store.dirty.get() {
                let _ = store.save(&state, None).await;
            }
            store.saving.set(false);
        });
    }
}
