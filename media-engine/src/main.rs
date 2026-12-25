mod analyzer;
use analyzer::Analyzer;
use std::{
    collections::BTreeMap,
    io::{self, Read, Write},
};

// Private Unix socket pair inherited from Nest. Header: session, size (BE).
// Session 0 = heartbeat; empty payload closes a session; MAX resets after loss.
fn main() -> io::Result<()> {
    let mut input = io::stdin().lock();
    let mut out = io::stdout().lock();
    let mut streams = BTreeMap::<u32, Analyzer>::new();
    let mut buf = vec![0; 1024 * 1024];
    let mut header = [0; 8];
    while input.read_exact(&mut header).is_ok() {
        let id = u32::from_be_bytes(header[..4].try_into().unwrap());
        let size = u32::from_be_bytes(header[4..].try_into().unwrap());
        match (id, size) {
            (0, 0) => {
                for (key, ts) in &mut streams {
                    writeln!(out, "{}", ts.report(*key))?;
                }
                writeln!(out, "{{\"id\":0}}")?;
                out.flush()?;
            }
            (_, 0) => {
                streams.remove(&id);
            }
            (_, u32::MAX) => {
                streams.insert(id, Analyzer::default());
            }
            _ => {
                let data = buf
                    .get_mut(..size as usize)
                    .ok_or(io::ErrorKind::InvalidData)?;
                input.read_exact(data)?;
                streams.entry(id).or_default().feed(data);
            }
        }
    }
    Ok(())
}
