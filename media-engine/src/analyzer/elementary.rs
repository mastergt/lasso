use serde_json::{json, Value};

// Inspect the prefix of a PES, never retain a complete picture. All lengths
// and bit offsets below are untrusted, including SPS cropping and Exp-Golomb.
const CAP: usize = 8192;
#[derive(Default)]
pub(super) struct Track {
    prefix: Vec<u8>,
    collecting: bool,
    format: Value,
    frames: u64,
    key: Option<u64>,
    gop: Option<u64>,
    first_ts: Option<(u64, u64)>,
    fps: Option<f64>,
}
impl Track {
    pub fn push(&mut self, kind: u8, start: bool, bytes: &[u8]) {
        if start {
            if self.collecting {
                self.inspect(kind);
            }
            self.collecting = true;
            self.prefix.clear();
        }
        if !self.collecting {
            return;
        }
        self.prefix
            .extend_from_slice(&bytes[..bytes.len().min(CAP - self.prefix.len())]);
        if self.prefix.len() == CAP {
            self.inspect(kind);
            self.collecting = false;
        }
    }
    pub fn discard(&mut self) {
        self.collecting = false;
        self.first_ts = None;
        self.key = None;
        self.gop = None;
        self.fps = None;
    }
    pub fn details(&self) -> Value {
        let mut v = self.format.clone();
        if let Some(n) = self.gop {
            v["gop"] = json!(n)
        }
        if let Some(fps) = self.fps {
            v["fps"] = json!(fps)
        }
        v
    }
    fn inspect(&mut self, kind: u8) {
        let p = &self.prefix;
        if p.len() < 9 || !p.starts_with(&[0, 0, 1]) {
            return;
        }
        let Some(es) = p.get(9 + p[8] as usize..) else {
            return;
        };
        if !matches!(kind, 1 | 2 | 16 | 27 | 36) {
            if let Some(v) = audio(kind, es) {
                self.format = v
            }
            return;
        }
        let mut frame = kind == 16;
        let mut key = false;
        let mut rest = es;
        while let Some(i) = rest.windows(3).position(|w| w == [0, 0, 1]) {
            rest = &rest[i + 3..];
            let Some(&head) = rest.first() else { break };
            let nal = match kind {
                27 => head & 31,
                36 => (head >> 1) & 63,
                _ => head,
            };
            match (kind, nal) {
                (27, 7) | (36, 33) | (1 | 2, 179) => {
                    if let Some(v) = video(kind, rest) {
                        if self.format != v {
                            self.gop = None;
                            self.key = None;
                            self.first_ts = None;
                            self.fps = None;
                        }
                        self.format = v;
                    }
                }
                (27, 1..=5) => {
                    frame = true;
                    key = nal == 5;
                    break;
                }
                (36, 0..=31) => {
                    frame = true;
                    key = (16..=21).contains(&nal);
                    break;
                }
                (1 | 2, 0) if rest.len() >= 3 => {
                    frame = true;
                    key = (rest[2] >> 3) & 7 == 1;
                    break;
                }
                _ => {}
            }
        }
        if !frame {
            return;
        }
        self.frames += 1;
        if key {
            if let Some(last) = self.key.replace(self.frames) {
                self.gop = Some(self.frames - last)
            }
        }
        // DTS is monotonic even for B pictures. Use PTS for streams without DTS.
        if p[7] & 128 != 0 {
            let off = if p[7] & 64 != 0 { 14 } else { 9 };
            if off + 5 > 9 + p[8] as usize {
                return;
            }
            let b = &p[off..];
            let ts = (((b[0] & 14) as u64) << 29)
                | ((b[1] as u64) << 22)
                | (((b[2] & 254) as u64) << 14)
                | ((b[3] as u64) << 7)
                | ((b[4] as u64) >> 1);
            let (last, n) = *self.first_ts.get_or_insert((ts, self.frames));
            let ticks = ts.wrapping_sub(last) & ((1 << 33) - 1);
            if ticks >= 90000 {
                let rate = (self.frames - n) as f64 * 90000.0 / ticks as f64;
                self.fps = (ticks <= 450000 && (1.0..=240.0).contains(&rate))
                    .then(|| (rate * 100.0).round() / 100.0);
                self.first_ts = Some((ts, self.frames));
            }
        }
    }
}

struct Bits {
    bytes: Vec<u8>,
    pos: usize,
}
impl Bits {
    fn new(es: &[u8]) -> Self {
        let mut bytes = Vec::new();
        let mut zeros = 0;
        for &b in es.iter().take(2048) {
            if zeros >= 2 {
                if b == 1 {
                    break;
                }
                if b == 3 {
                    zeros = 0;
                    continue;
                }
            }
            zeros = if b == 0 { zeros + 1 } else { 0 };
            bytes.push(b);
        }
        Self { bytes, pos: 0 }
    }
    fn read(&mut self, n: usize) -> Option<u32> {
        let mut v = 0;
        for _ in 0..n {
            v = (v << 1) | ((self.bytes.get(self.pos / 8)? >> (7 - self.pos % 8)) & 1) as u32;
            self.pos += 1
        }
        Some(v)
    }
    fn flag(&mut self) -> Option<bool> {
        Some(self.read(1)? != 0)
    }
    fn ue(&mut self) -> Option<u32> {
        let mut n = 0;
        while !self.flag()? {
            n += 1;
            if n > 24 {
                return None;
            }
        }
        Some((1 << n) - 1 + self.read(n)?)
    }
    fn scaling(&mut self, size: usize) -> Option<()> {
        let (mut last, mut next) = (8, 8);
        for _ in 0..size {
            if next != 0 {
                let x = self.ue()? as i32;
                let delta = if x % 2 == 0 { -(x / 2) } else { (x + 1) / 2 };
                next = (last + delta + 256) & 255;
            }
            if next != 0 {
                last = next
            }
        }
        Some(())
    }
}
fn ratio(w: u32, h: u32, mut a: u32, mut b: u32) -> Option<String> {
    if a == 0 || b == 0 {
        return None;
    }
    a = w.checked_mul(a)?;
    b = h.checked_mul(b)?;
    let (mut x, mut y) = (a, b);
    while y != 0 {
        (x, y) = (y, x % y);
    }
    Some(format!("{}:{}", a / x, b / x))
}
fn aspect(r: &mut Bits, w: u32, h: u32) -> Option<String> {
    if !r.flag()? || !r.flag()? {
        return None;
    }
    let id = r.read(8)?;
    let (a, b) = if id == 255 {
        (r.read(16)?, r.read(16)?)
    } else {
        *[
            (0, 0),
            (1, 1),
            (12, 11),
            (10, 11),
            (16, 11),
            (40, 33),
            (24, 11),
            (20, 11),
            (32, 11),
            (80, 33),
            (18, 11),
            (15, 11),
            (64, 33),
            (160, 99),
            (4, 3),
            (3, 2),
            (2, 1),
        ]
        .get(id as usize)?
    };
    ratio(w, h, a, b)
}
fn video(kind: u8, es: &[u8]) -> Option<Value> {
    if kind <= 2 {
        let b = es.get(1..5)?;
        let width = (b[0] as u32) << 4 | u32::from(b[1] >> 4);
        let height = (u32::from(b[1] & 15) << 8) | u32::from(b[2]);
        let dar = match b[3] >> 4 {
            1 => ratio(width, height, 1, 1),
            2 => Some("4:3".into()),
            3 => Some("16:9".into()),
            4 => Some("221:100".into()),
            _ => None,
        };
        if width == 0 || height == 0 {
            return None;
        }
        let mut v = json!({"width":width,"height":height,"aspect":dar,"depth":8});
        if kind == 2 {
            if let Some(i) = es.windows(4).position(|w| w == [0, 0, 1, 181]) {
                let ext = es.get(i + 4..i + 6)?;
                if ext[0] >> 4 == 1 {
                    let pl = (ext[0] << 4) | (ext[1] >> 4);
                    v["profile"] = json!(match (pl >> 4) & 7 {
                        1 => "High",
                        4 => "Main",
                        5 => "Simple",
                        _ => "—",
                    });
                    v["level"] = json!(match pl & 15 {
                        4 => "High",
                        6 => "High 1440",
                        8 => "Main",
                        10 => "Low",
                        _ => "—",
                    });
                    v["scan"] = json!(if ext[1] & 8 != 0 { "p" } else { "i" });
                    v["chroma"] =
                        json!(["—", "4:2:0", "4:2:2", "4:4:4"][((ext[1] >> 1) & 3) as usize]);
                }
            }
        }
        return Some(v);
    }
    let mut r = Bits::new(es.get(if kind == 27 { 1 } else { 2 }..)?);
    let (profile, level, width, height, chroma, depth, scan, dar);
    if kind == 27 {
        let id = r.read(8)?;
        profile = match id {
            66 => "Baseline",
            77 => "Main",
            88 => "Extended",
            100 => "High",
            110 => "High 10",
            122 => "High 4:2:2",
            244 => "High 4:4:4",
            _ => "—",
        };
        r.read(8)?;
        level = r.read(8)? as f64 / 10.;
        r.ue()?;
        if matches!(
            id,
            100 | 110 | 122 | 244 | 44 | 83 | 86 | 118 | 128 | 138 | 139 | 134 | 135
        ) {
            chroma = r.ue()?;
            if chroma == 3 {
                r.flag()?;
            }
            depth = 8 + r.ue()?;
            r.ue()?;
            r.flag()?;
            if r.flag()? {
                for i in 0..if chroma == 3 { 12 } else { 8 } {
                    if r.flag()? {
                        r.scaling(if i < 6 { 16 } else { 64 })?
                    }
                }
            }
        } else {
            chroma = 1;
            depth = 8;
        }
        r.ue()?;
        match r.ue()? {
            0 => {
                r.ue()?;
            }
            1 => {
                r.flag()?;
                r.ue()?;
                r.ue()?;
                let n = r.ue()?;
                if n > 255 {
                    return None;
                }
                for _ in 0..n {
                    r.ue()?;
                }
            }
            2 => {}
            _ => return None,
        }
        r.ue()?;
        r.flag()?;
        let w = (r.ue()? + 1) * 16;
        let h = (r.ue()? + 1) * 16;
        let progressive = r.flag()?;
        scan = if progressive { "p" } else { "i" };
        if !progressive {
            r.flag()?;
        }
        let fields = if progressive { 1 } else { 2 };
        r.flag()?;
        let (x, y) = crop(&mut r, chroma)?;
        width = w.checked_sub(x)?;
        height = (h * fields).checked_sub(y * fields)?;
        dar = aspect(&mut r, width, height);
    } else {
        r.read(4)?;
        let layers = r.read(3)?;
        r.flag()?;
        r.read(3)?;
        profile = match r.read(5)? {
            1 => "Main",
            2 => "Main 10",
            3 => "Main Still Picture",
            4 => "Range Extensions",
            _ => "—",
        };
        r.read(32)?;
        scan = match r.read(2)? {
            2 => "p",
            1 => "i",
            _ => "",
        };
        r.read(22)?;
        r.read(24)?;
        level = (r.read(8)? as f64 / 3.).round() / 10.;
        let mut flags = Vec::new();
        for _ in 0..layers {
            flags.push((r.flag()?, r.flag()?))
        }
        if layers > 0 {
            r.read(2 * (8 - layers) as usize)?;
        }
        for (p, l) in flags {
            if p {
                r.read(32)?;
                r.read(32)?;
                r.read(24)?;
            }
            if l {
                r.read(8)?;
            }
        }
        r.ue()?;
        chroma = r.ue()?;
        if chroma == 3 {
            r.flag()?;
        }
        let w = r.ue()?;
        let h = r.ue()?;
        let (x, y) = crop(&mut r, chroma)?;
        width = w.checked_sub(x)?;
        height = h.checked_sub(y)?;
        depth = 8 + r.ue()?;
        dar = hevc_aspect(&mut r, layers, width, height);
    }
    if !(1..=32768).contains(&width) || !(1..=32768).contains(&height) || depth > 16 {
        return None;
    }
    let color = ["4:0:0", "4:2:0", "4:2:2", "4:4:4"].get(chroma as usize)?;
    Some(
        json!({"width":width,"height":height,"profile":profile,"level":level,"depth":depth,"chroma":color,"scan":scan,"aspect":dar}),
    )
}
fn crop(r: &mut Bits, chroma: u32) -> Option<(u32, u32)> {
    if !r.flag()? {
        return Some((0, 0));
    }
    Some((
        (r.ue()? + r.ue()?) * if matches!(chroma, 1 | 2) { 2 } else { 1 },
        (r.ue()? + r.ue()?) * if chroma == 1 { 2 } else { 1 },
    ))
}
fn hevc_aspect(r: &mut Bits, layers: u32, w: u32, h: u32) -> Option<String> {
    r.ue()?;
    let poc = r.ue()? + 4;
    let first = if r.flag()? { 0 } else { layers };
    for _ in first..=layers {
        r.ue()?;
        r.ue()?;
        r.ue()?;
    }
    for _ in 0..6 {
        r.ue()?;
    }
    if r.flag()? && r.flag()? {
        return None;
    }
    r.read(2)?;
    if r.flag()? {
        r.read(8)?;
        r.ue()?;
        r.ue()?;
        r.flag()?;
    }
    let sets = r.ue()?;
    if sets > 64 {
        return None;
    }
    let mut prev = 0;
    for i in 0..sets {
        if i > 0 && r.flag()? {
            r.flag()?;
            r.ue()?;
            let mut n = 0;
            for _ in 0..=prev {
                if r.flag()? || r.flag()? {
                    n += 1
                }
            }
            prev = n;
        } else {
            prev = r.ue()? + r.ue()?;
            if prev > 64 {
                return None;
            }
            for _ in 0..prev {
                r.ue()?;
                r.flag()?;
            }
        }
    }
    if r.flag()? {
        let n = r.ue()?;
        if n > 32 || poc > 32 {
            return None;
        }
        for _ in 0..n {
            r.read(poc as usize)?;
            r.flag()?;
        }
    }
    r.read(2)?;
    aspect(r, w, h)
}
fn audio(kind: u8, es: &[u8]) -> Option<Value> {
    let b = es.get(..7)?;
    let (hz, channels, profile);
    match kind {
        15 if b[0] == 255 && b[1] & 0xf6 == 0xf0 => {
            hz = *[
                96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000,
                7350,
            ]
            .get(((b[2] >> 2) & 15) as usize)?;
            channels = [0, 1, 2, 3, 4, 5, 6, 8][(((b[2] & 1) << 2) | (b[3] >> 6)) as usize];
            profile = ["Main", "LC", "SSR", "LTP"][(b[2] >> 6) as usize];
        }
        3 | 4 if b[0] == 255 && b[1] & 224 == 224 => {
            let shift = match (b[1] >> 3) & 3 {
                3 => 0,
                2 => 1,
                0 => 2,
                _ => return None,
            };
            hz = *[44100, 48000, 32000].get(((b[2] >> 2) & 3) as usize)? >> shift;
            channels = if b[3] >> 6 == 3 { 1 } else { 2 };
            profile = "";
        }
        129 | 135 if b[..2] == [11, 119] => {
            let mut r = Bits::new(&b[4..]);
            let f = r.read(2)?;
            let mode;
            if kind == 129 {
                hz = *[48000, 44100, 32000].get(f as usize)?;
                r.read(14)?;
                mode = r.read(3)?;
                if mode & 1 != 0 && mode != 1 {
                    r.read(2)?;
                }
                if mode & 4 != 0 {
                    r.read(2)?;
                }
                if mode == 2 {
                    r.read(2)?;
                }
            } else {
                let n = r.read(2)?;
                hz = if f == 3 {
                    *[24000, 22050, 16000].get(n as usize)?
                } else {
                    [48000, 44100, 32000][f as usize]
                };
                mode = r.read(3)?;
            }
            channels = [2, 1, 2, 3, 3, 4, 4, 5][mode as usize] + r.read(1)?;
            profile = "";
        }
        _ => return None,
    }
    Some(json!({"sampleRate":hz,"channels":channels,"profile":profile}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fragmented_pes_and_loss() {
        let mut t = Track::default();
        let pes = [0, 0, 1, 192, 0, 10, 128, 0, 0, 255, 241, 76, 128, 0, 0, 0];
        for (i, p) in pes.chunks(2).enumerate() {
            t.push(15, i == 0, p);
        }
        t.push(15, true, &pes);
        assert_eq!(
            t.details(),
            json!({"sampleRate":48000,"channels":2,"profile":"LC"})
        );
        t.discard();
        t.push(15, false, &[0; CAP + 10]);
        assert!(!t.collecting);
    }
    #[test]
    fn malformed_headers_stay_bounded() {
        for size in 0..96 {
            for byte in [0, 1, 3, 127, 255] {
                let bytes = vec![byte; size];
                for kind in [1, 2, 27, 36] {
                    video(kind, &bytes);
                }
                for kind in [3, 4, 15, 129, 135] {
                    audio(kind, &bytes);
                }
            }
        }
        let mut t = Track::default();
        t.push(27, true, &[255; 2 * CAP]);
        assert_eq!(t.prefix.len(), CAP);
        assert!(!t.collecting);
    }
}
