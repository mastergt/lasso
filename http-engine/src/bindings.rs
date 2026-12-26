use serde_json::Value;
use std::{
    io,
    net::{Ipv4Addr, Ipv6Addr, SocketAddr},
};

pub fn addresses(settings: &Value) -> io::Result<Vec<SocketAddr>> {
    let bad = || io::Error::from(io::ErrorKind::InvalidInput);
    let port = settings["port"]
        .as_u64()
        .filter(|n| (1..=65535).contains(n))
        .ok_or_else(bad)? as u16;
    let mode = settings["mode"].as_str().unwrap_or("ipv4");
    let mut result = Vec::new();
    if matches!(mode, "ipv4" | "dual") {
        let host = settings["host"]
            .as_str()
            .ok_or_else(bad)?
            .parse::<Ipv4Addr>()
            .map_err(|_| bad())?;
        result.push(SocketAddr::new(host.into(), port));
    }
    if matches!(mode, "ipv6" | "dual") {
        let host = settings["host6"]
            .as_str()
            .ok_or_else(bad)?
            .parse::<Ipv6Addr>()
            .map_err(|_| bad())?;
        if host.to_ipv4_mapped().is_some() {
            return Err(bad());
        }
        result.push(SocketAddr::new(host.into(), port));
    }
    if result.is_empty() {
        return Err(bad());
    }
    Ok(result)
}
