use std::{
    collections::VecDeque,
    rc::Rc,
    time::{Duration, Instant},
};

const TS: usize = 188;
const MAX_BYTES: usize = 8 * 1024 * 1024;
type Position = (u64, usize);

#[derive(Default)]
pub struct Ring {
    blocks: VecDeque<(Instant, Rc<[u8]>)>,
    first: u64,
    pat: Option<Position>,
    key: Option<Position>,
    tail: Vec<u8>,
    pub bytes: usize,
    pub received: u64,
    pub last: Option<Instant>,
}

impl Ring {
    fn end(&self) -> u64 {
        self.first + self.blocks.len() as u64
    }
    pub fn start(&self) -> Position {
        [self.key, self.pat]
            .into_iter()
            .flatten()
            .find(|p| p.0 >= self.first)
            .unwrap_or((self.end(), 0))
    }
    // A lagging reader is disconnected; other readers never wait for it.
    pub fn get(&self, pos: u64) -> Result<Option<Rc<[u8]>>, ()> {
        let index = pos.checked_sub(self.first).ok_or(())?;
        Ok(self.blocks.get(index as usize).map(|b| b.1.clone()))
    }
    pub fn trim(&mut self, window: Duration) {
        while let Some((at, data)) = self.blocks.front() {
            if self.bytes <= MAX_BYTES && self.blocks.len() <= 4096 && at.elapsed() <= window {
                break;
            }
            self.bytes -= data.len();
            self.blocks.pop_front();
            self.first += 1;
        }
    }
    pub fn push(&mut self, mut data: Vec<u8>, window: Duration) {
        if !self.tail.is_empty() {
            self.tail.append(&mut data);
            data = std::mem::take(&mut self.tail);
        }
        let mut i = 0;
        let mut out = Vec::with_capacity(data.len());
        while i + TS <= data.len() {
            let p = &data[i..i + TS];
            if p[0] != 0x47 || data.get(i + TS).is_some_and(|b| *b != 0x47) {
                i += 1;
                continue;
            }
            if p[1] & 0x40 != 0 {
                if p[1] & 31 == 0 && p[2] == 0 {
                    self.pat = Some((self.end(), out.len()));
                }
                let pes = 5 + p[4] as usize;
                if p[3] & 0x30 == 0x30
                    && p[4] > 0
                    && p[5] & 0x40 != 0
                    && pes + 4 <= TS
                    && p[pes..pes + 3] == [0, 0, 1]
                    && p[pes + 3] & 0xf0 == 0xe0
                {
                    self.key = self.pat;
                }
            }
            out.extend_from_slice(p);
            i += TS;
        }
        self.tail.extend_from_slice(&data[i..]);
        if out.is_empty() {
            return;
        }
        let now = Instant::now();
        self.last = Some(now);
        self.bytes += out.len();
        self.received += out.len() as u64;
        self.blocks.push_back((now, out.into()));
        self.trim(window);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn packet(pid: u8) -> Vec<u8> {
        let mut p = vec![0; TS];
        p[..4].copy_from_slice(&[71, 64, pid, 16]);
        p
    }
    #[test]
    fn aligns_and_finds_video_pat() {
        let mut r = Ring::default();
        let mut video = packet(1);
        video[3..10].copy_from_slice(&[48, 1, 64, 0, 0, 1, 224]);
        let mut audio = video.clone();
        audio[9] = 192;
        let data = [packet(9), packet(0), video, packet(0), audio].concat();
        r.push(data[..47].to_vec(), Duration::from_secs(2));
        assert_eq!(r.bytes, 0);
        r.push(data[47..].to_vec(), Duration::from_secs(2));
        assert_eq!(r.start(), (0, 188));
        assert_eq!(r.bytes, data.len());
    }
    #[test]
    fn bounded_readers() {
        let mut r = Ring::default();
        for _ in 0..4100 {
            r.push(packet(0), Duration::from_secs(10))
        }
        assert!(r.get(0).is_err());
        assert!(r.get(4099).unwrap().is_some());
        assert!(r.get(4100).unwrap().is_none());
    }
}
