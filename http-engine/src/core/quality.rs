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
}
use socket2::{Domain, Socket, Type};
use std::net::{Ipv4Addr, SocketAddrV4};
use tokio::{net::UdpSocket, task::JoinHandle};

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
}
#[derive(Default)]
struct Measurements {
    last: Option<Instant>,
    bad: u32,
}
impl Measurements {
    fn add(&mut self, s: Sample, at: Instant) {
        if self
            .last
            .is_some_and(|last| !(500..=1800).contains(&at.duration_since(last).as_millis()))
        {
            self.bad = 0;
        }
        self.last = Some(at);
        let transport = s.tei != 0 || s.psi != 0 || s.sync_bytes != 0;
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
        Err(invalid())
    }
    async fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        match self {
            Self::Tap(rx) => {
                let data = rx.recv().await.map_err(|_| invalid())?;
                buf[..data.len()].copy_from_slice(&data);
                Ok(data.len())
            }
            Self::Udp(socket) => socket.recv(buf).await,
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
#[derive(Default)]
pub struct Supervisor {
    outputs: BTreeMap<u64, Watch>,
    retry: BTreeMap<u64, Instant>,

    errors: u64,
    pub switches: u64,
}
impl Supervisor {
    pub fn cancel(&mut self) {
        self.outputs.clear();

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
        json!({"outputs":self.outputs.len(),"degraded":degraded,"errors":self.errors,"switches":self.switches})
    }
    pub fn degraded(&self, id: u64) -> bool {
        self.outputs.get(&id).is_some_and(|w| {
            let v = w.data.borrow();
            v.fresh() && v.bad >= 10 && !w.task.is_finished()
        })
    }
    pub fn outputs(&mut self, streams: &BTreeMap<u64, Channel>) {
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
}
