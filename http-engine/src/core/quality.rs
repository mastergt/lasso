use super::*;
#[cfg(test)]
mod tests {
    use super::*;
    fn sample() -> Sample {
        serde_json::from_value(
            json!({"bps":5000000,"cc":0,"tei":0,"pes":0,"psi":0,"pcrErrors":0,
          "syncBytes":0,"scrambled":0,"limited":false,"pat":true,"pmt":true,"pcr":true,
          "missing":[],"pids":[{"type":"video"}]}),
        )
        .unwrap()
    }
    #[test]
    fn require_contiguous_nonzero_output() {
        let mut m = Measurements::default();
        let now = Instant::now();
        for i in (0..10).rev() {
            let mut s = sample();
            s.cc = 1;
            m.add(s, now - Duration::from_secs(i));
        }
        assert_eq!(m.bad, 10);
        let mut silent = sample();
        silent.bps = 0;
        silent.pat = false;
        m.add(silent, now + Duration::from_secs(1));
        assert_eq!(m.bad, 0);
        let mut warning = sample();
        warning.pcr_errors = 1;
        m.add(warning, now + Duration::from_secs(2));
        assert_eq!(m.bad, 0);
    }
    #[test]
    fn quality_gates_on_limits_and_complete_observations() {
        let limits = Limits {
            interval: 1,
            seconds: 5,
            min_kbps: 5000,
            max_cc: 1,
            max_pes: 0,
            failover: true,
            preferred: None,
        };
        for case in 0..6 {
            let mut m = Measurements::default();
            let now = Instant::now();
            for i in (0..5).rev() {
                let mut s = sample();
                if i == 1 {
                    match case {
                        1 => s.tei = 1,
                        2 => s.cc = 2,
                        3 => s.pcr = false,
                        4 => s.bps = 1,
                        5 => s.limited = true,
                        _ => s.cc = 1,
                    }
                }
                m.add(s, now - Duration::from_secs(i));
            }
            assert_eq!(m.eligible(&limits), case == 0);
        }
    }
}
use socket2::{Domain, Socket, Type};
use std::net::{Ipv4Addr, SocketAddrV4};
use tokio::{net::UdpSocket, task::JoinHandle};

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Limits {
    interval: u64,
    seconds: u64,
    min_kbps: u64,
    max_cc: u64,
    max_pes: u64,
    failover: bool,
    preferred: Option<String>,
}
impl Limits {
    pub fn pause(&mut self) {
        self.failover = false;
        self.preferred = None;
    }
    pub fn valid(&self) -> bool {
        (1..=1440).contains(&self.interval)
            && (5..=30).contains(&self.seconds)
            && self.min_kbps <= 1_000_000
            && self.max_cc <= 1_000_000
            && self.max_pes <= 1_000_000
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Sample {
    bps: u64,
    cc: u64,
    pes: u64,
    tei: u64,
    psi: u64,
    pcr_errors: u64,
    sync_bytes: u64,
    scrambled: u64,
    limited: bool,
    pat: bool,
    pmt: bool,
    pcr: bool,
    missing: Vec<u16>,
    pids: Vec<Value>,
}
#[derive(Default)]
struct Measurements {
    last: Option<Instant>,
    bad: u32,
    stable: u32,
    count: u64,
    bits: u64,
    cc: u64,
    pes: u64,
    invalid: bool,
}
impl Measurements {
    fn add(&mut self, s: Sample, at: Instant) {
        if self
            .last
            .is_some_and(|last| !(500..=1800).contains(&at.duration_since(last).as_millis()))
        {
            self.bad = 0;
            self.stable = 0;
            self.invalid = true;
        }
        self.last = Some(at);
        self.count += 1;
        self.bits = self.bits.saturating_add(s.bps);
        self.cc = self.cc.saturating_add(s.cc);
        self.pes = self.pes.saturating_add(s.pes);
        let transport = s.tei != 0 || s.psi != 0 || s.sync_bytes != 0;
        self.invalid |= s.limited || transport || s.pcr_errors != 0;
        let tracks = s
            .pids
            .iter()
            .any(|p| matches!(p["type"].as_str(), Some("audio" | "video")));
        let stable = s.bps > 0
            && s.pat
            && s.pmt
            && s.pcr
            && s.scrambled == 0
            && s.missing.is_empty()
            && tracks;
        self.stable = if stable {
            self.stable.saturating_add(1)
        } else {
            0
        };
        // A silent analyser, PID overflow and isolated PCR interval warnings
        // do not constitute evidence of a degraded live output.
        let bad = s.scrambled > 0
            || transport
            || s.cc > 0
            || s.pes > 0
            || (s.pcr_errors == 0 && (!s.pat || !s.pmt || !s.pcr || !s.missing.is_empty()));
        self.bad = if s.bps > 0 && !s.limited && bad {
            self.bad.saturating_add(1)
        } else {
            0
        };
    }
    fn fresh(&self) -> bool {
        self.last
            .is_some_and(|t| t.elapsed() < Duration::from_millis(2500))
    }
    fn eligible(&self, limits: &Limits) -> bool {
        self.fresh()
            && !self.invalid
            && self.stable >= 3
            && self.count >= limits.seconds
            && self.bits / self.count >= limits.min_kbps * 1000
            && self.cc <= limits.max_cc
            && self.pes <= limits.max_pes
    }
}

// Each observer owns only a bounded copy of the signal. Cancelling it must
// neither wait for its process on the runtime thread nor touch FFmpeg.
struct Worker(Option<Child>);
impl Worker {
    fn start(cmd: &mut Command) -> io::Result<Self> {
        unsafe {
            cmd.pre_exec(parent_guard());
        }
        Ok(Self(Some(cmd.stderr(Stdio::null()).spawn()?)))
    }
}
impl Drop for Worker {
    fn drop(&mut self) {
        if let Some(mut child) = self.0.take() {
            let _ = child.kill();
            tokio::task::spawn_blocking(move || child.wait());
        }
    }
}
enum Feed {
    Tap(broadcast::Receiver<Arc<[u8]>>),
    Udp(UdpSocket),
    Http(UnixStream, Worker, usize),
}
impl Feed {
    fn source(uri: &str, multicast: bool) -> io::Result<Self> {
        if let Some(addr) = uri.strip_prefix("udp://").filter(|_| multicast) {
            let (addr, opts) = addr.split_once('?').unwrap_or((addr, ""));
            let group: SocketAddrV4 = addr.parse().map_err(|_| invalid())?;
            if !group.ip().is_multicast() || group.port() == 0 {
                return Err(invalid());
            }
            let local = opts
                .split('&')
                .find_map(|s| s.strip_prefix("localaddr="))
                .unwrap_or("0.0.0.0")
                .parse::<Ipv4Addr>()
                .map_err(|_| invalid())?;
            let socket = Socket::new(Domain::IPV4, Type::DGRAM, None)?;
            socket.set_reuse_address(true)?;
            socket.bind(&group.into())?;
            socket.join_multicast_v4(group.ip(), &local)?;
            socket.set_nonblocking(true)?;
            return Ok(Self::Udp(UdpSocket::from_std(socket.into())?));
        }
        let path = uri
            .split(['?', '#'])
            .next()
            .unwrap_or("")
            .to_ascii_lowercase();
        if !(uri.starts_with("http://") || uri.starts_with("https://"))
            || path.ends_with(".m3u8")
            || path.ends_with(".m3u")
        {
            return Err(invalid());
        }
        let (reader, output) = pair()?;
        let child = Worker::start(
            Command::new("curl")
                .args([
                    "--disable",
                    "--silent",
                    "--fail",
                    "--globoff",
                    "--proto",
                    "=http,https",
                    "--connect-timeout",
                    "8",
                    "--max-time",
                    "40",
                    "--no-buffer",
                    "--url",
                    uri,
                ])
                .stdin(Stdio::null())
                .stdout(output),
        )?;
        Ok(Self::Http(reader, child, 0))
    }
    async fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        match self {
            Self::Tap(rx) => {
                let data = rx.recv().await.map_err(|_| invalid())?;
                buf[..data.len()].copy_from_slice(&data);
                Ok(data.len())
            }
            Self::Udp(socket) => socket.recv(buf).await,
            Self::Http(reader, _worker, total) => {
                let n = reader.read(buf).await?;
                *total += n;
                if *total > 64 * 1024 * 1024 {
                    return Err(invalid());
                }
                Ok(n)
            }
        }
    }
}

async fn observe(mut feed: Feed, metrics: Rc<RefCell<Measurements>>) -> io::Result<()> {
    let (mut wire, input) = pair()?;
    let output = input.try_clone()?;
    let _worker = Worker::start(
        Command::new("media-engine/target/release/lasso-media")
            .stdin(input)
            .stdout(output),
    )?;
    let mut buffer = vec![0u8; 65536 + 8];
    buffer[3] = 1;
    let mut next = Instant::now() + Duration::from_secs(1);
    let mut started = false;
    loop {
        if Instant::now() >= next {
            next = Instant::now() + Duration::from_secs(1);
            let sample = timeout(Duration::from_millis(800), async {
                wire.write_all(&[0; 8]).await?;
                let mut reader = BufReader::new((&mut wire).take(131072));
                let mut line = String::new();
                reader.read_line(&mut line).await?;
                let mut report = None;
                if serde_json::from_str::<Value>(&line)?["id"] == 1 {
                    report = Some(serde_json::from_str::<Sample>(&line)?);
                    line.clear();
                    reader.read_line(&mut line).await?;
                }
                if serde_json::from_str::<Value>(&line)?["id"] != 0 {
                    return Err(invalid());
                }
                Ok(report)
            })
            .await??;
            if let Some(s) = sample {
                metrics.borrow_mut().add(s, Instant::now())
            } else if started {
                return Err(invalid());
            }
        }
        let Ok(n) = timeout(
            next.saturating_duration_since(Instant::now()),
            feed.read(&mut buffer[8..]),
        )
        .await
        else {
            continue;
        };
        let n = n?;
        if n == 0 {
            return Err(invalid());
        }
        started = true;
        buffer[4..8].copy_from_slice(&(n as u32).to_be_bytes());
        timeout(Duration::from_millis(500), wire.write_all(&buffer[..8 + n])).await??;
    }
}
struct Watch {
    pid: u32,
    task: JoinHandle<io::Result<()>>,
    data: Rc<RefCell<Measurements>>,
}
impl Watch {
    fn new(pid: u32, feed: Feed) -> Self {
        let data = Rc::new(RefCell::new(Measurements::default()));
        let task = tokio::task::spawn_local(observe(feed, data.clone()));
        Self { pid, task, data }
    }
}
impl Drop for Watch {
    fn drop(&mut self) {
        self.task.abort();
    }
}
struct Candidate {
    id: u64,
    index: usize,
    uri: String,
    started: Instant,
    watch: Watch,
}
#[derive(Default)]
pub struct Supervisor {
    eligible: u64,
    outputs: BTreeMap<u64, Watch>,
    retry: BTreeMap<u64, Instant>,
    candidate: Option<Candidate>,
    checks: u64,
    errors: u64,
    pub switches: u64,
}
impl Supervisor {
    pub fn cancel(&mut self) {
        self.outputs.clear();
        self.candidate = None;
        self.retry.clear();
    }
    pub fn status(&self) -> Value {
        let degraded = self
            .outputs
            .values()
            .filter(|w| {
                let v = w.data.borrow();
                v.fresh() && v.bad >= 10
            })
            .count();
        json!({"outputs":self.outputs.len(),"degraded":degraded,"eligible":self.eligible,"checks":self.checks,"errors":self.errors,"switches":self.switches})
    }
    pub fn busy(&self, uri: &str) -> bool {
        self.candidate.as_ref().is_some_and(|t| t.uri == uri)
    }
    fn outputs(&mut self, streams: &BTreeMap<u64, Channel>) {
        self.retry
            .retain(|id, t| streams.contains_key(id) && *t > Instant::now());
        self.outputs.retain(|id, w| {
            if !streams.get(id).is_some_and(|c| {
                c.reserve.policy.monitor
                    && c.live
                        .as_ref()
                        .is_some_and(|l| l.pid == w.pid && l.terminating.is_none())
            }) {
                return false;
            }
            if w.task.is_finished() {
                self.errors += 1;
                self.retry
                    .insert(*id, Instant::now() + Duration::from_secs(5));
                return false;
            }
            true
        });
        // Spread process creation and report timers over several ticks so
        // acquiring diagnostics doesn't stall the shared HTTP forwarding loop.
        let mut started = 0;
        for (&id, c) in streams {
            let Some(l) = &c.live else { continue };
            if l.terminating.is_some()
                || !c.reserve.policy.monitor
                || self.outputs.contains_key(&id)
                || self.retry.contains_key(&id)
            {
                continue;
            }
            let feed = if c.plan.path.is_some() {
                Feed::Tap(l.tap.subscribe())
            } else if c.plan.output.starts_with("udp://") && c.reserve.policy.multicast {
                let Ok(feed) = Feed::source(&c.plan.output, true) else {
                    self.retry
                        .insert(id, Instant::now() + Duration::from_secs(30));
                    continue;
                };
                feed
            } else {
                continue;
            };
            self.outputs.insert(id, Watch::new(l.pid, feed));
            started += 1;
            if started == 2 {
                break;
            }
        }
    }
    pub fn tick(
        &mut self,
        streams: &mut BTreeMap<u64, Channel>,
        jobs: &[Probe],
        calendar: &calendar::Calendar,
    ) -> Option<(u64, u32, String, bool)> {
        self.outputs(streams);
        if let Some(t) = self.candidate.take() {
            if occupied(streams, &t.uri) || calendar.paused(t.id) {
                return None;
            }
            let c = streams.get_mut(&t.id)?;
            let l = c.live.as_ref()?;
            let limits = c.reserve.policy.limits.as_ref()?;
            if l.pid != t.watch.pid || l.terminating.is_some() || c.stopping {
                return None;
            }
            let m = t.watch.data.borrow();
            let failed = t.watch.task.is_finished()
                || t.started.elapsed() > Duration::from_secs(limits.seconds + 4);
            if !failed && m.count < limits.seconds {
                drop(m);
                self.candidate = Some(t);
                return None;
            }
            self.checks += 1;
            if failed {
                self.errors += 1
            }
            c.reserve.quality_due.insert(
                t.index,
                Instant::now() + Duration::from_secs(limits.interval * 60),
            );
            let ok = !failed && m.eligible(limits);
            if ok {
                self.eligible += 1;
            }
            let returning = limits.preferred.as_ref() == Some(&t.uri);
            let ready = if returning {
                std::mem::replace(&mut c.reserve.quality_confirmed, ok)
            } else {
                limits.failover
                    && self.outputs.get(&t.id).is_some_and(|w| {
                        let v = w.data.borrow();
                        v.fresh() && v.bad >= 10 && !w.task.is_finished()
                    })
            };
            if ok
                && ready
                && l.running.is_some_and(|start| start.elapsed() >= STABLE)
                && !c
                    .reserve
                    .policy
                    .scheduled
                    .iter()
                    .any(|at| at.abs_diff(now()) <= 120)
            {
                return Some((t.id, l.pid, t.uri.clone(), !returning));
            }
        }
        let mut next = None;
        for (&id, c) in streams.iter() {
            let Some(limits) = &c.reserve.policy.limits else {
                continue;
            };
            if calendar.paused(id)
                || c.stopping
                || !c
                    .live
                    .as_ref()
                    .is_some_and(|l| l.running.is_some() && l.terminating.is_none())
            {
                continue;
            }
            for (index, i) in c.plan.inputs.iter().enumerate() {
                let due = c.reserve.quality_due.get(&index).copied();
                let preferred = limits.preferred.as_ref() == Some(&i.uri);
                if due.is_some_and(|t| t > Instant::now())
                    || !c.reserve.policy.inputs.contains(&i.uri)
                    || c.reserve.preferred(&i.uri)
                    || occupied(streams, &i.uri)
                    || jobs.iter().any(|j| j.uri == i.uri)
                {
                    continue;
                }
                let key = (due, !preferred, id, index);
                if next.is_none_or(|old| key < old) {
                    next = Some(key)
                }
            }
        }
        let (_, _, id, index) = next?;
        let c = streams.get_mut(&id)?;
        let uri = c.plan.inputs[index].uri.clone();
        let pid = c.live.as_ref()?.pid;
        match Feed::source(&uri, c.reserve.policy.multicast) {
            Ok(feed) => {
                self.candidate = Some(Candidate {
                    id,
                    index,
                    uri,
                    started: Instant::now(),
                    watch: Watch::new(pid, feed),
                })
            }
            Err(_) => {
                if c.reserve.policy.limits.as_ref()?.preferred.as_ref() == Some(&uri) {
                    c.reserve.quality_confirmed = false;
                }
                c.reserve
                    .quality_due
                    .insert(index, Instant::now() + Duration::from_secs(60));
            }
        }
        None
    }
}
