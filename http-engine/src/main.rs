mod bindings;
mod ring;
mod server;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    io::{self, Read, Write},
    net::SocketAddr,
    rc::Rc,
    time::Duration,
};
use tokio::{net::TcpListener, sync::mpsc, task::LocalSet};

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
enum Command {
    Open { id: u64, name: String, path: String },
    Reset { id: u64 },
    Remove { id: u64 },
    Configure { settings: Value, seq: u64 },
}
enum Message {
    Control(Command),
    Data(u64, Vec<u8>),
}

// Separate blocking descriptors. Bound both queues; a stalled status consumer
// must never block socket writes or the input loop.
fn input(tx: mpsc::Sender<Message>) -> io::Result<()> {
    let mut pipe = io::stdin().lock();
    loop {
        let mut header = [0; 12];
        pipe.read_exact(&mut header)?;
        let size = u32::from_be_bytes(header[..4].try_into().unwrap()) as usize;
        let id = u64::from_be_bytes(header[4..].try_into().unwrap());
        if size > 1024 * 1024 || size == 0 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let mut data = vec![0; size];
        pipe.read_exact(&mut data)?;
        let msg = if id == 0 {
            Message::Control(serde_json::from_slice(&data)?)
        } else {
            Message::Data(id, data)
        };
        if tx.blocking_send(msg).is_err() {
            return Ok(());
        }
    }
}
fn main() -> io::Result<()> {
    let addr = std::env::args()
        .nth(1)
        .ok_or(io::ErrorKind::InvalidInput)?
        .split(',')
        .map(str::parse::<SocketAddr>)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| io::ErrorKind::InvalidInput)?;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    LocalSet::new().block_on(&runtime, run(addr))
}
type Listeners = BTreeMap<SocketAddr, Rc<TcpListener>>;
fn bind(addr: SocketAddr) -> io::Result<TcpListener> {
    use socket2::{Domain, Socket, Type};
    let socket = Socket::new(Domain::for_address(addr), Type::STREAM, None)?;
    if addr.is_ipv6() {
        socket.set_only_v6(true)?;
    }
    socket.set_reuse_address(true)?;
    socket.set_nonblocking(true)?;
    socket.bind(&addr.into())?;
    socket.listen(1024)?;
    TcpListener::from_std(socket.into())
}
fn stage(addresses: &[SocketAddr], old: &Listeners) -> Listeners {
    addresses
        .iter()
        .filter_map(|&addr| {
            let listener = old
                .get(&addr)
                .cloned()
                .or_else(|| bind(addr).ok().map(Rc::new))?;
            Some((addr, listener))
        })
        .collect()
}
fn families(live: &Listeners) -> Vec<&'static str> {
    live.keys()
        .map(|a| if a.is_ipv4() { "ipv4" } else { "ipv6" })
        .collect()
}
async fn incoming(live: &Listeners, v4: bool) -> io::Result<tokio::net::TcpStream> {
    let Some((_, listener)) = live.iter().find(|(addr, _)| addr.is_ipv4() == v4) else {
        return std::future::pending().await;
    };
    listener.accept().await.map(|(socket, _)| socket)
}
async fn run(mut addresses: Vec<SocketAddr>) -> io::Result<()> {
    let mut live = stage(&addresses, &Listeners::new());
    if live.is_empty() {
        return Err(io::ErrorKind::AddrNotAvailable.into());
    }
    let (tx, mut rx) = mpsc::channel(32);
    std::thread::spawn(move || input(tx));
    let (out, mut output) = mpsc::channel::<Value>(4);
    std::thread::spawn(move || {
        let mut pipe = io::stdout().lock();
        while let Some(value) = output.blocking_recv() {
            if writeln!(pipe, "{value}").is_err() || pipe.flush().is_err() {
                break;
            }
        }
    });
    let state = server::State::shared();
    let mut tick = tokio::time::interval(Duration::from_secs(1));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let permits = std::sync::Arc::new(tokio::sync::Semaphore::new(2128));
    let mut active = false;
    let send = |v| out.try_send(v).map_err(|_| io::ErrorKind::BrokenPipe);
    let mut retry = tokio::time::interval(Duration::from_secs(3));
    retry.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    send(json!({"ready":true,"families":families(&live)}))?;
    let serve = |socket| {
        if let Ok(permit) = permits.clone().try_acquire_owned() {
            let shared = state.clone();
            tokio::task::spawn_local(async move {
                let _permit = permit;
                let _ = server::serve(socket, shared).await;
            });
        }
    };
    loop {
        tokio::select! {
            msg=rx.recv()=>match msg{
                None=>return Ok(()),
                Some(Message::Control(Command::Configure{settings,seq}))=>{
                    let requested=bindings::addresses(&settings)?;
                    let next=stage(&requested,&live);
                    let ok=!next.is_empty() && state.borrow_mut().configure(serde_json::from_value(settings)?,requested.clone()).is_ok();
                    if ok {
                        live=next;
                        addresses=requested;
                        active=true;
                    }
                    send(json!({"seq":seq,"ok":ok,"families":families(&live)}))?;
                },
                Some(message)=>state.borrow_mut().apply(message),
            },
            _=tick.tick(),if active=>{
                let mut report=state.borrow_mut().report();
                report["families"]=json!(families(&live));
                let _=out.try_send(report);
            },
            _=retry.tick(),if active && live.len()<addresses.len()=>live=stage(&addresses,&live),
            result=incoming(&live,true),if active=>match result{
                Ok(socket)=>serve(socket),
                Err(e) if matches!(e.kind(),io::ErrorKind::ConnectionAborted|io::ErrorKind::Interrupted|io::ErrorKind::ConnectionReset)=>{},
                Err(_)=>live.retain(|a,_|a.is_ipv6()),
            },
            result=incoming(&live,false),if active=>match result{
                Ok(socket)=>serve(socket),
                Err(e) if matches!(e.kind(),io::ErrorKind::ConnectionAborted|io::ErrorKind::Interrupted|io::ErrorKind::ConnectionReset)=>{},
                Err(_)=>live.retain(|a,_|a.is_ipv4()),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn retry_reuses_the_working_listener() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let _guard = rt.enter();
        let busy = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let a = busy.local_addr().unwrap();
        let other = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let b = other.local_addr().unwrap();
        drop(other);
        let live = stage(&[a, b], &Listeners::new());
        assert_eq!(live.len(), 1);
        drop(busy);
        let recovered = stage(&[a, b], &live);
        assert_eq!(recovered.len(), 2);
        assert!(Rc::ptr_eq(&live[&b], &recovered[&b]));
    }
}
