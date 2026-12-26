use super::*;
use serde::Serialize;
use std::process::Stdio;
#[path = "quality.rs"]
mod quality;

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_playable_tracks_confirm_a_probe() {
        assert_eq!(media(b"{}"), None);
        assert_eq!(media(br#"{"streams":[{"codec_type":"video","codec_name":"mjpeg","disposition":{"attached_pic":1}}]}"#),Some(false));
        assert_eq!(
            media(br#"{"streams":[{"codec_type":"audio","codec_name":"unknown"}]}"#),
            Some(false)
        );
        assert_eq!(
            media(br#"{"streams":[{"codec_type":"audio","codec_name":"aac"}]}"#),
            Some(true)
        );
    }
    #[test]
    fn failed_probe_resets_confirmation_and_schedule_blocks_return() {
        let mut checks = Checks::default();
        checks.policy.successes = 2;
        assert!(!checks.confirm(true, STABLE, 1000));
        assert!(!checks.confirm(false, STABLE, 1001));
        assert!(!checks.confirm(true, STABLE, 1002));
        assert!(!checks.confirm(true, Duration::from_secs(119), 1003));
        checks.policy.scheduled.push(1110);
        assert!(!checks.confirm(true, STABLE, 1004));
        assert!(!checks.confirm(true, STABLE, 1190));
        assert!(checks.confirm(true, STABLE, 1231));
    }
    #[test]
    fn snapshot_keeps_policy_without_transient_observations() {
        let mut c = Checks::restore(
            &json!({"preferred":"a","interval":3,"refresh":7,"scheduled":[],"inputs":["a","b"]}),
        );
        c.confirmed = 1;
        let restored = Checks::restore(&json!(c.policy));
        assert_eq!(restored.confirmed, 0);
        assert_eq!(restored.interval("a"), 3);
        assert_eq!(restored.interval("b"), 7);
        assert_eq!(restored.interval("removed"), 0);
        assert_eq!(Checks::restore(&Value::Null).interval("a"), 0);
    }
}

const GRACE: Duration = Duration::from_secs(30);
const STABLE: Duration = Duration::from_secs(120);
const LIMIT: usize = 1024 * 1024;

#[derive(Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Policy {
    #[serde(default)]
    monitor: bool,
    #[serde(default)]
    multicast: bool,
    #[serde(default)]
    failover: bool,
    target: Option<String>,
    #[serde(default = "five")]
    timeout: u64,
    #[serde(default = "two")]
    failures: u8,
    #[serde(default = "two")]
    successes: u8,
    refresh: u64,
    interval: u64,
    preferred: Option<String>,
    scheduled: Vec<u64>,
    inputs: Vec<String>,
}

#[derive(Default)]
pub struct Checks {
    streaks: BTreeMap<usize, i16>,
    pub policy: Policy,
    pub confirmed: u8,
    due: BTreeMap<usize, Instant>,
}
fn five() -> u64 {
    5
}
fn two() -> u8 {
    2
}
impl Checks {
    pub fn pause(&mut self) {
        self.reset_quality();
        self.confirmed = 0;
        self.due.clear();
        self.policy.preferred = None;
        self.policy.interval = 0;
        self.policy.failover = false;
    }
    pub fn reset_quality(&mut self) {
        self.streaks.clear();
        self.due.clear();
    }
    pub fn restore(value: &Value) -> Self {
        let policy = serde_json::from_value::<Policy>(value.clone())
            .ok()
            .filter(|p| p.refresh <= 86400 && p.interval <= 1440)
            .filter(|p| {
                (2..=15).contains(&p.timeout)
                    && (1..=10).contains(&p.failures)
                    && (1..=10).contains(&p.successes)
            })
            .unwrap_or_default();
        Self {
            policy,
            ..Self::default()
        }
    }
    fn interval(&self, uri: &str) -> u64 {
        if !self.policy.inputs.iter().any(|u| u == uri) {
            return 0;
        }
        if self.preferred(uri) {
            self.policy.interval
        } else {
            self.policy.refresh
        }
    }
    fn preferred(&self, uri: &str) -> bool {
        self.policy.interval > 0 && self.policy.preferred.as_deref() == Some(uri)
    }
    fn confirm(&mut self, success: bool, stable: Duration, current: u64) -> bool {
        self.confirmed = if success {
            self.confirmed.saturating_add(1)
        } else {
            0
        };
        self.confirmed >= self.policy.successes.max(1)
            && success
            && stable >= STABLE
            && !self
                .policy
                .scheduled
                .iter()
                .any(|t| t.abs_diff(current) <= 120)
    }
}
pub fn configure(state: &mut State, policies: &serde_json::Map<String, Value>) -> bool {
    let mut changed = false;
    for (id, c) in &mut state.streams {
        let Some(value) = policies.get(&id.to_string()) else {
            continue;
        };
        let mut next = Checks::restore(value);
        if state.calendar.paused(*id) {
            next.pause()
        }
        if next.policy != c.reserve.policy {
            c.reserve = next;
            changed = true;
        }
    }
    changed
}

struct Probe {
    child: Child,
    output: UnixStream,
    bytes: Vec<u8>,
    started: Instant,
    uri: String,
    id: u64,
    index: usize,
    pid: Option<u32>,
    cancelled: bool,
    timeout: Duration,
    timed_out: bool,
}

fn media(bytes: &[u8]) -> Option<bool> {
    let data: Value = serde_json::from_slice(bytes).ok()?;
    Some(data["streams"].as_array()?.iter().any(|s| {
        matches!(s["codec_type"].as_str(), Some("video" | "audio"))
            && s["disposition"]["attached_pic"] != 1
            && s["codec_name"]
                .as_str()
                .is_some_and(|v| !v.is_empty() && v != "unknown")
    }))
}

impl Probe {
    fn start(c: &Channel, index: usize) -> io::Result<Self> {
        let uri = c.plan.inputs[index].uri.clone();
        let (output, fd) = pair()?;
        let mut cmd = Command::new("ffprobe");
        cmd.args([
            "-v",
            "error",
            "-protocol_whitelist",
            "http,https,tcp,tls,udp,rtp,rtsp,rtmp,srt,crypto",
            "-analyzeduration",
            "1000000",
            "-probesize",
            "1048576",
            "-show_entries",
            "stream=index,codec_type,codec_name:stream_disposition=attached_pic",
            "-of",
            "json",
            "-i",
            &uri,
        ])
        .stdin(Stdio::null())
        .stdout(fd)
        .stderr(Stdio::null());
        unsafe {
            cmd.pre_exec(parent_guard());
        }
        Ok(Self {
            child: cmd.spawn()?,
            output,
            bytes: Vec::new(),
            started: Instant::now(),
            uri,
            id: c.plan.id,
            index,
            pid: c.live.as_ref().map(|l| l.pid),
            cancelled: false,
            timeout: Duration::from_secs(c.reserve.policy.timeout),
            timed_out: false,
        })
    }
    fn cancel(&mut self) {
        if !self.cancelled {
            let _ = self.child.kill();
            self.cancelled = true;
        }
    }
    // Never block the media loop waiting for a probe. Drain the socket even
    // after exit; Tokio may report readiness on the next tick.
    fn poll(&mut self) -> Option<Option<bool>> {
        if !self.cancelled && self.started.elapsed() >= self.timeout {
            self.timed_out = true;
            self.cancel()
        }
        if !self.cancelled {
            let mut buf = [0; 16384];
            loop {
                match self.output.try_read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) if self.bytes.len() + n <= LIMIT => {
                        self.bytes.extend_from_slice(&buf[..n])
                    }
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => return None,
                    _ => {
                        self.cancel();
                        break;
                    }
                }
            }
        }
        let exit = self.child.try_wait().ok()??;
        Some(if self.timed_out {
            Some(false)
        } else if self.cancelled || exit.code().is_none() {
            None
        } else if exit.success() {
            media(&self.bytes)
        } else {
            Some(false)
        })
    }
}

pub struct Scheduler {
    quality: quality::Supervisor,
    last: Instant,
    jobs: Vec<Probe>,
    checks: u64,
    returns: u64,
    errors: u64,
}
impl Default for Scheduler {
    fn default() -> Self {
        Self {
            quality: quality::Supervisor::default(),
            last: Instant::now(),
            jobs: Vec::new(),
            checks: 0,
            returns: 0,
            errors: 0,
        }
    }
}
impl Scheduler {
    pub fn status(&self) -> Value {
        json!({"active":self.jobs.len(),"checks":self.checks,"returns":self.returns,"errors":self.errors,"quality":self.quality.status()})
    }
    pub fn heartbeat(&mut self) {
        self.quality.cancel();
        self.last = Instant::now();
        for job in &mut self.jobs {
            job.cancel()
        }
    }
}
fn occupied(streams: &BTreeMap<u64, Channel>, uri: &str) -> bool {
    streams
        .values()
        .any(|c| c.live.is_some() && c.plan.inputs[c.index].uri == uri)
}

pub fn tick(state: &Shared, lock: &Rc<Mutex<()>>, store: &Rc<recovery::Store>) {
    let Ok(_guard) = lock.try_lock() else { return };
    let mut s = state.borrow_mut();
    let State {
        scheduler,
        streams,
        calendar,
        ..
    } = &mut *s;
    let online = scheduler.last.elapsed() < GRACE;
    if online
        && scheduler.jobs.is_empty()
        && !streams.values().any(|c| {
            c.reserve.confirmed > 0 || !c.reserve.due.is_empty() || !c.reserve.streaks.is_empty()
        })
    {
        return;
    }
    if !online {
        scheduler.quality.outputs(streams);
    }
    let mut switch = None;
    scheduler.jobs.retain_mut(|job| {
        if switch.is_some() {
            return true;
        }
        let busy = occupied(streams, &job.uri);
        let Some(c) = streams.get_mut(&job.id) else {
            job.cancel();
            return job.poll().is_none();
        };
        let valid = !online
            && !busy
            && !c.stopping
            && c.live.as_ref().map(|l| l.pid) == job.pid
            && c.plan
                .inputs
                .get(job.index)
                .is_some_and(|i| i.uri == job.uri)
            && c.reserve.interval(&job.uri) > 0;
        if !valid {
            if c.reserve.preferred(&job.uri) {
                c.reserve.confirmed = 0;
            }
            job.cancel()
        }
        let Some(result) = job.poll() else {
            return true;
        };
        if !valid {
            return false;
        }
        scheduler.checks += 1;
        if result.is_none() {
            scheduler.errors += 1;
        }
        let interval = c.reserve.interval(&job.uri);
        c.reserve.due.insert(
            job.index,
            Instant::now() + Duration::from_secs(interval * 60),
        );
        if let Some(ok) = result {
            let input = &mut c.plan.inputs[job.index];
            let n = c.reserve.streaks.entry(job.index).or_default();
            *n = if ok {
                (*n).max(0).saturating_add(1)
            } else {
                (*n).min(0).saturating_sub(1)
            };
            if input.broken == ok
                && (*n >= i16::from(c.reserve.policy.successes)
                    || *n <= -i16::from(c.reserve.policy.failures))
            {
                input.broken = !ok;
                store.dirty();
                if ok && c.live.is_none() {
                    c.failures = 0;
                    c.retry = Some(Instant::now())
                }
            }
        }
        if result.is_none() {
            c.reserve.streaks.remove(&job.index);
        }
        if c.reserve.preferred(&job.uri) {
            if let Some(l) = c.live.as_ref().filter(|l| l.terminating.is_none()) {
                if let Some(start) = l.running {
                    if c.reserve
                        .confirm(result == Some(true), start.elapsed(), now())
                        && switch.is_none()
                        && !calendar.paused(job.id)
                    {
                        switch = Some((job.id, l.pid, job.uri.clone(), false));
                    }
                }
            }
        } else if result == Some(true)
            && !c.plan.inputs[job.index].broken
            && c.reserve.policy.failover
            && c.reserve.policy.target.as_ref() != Some(&job.uri)
            && !calendar.paused(job.id)
            && scheduler.quality.degraded(job.id)
            && !c
                .reserve
                .policy
                .scheduled
                .iter()
                .any(|at| at.abs_diff(now()) <= 120)
        {
            if let Some(l) = c.live.as_ref().filter(|l| {
                l.terminating.is_none() && l.running.is_some_and(|t| t.elapsed() >= STABLE)
            }) {
                switch = Some((job.id, l.pid, job.uri.clone(), true));
            }
        }
        false
    });
    if online {
        for c in streams.values_mut() {
            c.reserve.confirmed = 0;
            c.reserve.streaks.clear();
            c.reserve.due.clear()
        }
        return;
    }
    if let Some((id, pid, uri, by_quality)) = switch {
        let (shared, store, lock) = (state.clone(), store.clone(), lock.clone());
        tokio::task::spawn_local(async move {
            let Ok(_guard) = lock.try_lock() else { return };
            if shared.borrow().scheduler.last.elapsed() < GRACE
                || shared.borrow().calendar.paused(id)
                || occupied(&shared.borrow().streams, &uri)
            {
                return;
            }
            let req = json!({"op":"trial","pid":pid,"uri":uri});
            if change(&shared, id, &req).await.is_ok() {
                if by_quality {
                    shared.borrow_mut().scheduler.quality.switches += 1
                } else {
                    shared.borrow_mut().scheduler.returns += 1;
                }
                eprintln!("lasso-core: autonomous switch requested for channel {id}, quality failover: {by_quality}");
                let _ = store.save(&shared, None).await;
            }
        });
        return;
    }
    let mut candidates = Vec::new();
    for (&id, c) in streams.iter() {
        if c.stopping || scheduler.jobs.iter().any(|j| j.id == id) {
            continue;
        }
        for (index, input) in c.plan.inputs.iter().enumerate() {
            let due = c.reserve.due.get(&index).copied();
            if c.reserve.interval(&input.uri) > 0
                && !due.is_some_and(|t| t > Instant::now())
                && !occupied(streams, &input.uri)
            {
                candidates.push((!c.reserve.preferred(&input.uri), id, index));
            }
        }
    }
    candidates.sort_unstable();
    for (_, id, index) in candidates {
        if scheduler.jobs.len() >= 4 {
            break;
        }
        let Some(c) = streams.get_mut(&id) else {
            continue;
        };
        let uri = &c.plan.inputs[index].uri;
        if scheduler.jobs.iter().any(|j| j.id == id || j.uri == *uri) {
            continue;
        }
        match Probe::start(c, index) {
            Ok(job) => scheduler.jobs.push(job),
            Err(_) => {
                scheduler.errors += 1;
                c.reserve
                    .due
                    .insert(index, Instant::now() + Duration::from_secs(60));
                if c.reserve.preferred(uri) {
                    c.reserve.confirmed = 0
                }
                eprintln!("lasso-core: cannot start ffprobe for channel {id}");
            }
        }
    }
}
