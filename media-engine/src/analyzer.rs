use serde_json::{json, Value};
mod elementary;
#[cfg(test)]
mod tests;
use std::{collections::BTreeMap, time::Instant};

const TS: usize = 188;
const MAX_PIDS: usize = 128;
fn pid(b: &[u8]) -> u16 {
    u16::from_be_bytes([b[0], b[1]]) & 8191
}

fn codec(t: u8) -> (&'static str, &'static str) {
    match t {
        1 => ("video", "MPEG-1"),
        2 => ("video", "MPEG-2"),
        16 => ("video", "MPEG-4"),
        27 => ("video", "H.264"),
        36 => ("video", "HEVC"),
        3 | 4 => ("audio", "MPEG Audio"),
        15 | 17 => ("audio", "AAC"),
        129 => ("audio", "AC-3"),
        135 => ("audio", "E-AC-3"),
        _ => ("data", "—"),
    }
}
fn crc(data: &[u8]) -> u32 {
    let mut c = u32::MAX;
    for &byte in data {
        c ^= (byte as u32) << 24;
        for _ in 0..8 {
            c = if c >> 31 == 1 {
                (c << 1) ^ 0x04c11db7
            } else {
                c << 1
            };
        }
    }
    c
}

#[derive(Default)]
struct Pid {
    track: elementary::Track,
    packets: u64,
    errors: u64,
    cc: Option<u8>,
    last: Vec<u8>,
    duplicate: bool,
    section: Vec<u8>,
    pcr: Option<u64>,
    seen: Option<Instant>,
}

#[derive(Default)]
pub struct Analyzer {
    tail: Vec<u8>,
    start: Option<Instant>,
    pids: BTreeMap<u16, Pid>,
    program: Option<(u16, u16)>,
    tracks: BTreeMap<u16, u8>,
    languages: BTreeMap<u16, String>,
    pcr_pid: Option<u16>,
    pat: Option<Instant>,
    pmt: Option<Instant>,
    sdt: Option<Instant>,
    clock: Option<Instant>,
    packets: u64,
    cc: u64,
    tei: u64,
    pes: u64,
    sync: u64,
    psi: u64,
    pcr_errors: u64,
    scrambled: u64,
    overflow: bool,
}

fn recent(t: Option<Instant>) -> bool {
    t.is_some_and(|x| x.elapsed().as_secs() < 3)
}
impl Analyzer {
    pub fn feed(&mut self, data: &[u8]) {
        self.start.get_or_insert_with(Instant::now);
        let mut bytes = std::mem::take(&mut self.tail);
        bytes.extend_from_slice(data);
        let mut i = 0;
        while i + TS <= bytes.len() {
            if bytes[i] != 0x47 || (i + TS < bytes.len() && bytes[i + TS] != 0x47) {
                self.sync += 1;
                i += 1;
            } else {
                self.packet(&bytes[i..i + TS]);
                i += TS;
            }
        }
        bytes.drain(..i);
        self.tail = bytes;
    }
    fn packet(&mut self, b: &[u8]) {
        let id = pid(&b[1..]);
        self.packets += 1;
        if self.pids.len() >= MAX_PIDS && !self.pids.contains_key(&id) {
            self.overflow = true;
            return;
        }
        let p = self.pids.entry(id).or_default();
        p.packets += 1;
        if b[1] & 128 != 0 {
            self.tei += 1;
            p.track.discard();
            p.cc = None;
            p.section.clear();
            return;
        }
        if id == 8191 {
            return;
        }
        let first = b[1] & 64 != 0;
        let mut offset = 4;
        if b[3] & 48 == 0 {
            self.sync += TS as u64;
            return;
        }
        if b[3] & 32 != 0 {
            offset = 5 + b[4] as usize;
            if offset > TS || (offset == TS && b[3] & 16 != 0) {
                self.sync += TS as u64;
                return;
            }
            if b[4] > 0 && b[5] & 128 != 0 {
                p.track.discard();
                p.cc = None;
                p.pcr = None;
                p.section.clear();
            }
            if b[4] >= 7 && b[5] & 16 != 0 {
                let base = ((u32::from_be_bytes(b[6..10].try_into().unwrap()) as u64) << 1)
                    | (b[10] >> 7) as u64;
                let ticks = base * 300 + (((b[10] & 1) as u64) << 8) + b[11] as u64;
                let wrap = (1u64 << 33) * 300;
                if let Some(prev) = p.pcr {
                    if (ticks + wrap - prev) % wrap > 2_700_000 {
                        self.pcr_errors += 1;
                    }
                }
                p.pcr = Some(ticks);
                if Some(id) == self.pcr_pid {
                    self.clock = Some(Instant::now());
                }
            }
        }
        if b[3] & 16 == 0 {
            return;
        }
        let cc = b[3] & 15;
        if let Some(prev) = p.cc {
            if prev == cc && p.last == b && !p.duplicate {
                p.duplicate = true;
                return;
            }
            if (prev + 1) % 16 != cc {
                self.cc += 1;
                p.track.discard();
                p.errors += 1;
                p.section.clear();
            }
        }
        p.duplicate = false;
        p.cc = Some(cc);
        p.last.clear();
        p.last.extend_from_slice(b);
        if b[3] & 192 != 0 {
            self.scrambled += 1;
            p.track.discard();
            return;
        }
        p.seen = Some(Instant::now());
        let data = &b[offset..];
        if id == 0 || id == 17 || Some(id) == self.program.map(|x| x.1) {
            self.section(id, first, data);
        } else if let Some(&t) = self.tracks.get(&id).filter(|t| codec(**t).0 != "data") {
            if first && data.len() >= 3 && !data.starts_with(&[0, 0, 1]) {
                self.pes += 1;
            }
            p.track.push(t, first, data);
        }
    }
    fn section(&mut self, id: u16, first: bool, mut data: &[u8]) {
        if first {
            let skip = data[0] as usize + 1;
            if skip > data.len() {
                self.psi += 1;
                self.pids.get_mut(&id).unwrap().section.clear();
                return;
            }
            if !self.pids[&id].section.is_empty() {
                self.section(id, false, &data[1..skip]);
            }
            self.pids.get_mut(&id).unwrap().section.clear();
            data = &data[skip..];
        } else if self.pids[&id].section.is_empty() {
            return;
        }
        let s = &mut self.pids.get_mut(&id).unwrap().section;
        s.extend_from_slice(data);
        if s.len() < 3 {
            return;
        }
        let len = 3 + ((pid(&s[1..]) & 4095) as usize);
        if !(12..=1024).contains(&len) {
            self.psi += 1;
            s.clear();
            return;
        }
        if s.len() < len {
            return;
        }
        let section = std::mem::take(s);
        if crc(&section[..len]) != 0 {
            self.psi += 1;
            return;
        }
        let b = &section[..len - 4];
        if b[5] & 1 == 0 {
            return;
        }
        let now = Some(Instant::now());
        match (id, b[0]) {
            (0, 0) => {
                let program = b[8..]
                    .as_chunks::<4>()
                    .0
                    .iter()
                    .find(|v| v[..2] != [0, 0])
                    .map(|v| (u16::from_be_bytes([v[0], v[1]]), pid(&v[2..])));
                if program != self.program {
                    self.pmt = None;
                    self.tracks.clear();
                    self.languages.clear();
                    for p in self.pids.values_mut() {
                        p.track = Default::default();
                    }
                    self.clock = None;
                    self.pcr_pid = None;
                    self.program = program;
                }
                self.pat = now;
            }
            (17, 0x42) if b.len() >= 11 => {
                self.sdt = now;
            }
            (_, 2)
                if b.len() >= 12
                    && self.program == Some((u16::from_be_bytes([b[3], b[4]]), id)) =>
            {
                let mut i = 12 + (pid(&b[10..]) & 4095) as usize;
                let mut tracks = BTreeMap::new();
                let mut languages = BTreeMap::new();
                while i + 5 <= b.len() {
                    let end = i + 5 + (pid(&b[i + 3..]) & 4095) as usize;
                    if end > b.len() {
                        self.psi += 1;
                        return;
                    }
                    let mut t = b[i];
                    let mut d = i + 5;
                    let key = pid(&b[i + 1..]);
                    while d + 2 <= end {
                        let next = d + 2 + b[d + 1] as usize;
                        if next > end {
                            self.psi += 1;
                            return;
                        }
                        match b[d] {
                            0x6a if t == 6 => t = 129,
                            0x7a if t == 6 => t = 135,
                            10 if next >= d + 6
                                && b[d + 2..d + 5].iter().all(u8::is_ascii_alphabetic) =>
                            {
                                languages.insert(
                                    key,
                                    String::from_utf8_lossy(&b[d + 2..d + 5]).into_owned(),
                                );
                            }
                            _ => {}
                        }
                        d = next;
                    }
                    tracks.insert(pid(&b[i + 1..]), t);
                    i = end;
                }
                if i != b.len() {
                    self.psi += 1;
                    return;
                }
                if self.tracks != tracks {
                    for (key, p) in &mut self.pids {
                        if self.tracks.get(key) != tracks.get(key) {
                            p.track = Default::default();
                            p.seen = None;
                        }
                    }
                }
                self.languages = languages;
                self.tracks = tracks;
                self.pcr_pid = Some(pid(&b[8..]));
                self.pmt = now;
            }
            _ => {}
        }
    }
    pub fn report(&mut self, id: u32) -> Value {
        let now = Instant::now();
        let seconds = self
            .start
            .replace(now)
            .map_or(1., |x| now.duration_since(x).as_secs_f64())
            .max(0.001);
        let rate = |n: u64| (n as f64 * 1504. / seconds).round() as u64;
        let mut rows = Vec::new();
        let mut missing = Vec::new();
        for (&key, &t) in &self.tracks {
            if codec(t).0 != "data" && !self.pids.get(&key).is_some_and(|p| recent(p.seen)) {
                missing.push(key);
            }
        }
        for (&key, p) in &mut self.pids {
            let (kind, name) = match key {
                0 => ("PAT", "—"),
                17 => ("SDT", "—"),
                8191 => ("Null", "—"),
                k if Some(k) == self.program.map(|v| v.1) => ("PMT", "—"),
                _ => codec(*self.tracks.get(&key).unwrap_or(&0)),
            };
            rows.push(
                json!({"pid":key,"type":kind,"codec":name,"bps":rate(p.packets),"cc":p.errors,
                "language":self.languages.get(&key),"format":p.track.details()}),
            );
            p.packets = 0;
            p.errors = 0;
        }
        let result = json!({"id":id,"bps":rate(self.packets),"cc":self.cc,"tei":self.tei,"pes":self.pes,
            "syncBytes":self.sync,"psi":self.psi,"scrambled":self.scrambled,"pcrErrors":self.pcr_errors,
            "pat":recent(self.pat),"pmt":recent(self.pmt),"sdt":recent(self.sdt),"pcr":recent(self.clock),
            "missing":missing,"limited":self.overflow,"pids":rows});
        self.packets = 0;
        self.cc = 0;
        self.tei = 0;
        self.pes = 0;
        self.sync = 0;
        self.psi = 0;
        self.scrambled = 0;
        self.pcr_errors = 0;
        result
    }
}
