use crate::{ring::Ring, Command, Message};
use ipnet::IpNet;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    cell::RefCell,
    collections::BTreeMap,
    io,
    net::{IpAddr, SocketAddr},
    rc::Rc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    sync::{oneshot, Notify},
    time::timeout,
};

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    #[serde(default)]
    public_url: String,
    buffer_ms: u64,
    max_clients_per_stream: usize,
    max_clients_total: usize,
    client_timeout_sec: u64,
    access: Access,
    playlist: Playlist,
}
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct Access {
    enabled: bool,
    allowed_networks: Vec<String>,
}
#[derive(Deserialize, Default)]
struct Playlist {
    enabled: bool,
    path: String,
}
struct Client {
    ip: IpAddr,
    local: SocketAddr,
    since: u64,
    start: Instant,
    bytes: u64,
    previous: u64,
    // Removing the client interrupts even a pending socket write.
    _cancel: oneshot::Sender<()>,
}
#[derive(Default)]
struct Channel {
    name: String,
    path: String,
    ring: Ring,
    generation: u64,
    notify: Rc<Notify>,
    clients: BTreeMap<u64, Client>,
}
impl Channel {
    fn reset(&mut self) {
        self.generation += 1;
        self.ring = Ring::default();
        self.notify.notify_waiters();
    }
}
#[derive(Default)]
pub struct State {
    settings: Settings,
    prefix: String,
    networks: Vec<IpNet>,
    addresses: Vec<SocketAddr>,
    channels: BTreeMap<u64, Channel>,
    next: u64,
    sample: Option<Instant>,
}
type Shared = Rc<RefCell<State>>;
impl State {
    pub fn shared() -> Shared {
        Shared::default()
    }
    fn allowed(&self, ip: IpAddr) -> bool {
        ip == ip.to_canonical()
            && (!self.settings.access.enabled || self.networks.iter().any(|net| net.contains(&ip)))
    }
    pub fn configure(&mut self, s: Settings, addresses: Vec<SocketAddr>) -> io::Result<()> {
        let mut prefix = String::new();
        if !s.public_url.is_empty() {
            let origin = s
                .public_url
                .strip_prefix("http://")
                .or_else(|| s.public_url.strip_prefix("https://"))
                .ok_or(io::ErrorKind::InvalidInput)?;
            let (origin, path) = origin.split_at(origin.find('/').unwrap_or(origin.len()));
            if origin.is_empty()
                || path.split('/').skip(1).any(|part| {
                    matches!(part, "" | "." | "..")
                        || !part
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"-._~".contains(&b))
                })
                || !origin
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b':'))
            {
                return Err(io::ErrorKind::InvalidInput.into());
            }
            prefix = path.to_owned();
        }
        self.networks = s
            .access
            .allowed_networks
            .iter()
            .map(|n| {
                if n.contains('/') {
                    n.parse::<IpNet>().ok()
                } else {
                    n.parse::<IpAddr>().ok().map(IpNet::from)
                }
                .ok_or(io::ErrorKind::InvalidInput)
            })
            .collect::<Result<_, _>>()?;
        let mut total = s.max_clients_total;
        for ch in self.channels.values_mut() {
            let mut left = s.max_clients_per_stream;
            ch.clients.retain(|_, c| {
                if !matches_local(&addresses, c.local)
                    || total == 0
                    || left == 0
                    || (s.access.enabled && !self.networks.iter().any(|n| n.contains(&c.ip)))
                {
                    return false;
                }
                total -= 1;
                left -= 1;
                true
            });
        }
        self.addresses = addresses;
        self.prefix = prefix;
        self.settings = s;
        Ok(())
    }
    pub fn apply(&mut self, msg: Message) {
        match msg {
            Message::Data(id, data) => {
                if let Some(ch) = self.channels.get_mut(&id) {
                    ch.ring
                        .push(data, Duration::from_millis(self.settings.buffer_ms));
                    ch.notify.notify_waiters();
                }
            }
            Message::Control(Command::Open { id, name, path }) => {
                let ch = self.channels.entry(id).or_default();
                if ch.path != path {
                    ch.clients.clear()
                }
                ch.name = name;
                ch.path = path;
                ch.reset();
            }
            Message::Control(Command::Remove { id }) => {
                self.channels.remove(&id);
            }
            Message::Control(Command::Reset { id }) => {
                if let Some(ch) = self.channels.get_mut(&id) {
                    ch.reset()
                }
            }
            Message::Control(Command::Configure { .. }) => unreachable!(),
        }
    }
    pub fn report(&mut self) -> Value {
        let now = Instant::now();
        let secs = self
            .sample
            .replace(now)
            .map_or(1., |t| now.duration_since(t).as_secs_f64().max(0.001));
        let rate = |bytes: u64| bytes as f64 * 0.000008 / secs;
        let mut rows = Vec::new();
        for (id, ch) in &mut self.channels {
            ch.ring.trim(Duration::from_millis(self.settings.buffer_ms));
            let last = ch.ring.last;
            ch.clients.retain(|_, c| {
                last.unwrap_or(c.start).max(c.start).elapsed()
                    < Duration::from_secs(self.settings.client_timeout_sec)
            });
            let clients: Vec<_> = ch
                .clients
                .values_mut()
                .map(|c| {
                    let mbps = rate(c.bytes - c.previous);
                    c.previous = c.bytes;
                    json!({"ip":c.ip,"since":c.since,"bytes":c.bytes,"mbps":mbps})
                })
                .collect();
            rows.push(json!({"id":id,"clients":clients,"bytes":ch.ring.bytes,
               "mbps":rate(std::mem::take(&mut ch.ring.received)),
               "receiving":ch.ring.bytes>0&&last.is_some_and(|t|t.elapsed()<Duration::from_secs(3))}));
        }
        json!({"channels":rows})
    }
}

enum Reply {
    Error(&'static str),
    Playlist(String),
    Live(u64, u64, oneshot::Receiver<()>),
}
fn matches_local(addresses: &[SocketAddr], local: SocketAddr) -> bool {
    addresses.iter().any(|a| {
        a.port() == local.port()
            && a.is_ipv4() == local.is_ipv4()
            && (a.ip().is_unspecified() || a.ip() == local.ip())
    })
}
fn playlist_base(public: &str, local: SocketAddr) -> String {
    if public.is_empty() {
        format!("http://{local}")
    } else {
        public.to_owned()
    }
}
fn route(
    s: &mut State,
    ip: IpAddr,
    local: std::net::SocketAddr,
    method: &str,
    path: &str,
) -> Reply {
    if !matches_local(&s.addresses, local) || !s.allowed(ip) {
        return Reply::Error("403 Forbidden");
    }
    if method != "GET" {
        return Reply::Error("405 Method Not Allowed");
    }
    let Some(path) = path.strip_prefix(&s.prefix) else {
        return Reply::Error("404 Not Found");
    };
    if s.settings.playlist.enabled && path == s.settings.playlist.path {
        let mut text = String::from("#EXTM3U\n");
        let base = playlist_base(&s.settings.public_url, local);
        for ch in s.channels.values() {
            text.push_str(&format!(
                "#EXTINF:-1,{}\n{base}{}\n",
                ch.name.replace(['\r', '\n'], " "),
                ch.path
            ));
        }
        return Reply::Playlist(text);
    }
    let total: usize = s.channels.values().map(|ch| ch.clients.len()).sum();
    let Some((&id, ch)) = s.channels.iter_mut().find(|(_, ch)| ch.path == path) else {
        return Reply::Error("404 Not Found");
    };
    if total >= s.settings.max_clients_total
        || ch.clients.len() >= s.settings.max_clients_per_stream
    {
        return Reply::Error("503 Service Unavailable");
    }
    s.next += 1;
    let (tx, rx) = oneshot::channel();
    ch.clients.insert(
        s.next,
        Client {
            ip,
            local,
            since: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64,
            start: Instant::now(),
            bytes: 0,
            previous: 0,
            _cancel: tx,
        },
    );
    Reply::Live(id, s.next, rx)
}
async fn request(socket: &mut TcpStream, state: &Shared) -> io::Result<Reply> {
    let ip = socket.peer_addr()?.ip();
    let mut buf = vec![0; 16384];
    let mut n = 0;
    loop {
        if n == buf.len() {
            return Ok(Reply::Error("431 Request Header Fields Too Large"));
        }
        let count = socket.read(&mut buf[n..]).await?;
        if count == 0 {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        n += count;
        let mut headers = [httparse::EMPTY_HEADER; 96];
        let mut req = httparse::Request::new(&mut headers);
        match req.parse(&buf[..n]) {
            Ok(httparse::Status::Partial) => continue,
            Ok(httparse::Status::Complete(_)) => {
                let path = req.path.unwrap_or("").split('?').next().unwrap_or("");
                return Ok(route(
                    &mut state.borrow_mut(),
                    ip,
                    socket.local_addr()?,
                    req.method.unwrap_or(""),
                    path,
                ));
            }
            Err(_) => return Ok(Reply::Error("400 Bad Request")),
        }
    }
}

const HEAD: &str =
    "HTTP/1.1 200 OK\r\nConnection: close\r\nCache-Control: no-store\r\nContent-Type: ";
pub async fn serve(mut socket: TcpStream, state: Shared) -> io::Result<()> {
    let limit = Duration::from_secs(10);
    match timeout(limit, request(&mut socket, &state)).await?? {
        Reply::Error(status) => {
            let text =
                format!("HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
            timeout(limit, socket.write_all(text.as_bytes())).await??;
        }
        Reply::Playlist(body) => {
            let text = format!(
                "{HEAD}audio/x-mpegurl; charset=utf-8\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            );
            timeout(limit, socket.write_all(text.as_bytes())).await??;
        }
        Reply::Live(id, key, cancel) => {
            let (mut reader, mut writer) = socket.split();
            let mut byte = [0];
            tokio::select! {
                _=cancel=>{},
                _=reader.read(&mut byte)=>{},
                _=stream(&mut writer,&state,id,key)=>{},
            }
            if let Some(ch) = state.borrow_mut().channels.get_mut(&id) {
                ch.clients.remove(&key);
            }
        }
    }
    Ok(())
}
async fn stream(
    writer: &mut tokio::net::tcp::WriteHalf<'_>,
    state: &Shared,
    id: u64,
    key: u64,
) -> Result<(), ()> {
    writer
        .write_all(format!("{HEAD}video/mp2t\r\n\r\n").as_bytes())
        .await
        .map_err(|_| ())?;
    let mut generation = None;
    let (mut next, mut offset) = (0, 0);
    loop {
        let (block, notify, limit) = {
            let s = state.borrow();
            let ch = s.channels.get(&id).ok_or(())?;
            if !ch.clients.contains_key(&key) {
                return Err(());
            }
            if generation != Some(ch.generation) {
                (next, offset) = if generation.is_none() {
                    ch.ring.start()
                } else {
                    (0, 0)
                };
                generation = Some(ch.generation);
            }
            (
                ch.ring.get(next)?,
                ch.notify.clone(),
                Duration::from_millis(s.settings.buffer_ms),
            )
        };
        if let Some(data) = block {
            timeout(limit, writer.write_all(&data[offset..]))
                .await
                .map_err(|_| ())?
                .map_err(|_| ())?;
            let mut s = state.borrow_mut();
            let client = s
                .channels
                .get_mut(&id)
                .and_then(|ch| ch.clients.get_mut(&key))
                .ok_or(())?;
            client.bytes += (data.len() - offset) as u64;
            offset = 0;
            next += 1;
        } else {
            notify.notified().await
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn public_url_is_independent_of_listener() {
        let local = "[::1]:8080".parse().unwrap();
        assert_eq!(playlist_base("http://tv.ru", local), "http://tv.ru");
        assert_eq!(
            playlist_base("https://tv.ru/a/media", local),
            "https://tv.ru/a/media"
        );
        assert_eq!(
            playlist_base("http://tv.ru:8888", local),
            "http://tv.ru:8888"
        );
    }
    #[test]
    fn mixed_acl_playlist_and_shared_limit() {
        let mut state = State::default();
        let v4: SocketAddr = "127.0.0.1:8080".parse().unwrap();
        let v6: SocketAddr = "[2001:db8::1]:8080".parse().unwrap();
        let settings = Settings {
            max_clients_total: 1,
            max_clients_per_stream: 2,
            client_timeout_sec: 45,
            access: Access {
                enabled: true,
                allowed_networks: vec!["::/0".into(), "127.0.0.1".into()],
            },
            playlist: Playlist {
                enabled: true,
                path: "/playlist.m3u".into(),
            },
            ..Default::default()
        };
        state.configure(settings, vec![v4, v6]).unwrap();
        assert!(!state.allowed("192.0.2.1".parse().unwrap()));
        assert!(!state.allowed("::ffff:127.0.0.1".parse().unwrap()));
        state.apply(Message::Control(Command::Open {
            id: 1,
            name: "TV".into(),
            path: "/live/1".into(),
        }));
        let Reply::Playlist(body) = route(&mut state, v6.ip(), v6, "GET", "/playlist.m3u") else {
            panic!()
        };
        assert!(body.contains("http://[2001:db8::1]:8080/live/1"));
        let _client = route(&mut state, v6.ip(), v6, "GET", "/live/1");
        assert!(matches!(
            route(&mut state, v4.ip(), v4, "GET", "/live/1"),
            Reply::Error("503 Service Unavailable")
        ));
        assert_eq!(
            state.report()["channels"][0]["clients"][0]["ip"],
            "2001:db8::1"
        );
    }
}
