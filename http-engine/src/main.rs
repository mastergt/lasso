mod ring;
mod server;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    io::{self, Read, Write},
    net::SocketAddrV4,
    time::Duration,
};
use tokio::{net::TcpListener, sync::mpsc, task::LocalSet};

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
enum Command {
    Open {
        id: u64,
        name: String,
        path: String,
    },
    Reset {
        id: u64,
    },
    Remove {
        id: u64,
    },
    Configure {
        settings: server::Settings,
        seq: u64,
    },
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
    let addr: SocketAddrV4 = std::env::args()
        .nth(1)
        .and_then(|v| v.parse().ok())
        .ok_or(io::ErrorKind::InvalidInput)?;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    LocalSet::new().block_on(&runtime, run(addr))
}
async fn run(addr: SocketAddrV4) -> io::Result<()> {
    let listener = TcpListener::bind(addr).await?;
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
    send(json!({"ready":true}))?;
    loop {
        tokio::select! {
            msg=rx.recv()=>match msg{
                None=>return Ok(()),
                Some(Message::Control(Command::Configure{settings,seq}))=>{
                    state.borrow_mut().configure(settings)?;
                    active=true;
                    send(json!({"seq":seq}))?;
                },
                Some(message)=>state.borrow_mut().apply(message),
            },
            _=tick.tick(),if active=>{
                let _=out.try_send(state.borrow_mut().report());
            },
            incoming=listener.accept(),if active=>{
                if let Ok((socket,_))=incoming {
                    if let Ok(permit)=permits.clone().try_acquire_owned(){
                        let shared=state.clone();
                        tokio::task::spawn_local(async move{
                            let _permit=permit;
                            let _=server::serve(socket,shared).await;
                        });
                    }
                }else{tokio::time::sleep(Duration::from_millis(20)).await}
            }
        }
    }
}
