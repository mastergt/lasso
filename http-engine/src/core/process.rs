use super::*;
use serde::Deserialize;
use std::{
    collections::VecDeque,
    os::{fd::OwnedFd, unix::process::CommandExt},
    process::{Child, Command},
    sync::Arc,
    time::Instant,
};
use tokio::sync::broadcast;
#[path = "reserve.rs"]
pub mod reserve;

#[derive(Deserialize, serde::Serialize)]
struct Source {
    uri: String,
    priority: u64,
    broken: bool,
    args: Vec<String>,
}
#[derive(Deserialize, serde::Serialize)]
struct Plan {
    id: u64,
    name: String,
    command: String,
    output: String,
    path: Option<String>,
    inputs: Vec<Source>,
}
struct Live {
    metrics: Metrics,
    child: Child,
    pid: u32,
    start: u64,
    last: Instant,
    progress: Option<u64>,
    running: Option<Instant>,
    frame: u64,
    time: u64,
    tap: broadcast::Sender<Arc<[u8]>>,
    terminating: Option<Instant>,
}
pub struct Channel {
    reserve: reserve::Checks,
    plan: Plan,
    live: Option<Live>,
    index: usize,
    failures: u32,
    retries: u64,
    recent: VecDeque<Instant>,
    retry: Option<Instant>,
    fallback: Option<usize>,
    stopping: bool,
    logs: VecDeque<(u64, String)>,
    lines: u64,
}
pub fn parent_guard() -> impl FnMut() -> io::Result<()> {
    let parent = std::process::id();
    move || {
        // Only async-signal-safe syscalls between fork and exec.
        unsafe {
            if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) != 0
                || libc::getppid() as u32 != parent
            {
                return Err(io::ErrorKind::Interrupted.into());
            }
        }
        Ok(())
    }
}
fn pair() -> io::Result<(UnixStream, OwnedFd)> {
    let (a, b) = std::os::unix::net::UnixStream::pair()?;
    a.set_nonblocking(true)?;
    Ok((UnixStream::from_std(a)?, b.into()))
}
fn busy(output: &str, except: Option<u32>) -> io::Result<bool> {
    if output.is_empty() {
        return Ok(false);
    }
    let tee = format!("|[f=mpegts]{output}");
    for row in std::fs::read_dir("/proc")?.flatten() {
        let Ok(pid) = row.file_name().to_string_lossy().parse::<u32>() else {
            continue;
        };
        if Some(pid) == except {
            continue;
        }
        if !std::fs::read_to_string(row.path().join("comm")).is_ok_and(|s| s.starts_with("ffmpeg"))
        {
            continue;
        }
        if let Ok(args) = std::fs::read(row.path().join("cmdline")) {
            if args
                .split(|b| *b == 0)
                .any(|a| a == output.as_bytes() || a.ends_with(tee.as_bytes()))
            {
                return Ok(true);
            }
        }
    }
    Ok(false)
}
impl Channel {
    pub fn schedule_outcome(&self, uri: &str) -> &'static str {
        if !self.plan.inputs.iter().any(|i| i.uri == uri && !i.broken) {
            "unavailable"
        } else if self.live.is_some() && self.plan.inputs[self.index].uri == uri {
            "priority"
        } else {
            "requested"
        }
    }
    pub fn snapshot(&self) -> Value {
        let resume = if self.live.as_ref().is_some_and(|l| l.terminating.is_none()) {
            Some(self.index)
        } else {
            self.fallback
        };
        json!({"plan":self.plan,"resume":resume,"fallback":self.fallback,"reserve":self.reserve.policy})
    }
    pub fn subscribe(&self, pid: u64) -> Option<broadcast::Receiver<Arc<[u8]>>> {
        self.live
            .as_ref()
            .filter(|l| l.pid as u64 == pid)
            .map(|l| l.tap.subscribe())
    }
    pub fn open(&self) -> Option<Value> {
        self.plan
            .path
            .as_ref()
            .map(|path| json!({"op":"open","id":self.plan.id,"name":self.plan.name,"path":path}))
    }
    fn log(&mut self, line: String) {
        if self.logs.len() >= 24 {
            self.logs.pop_front();
        }
        self.lines += 1;
        self.logs.push_back((self.lines, line));
    }
    pub fn status(&self) -> Value {
        let live = self.live.as_ref();
        let input = self.plan.inputs.get(self.index);
        let state = if self.stopping || live.is_some_and(|l| l.terminating.is_some()) {
            "stopping"
        } else if live.is_some_and(|l| l.running.is_some()) {
            "running"
        } else if live.is_some() {
            "starting"
        } else if self.retry.is_some() {
            "waiting"
        } else {
            "error"
        };
        json!({"number":self.plan.id,"state":state,"pid":live.map(|l|l.pid),"currentUri":input.map(|i|&i.uri),
            "inputNumber":input.map(|i|i.priority),"output":self.plan.output,"path":self.plan.path,"name":self.plan.name,
            "frame":live.map_or(0,|l|l.frame),"outTimeUs":live.map_or(0,|l|l.time),
            "metrics":live.map(|l|&l.metrics),
            "lastStartTime":live.map(|l|l.start),"lastProgressTime":live.and_then(|l|l.progress),
            "restartCount":self.retries,"errorCount":self.failures,"logs":self.logs,
            "broken":self.plan.inputs.iter().filter(|i|i.broken).map(|i|&i.uri).collect::<Vec<_>>()})
    }
    fn launch(&mut self, state: &Shared, forced: Option<usize>) -> io::Result<()> {
        self.reserve.confirmed = false;
        self.reserve.reset_quality();
        self.retry = None;
        let Some(index) = forced.or_else(|| self.plan.inputs.iter().position(|i| !i.broken)) else {
            self.retry = Some(Instant::now() + Duration::from_secs(60));
            return Ok(());
        };
        if busy(&self.plan.output, None)? {
            return Err(io::ErrorKind::AddrInUse.into());
        }
        self.index = index;
        let (progress, fd0) = pair()?;
        let (media, fd1) = pair()?;
        let (stderr, fd2) = pair()?;
        let mut cmd = Command::new(&self.plan.command);
        cmd.arg("-nostdin")
            .args(&self.plan.inputs[index].args)
            .stdin(fd0)
            .stdout(fd1)
            .stderr(fd2);
        let mut guard = parent_guard();
        unsafe {
            cmd.pre_exec(move || {
                guard()?;
                if libc::dup2(0, 3) < 0 || libc::dup2(1, 4) < 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let child = cmd.spawn()?;
        let pid = child.id();
        self.live = Some(Live {
            pid,
            child,
            start: now(),
            last: Instant::now(),
            running: None,
            progress: None,
            frame: 0,
            metrics: Default::default(),
            time: 0,
            tap: broadcast::channel(32).0,
            terminating: None,
        });
        let id = self.plan.id;
        for (stream, kind) in [(progress, 0), (media, 1), (stderr, 2)] {
            tokio::task::spawn_local(read(state.clone(), stream, id, pid, kind));
        }
        Ok(())
    }
    fn break_input(&mut self) {
        if self
            .plan
            .inputs
            .iter()
            .enumerate()
            .any(|(i, x)| i != self.index && !x.broken)
        {
            self.plan.inputs[self.index].broken = true;
        }
    }
    fn schedule(&mut self) {
        if self.failures >= 6 {
            self.retry = None;
            return;
        }
        self.retry = Some(Instant::now() + Duration::from_secs(1 << self.failures));
        self.failures += 1;
    }
}
#[derive(Default, serde::Serialize)]
struct Metrics {
    fps: Option<f64>,
    speed: Option<f64>,
    dropped: Option<u64>,
    duplicated: Option<u64>,
}
#[derive(Default)]
struct Progress {
    metrics: Metrics,
    frame: u64,
    time: u64,
}
impl Progress {
    fn line(&mut self, line: &str) -> Option<(u64, u64)> {
        let (key, value) = line.trim().split_once('=')?;
        match key {
            "fps" | "speed" => {
                let n = value
                    .trim()
                    .trim_end_matches('x')
                    .parse::<f64>()
                    .ok()
                    .filter(|v| v.is_finite() && *v >= 0.);
                if key == "fps" {
                    self.metrics.fps = n
                } else {
                    self.metrics.speed = n
                }
            }
            "drop_frames" => self.metrics.dropped = value.trim().parse().ok(),
            "dup_frames" => self.metrics.duplicated = value.trim().parse().ok(),
            "frame" => self.frame = value.trim().parse().ok()?,
            "out_time_us" | "out_time_ms" => self.time = value.trim().parse().ok()?,
            "progress" if value == "continue" || value == "end" => {
                return Some((
                    std::mem::take(&mut self.frame),
                    std::mem::take(&mut self.time),
                ))
            }
            _ => {}
        }
        None
    }
}
async fn read(state: Shared, mut stream: UnixStream, id: u64, pid: u32, kind: u8) {
    let mut buf = vec![0; 65536];
    let mut partial = Vec::new();
    let mut progress = Progress::default();
    while let Ok(n) = stream.read(&mut buf).await {
        if n == 0 {
            break;
        }
        let State { streams, web, .. } = &mut *state.borrow_mut();
        let Some(c) = streams.get_mut(&id) else { break };
        let Some(l) = c.live.as_mut().filter(|l| l.pid == pid) else {
            break;
        };
        if kind == 1 {
            if c.plan.path.is_some() {
                web.data(id, &buf[..n]);
                if l.tap.receiver_count() > 0 {
                    let _ = l.tap.send(Arc::from(&buf[..n]));
                }
            }
            continue;
        }
        for &b in &buf[..n] {
            if b != b'\n' && b != b'\r' {
                if partial.len() <= 1024 {
                    partial.push(b)
                }
                continue;
            }
            if !partial.is_empty() && partial.len() <= 1024 {
                let line = String::from_utf8_lossy(&partial);
                if kind == 2 {
                    c.log(line.to_string())
                } else if let Some((frame, time)) = progress.line(&line) {
                    let l = c.live.as_mut().unwrap();
                    l.metrics = std::mem::take(&mut progress.metrics);
                    if frame > l.frame || time > l.time {
                        l.last = Instant::now();
                        l.progress = Some(now());
                        l.frame = l.frame.max(frame);
                        l.time = l.time.max(time);
                        if l.running.get_or_insert(l.last).elapsed() >= Duration::from_secs(60) {
                            c.failures = 0;
                        }
                    }
                }
            }
            partial.clear();
        }
    }
}
fn terminate(l: &mut Live) {
    if let Some(at) = l.terminating {
        if at.elapsed() >= Duration::from_secs(3) {
            let _ = l.child.kill();
        }
    } else {
        unsafe {
            libc::kill(l.pid as i32, libc::SIGTERM);
        }
        l.terminating = Some(Instant::now());
    }
}
pub fn tick(state: &Shared) -> bool {
    let mut changed = false;
    let State { streams, web, .. } = &mut *state.borrow_mut();
    for (&id, c) in streams {
        if let Some(l) = &mut c.live {
            if l.running
                .is_some_and(|t| t.elapsed() >= Duration::from_secs(60))
                && c.fallback.take().is_some()
            {
                changed = true;
            }
            if let Ok(Some(exit)) = l.child.try_wait() {
                changed = true;
                let broken = exit.code() == Some(8) || l.terminating.is_some();
                c.live = None;
                web.control(json!({"op":"reset","id":id}));
                if !c.stopping {
                    if broken {
                        c.break_input()
                    }
                    c.schedule();
                }
            } else if l.last.elapsed() >= Duration::from_secs(30) || l.terminating.is_some() {
                terminate(l)
            }
        } else if !c.stopping && c.retry.is_some_and(|t| Instant::now() >= t) {
            changed = true;
            c.retries += 1;
            c.recent.retain(|t| t.elapsed() < Duration::from_secs(10));
            c.recent.push_back(Instant::now());
            if c.recent.len() >= 3 {
                c.break_input();
                c.recent.clear();
            }
            let fallback = c.fallback.take();
            if c.launch(state, fallback).is_err() {
                c.schedule()
            }
        }
    }
    changed
}
async fn stop(state: &Shared, id: u64) -> io::Result<()> {
    let start = Instant::now();
    loop {
        {
            let mut s = state.borrow_mut();
            let Some(c) = s.streams.get_mut(&id) else {
                return Ok(());
            };
            c.stopping = true;
            if let Some(l) = &mut c.live {
                terminate(l)
            } else {
                return Ok(());
            }
        }
        if start.elapsed() > Duration::from_secs(5) {
            return Err(io::ErrorKind::TimedOut.into());
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
}
pub async fn change(state: &Shared, id: u64, req: &Value) -> io::Result<Value> {
    apply(state, id, req, false).await
}
pub async fn scheduled(state: &Shared, id: u64, uri: &str, restart: bool) -> bool {
    if restart && stop(state, id).await.is_err() {
        return false;
    }
    let mut s = state.borrow_mut();
    let Some(c) = s.streams.get_mut(&id) else {
        return false;
    };
    let Some(index) = c.plan.inputs.iter().position(|i| i.uri == uri) else {
        return false;
    };
    let old = c.index;
    c.plan.inputs[..=index].rotate_right(1);
    for (n, item) in c.plan.inputs.iter_mut().enumerate() {
        item.priority = n as u64 + 1;
    }
    c.index = 0;
    c.fallback = None;
    c.reserve.pause();
    if !restart {
        return true;
    }
    c.stopping = false;
    c.failures = 0;
    c.recent.clear();
    if old != index {
        c.fallback = Some(if old < index { old + 1 } else { old })
    }
    if c.launch(state, Some(0)).is_err() {
        c.schedule();
        return false;
    }
    c.live.is_some()
}
pub async fn restore(state: &Shared, entry: &Value) -> io::Result<()> {
    let id = entry["plan"]["id"]
        .as_u64()
        .filter(|id| *id > 0)
        .ok_or_else(invalid)?;
    if state.borrow().streams.contains_key(&id) {
        return Err(invalid());
    }
    apply(state, id, entry, true).await.map(|_| ())
}
async fn apply(state: &Shared, id: u64, req: &Value, restoring: bool) -> io::Result<Value> {
    let op = if restoring {
        "ensure"
    } else {
        req["op"].as_str().ok_or_else(invalid)?
    };
    if op == "stop" {
        stop(state, id).await?;
        let mut s = state.borrow_mut();
        s.streams.remove(&id);
        s.web.control(json!({"op":"remove","id":id}));
        return Ok(json!({"ok":true}));
    }
    if op == "health" {
        let mut s = state.borrow_mut();
        let c = s.streams.get_mut(&id).ok_or_else(invalid)?;
        for input in &mut c.plan.inputs {
            if let Some(b) = req["values"][&input.uri].as_bool() {
                input.broken = b
            }
        }
        return Ok(json!({"ok":true}));
    }
    if op == "trial" {
        let (index, old) = {
            let s = state.borrow();
            let c = s.streams.get(&id).ok_or_else(invalid)?;
            let l = c.live.as_ref().ok_or_else(invalid)?;
            let index = c
                .plan
                .inputs
                .iter()
                .position(|i| req["uri"] == i.uri)
                .ok_or_else(invalid)?;
            if req["pid"] != l.pid
                || l.running.is_none()
                || l.terminating.is_some()
                || index == c.index
                || busy(&c.plan.output, Some(l.pid))?
            {
                return Err(invalid());
            }
            (index, c.index)
        };
        stop(state, id).await?;
        let mut s = state.borrow_mut();
        let c = s.streams.get_mut(&id).ok_or_else(invalid)?;
        c.stopping = false;
        c.fallback = Some(old);
        if c.launch(state, Some(index)).is_err() {
            c.schedule()
        }
        return Ok(c.status());
    }
    if !matches!(op, "ensure" | "start" | "restart") {
        return Err(invalid());
    }
    if op != "restart" {
        if let Some(c) = state.borrow().streams.get(&id) {
            if op == "ensure" || c.live.is_some() || c.retry.is_some() {
                return Ok(c.status());
            }
        }
    }
    let plan: Plan = serde_json::from_value(req["plan"].clone())?;
    if plan.id != id
        || plan.inputs.is_empty()
        || plan.command != "ffmpeg"
        || plan.inputs.iter().any(|i| {
            i.args.first().map(String::as_str) != Some("-progress")
                || i.args.get(1).map(String::as_str) != Some("pipe:3")
        })
    {
        return Err(invalid());
    }
    {
        let s = state.borrow();
        if s.streams.iter().any(|(&n, c)| {
            n != id
                && ((!plan.output.is_empty() && c.plan.output == plan.output)
                    || (plan.path.is_some() && c.plan.path == plan.path))
        }) || (!restoring
            && busy(
                &plan.output,
                s.streams
                    .get(&id)
                    .and_then(|c| c.live.as_ref().map(|l| l.pid)),
            )?)
        {
            return Err(io::ErrorKind::AddrInUse.into());
        }
    }
    let position = |value: &Value| -> io::Result<Option<usize>> {
        if !restoring || value.is_null() {
            return Ok(None);
        }
        let index = value
            .as_u64()
            .and_then(|n| usize::try_from(n).ok())
            .filter(|&n| n < plan.inputs.len())
            .ok_or_else(invalid)?;
        Ok(Some(index))
    };
    let resume = position(&req["resume"])?;
    let fallback = position(&req["fallback"])?;
    let reserve = if restoring {
        reserve::Checks::restore(&req["reserve"])
    } else {
        reserve::Checks::default()
    };
    stop(state, id).await?;
    let mut s = state.borrow_mut();
    let mut c = Channel {
        reserve,
        plan,
        live: None,
        index: 0,
        failures: 0,
        retries: 0,
        recent: VecDeque::new(),
        retry: None,
        fallback,
        stopping: false,
        logs: VecDeque::new(),
        lines: 0,
    };
    s.web
        .control(c.open().unwrap_or_else(|| json!({"op":"remove","id":id})));
    if c.launch(state, resume).is_err() {
        c.schedule()
    }
    let reply = c.status();
    s.streams.insert(id, c);
    Ok(reply)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn progress_only_on_completed_records() {
        let mut p = Progress::default();
        p.line("speed= 1.02x");
        p.line("fps=25.3");
        p.line("drop_frames=2");
        assert_eq!(p.metrics.speed, Some(1.02));
        assert_eq!(p.metrics.fps, Some(25.3));
        assert_eq!(p.metrics.dropped, Some(2));
        assert_eq!(p.line("frame= 43"), None);
        assert_eq!(p.line("out_time_ms=9900"), None);
        assert_eq!(p.line("progress=continue"), Some((43, 9900)));
        assert_eq!(p.line("progress=end"), Some((0, 0)));
    }
}
