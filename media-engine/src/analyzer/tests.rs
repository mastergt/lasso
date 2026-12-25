use super::*;
#[test]
fn pcr_wrap_gap_and_discontinuity() {
    let mut a = Analyzer {
        pcr_pid: Some(256),
        ..Default::default()
    };
    for (base, reset) in [
        ((1u64 << 33) - 3600, false),
        (0, false),
        (9000, false),
        (19800, false),
        (0, true),
    ] {
        let mut b = packet(256, 0);
        b[3] = 0x20;
        b[4] = 183;
        b[5] = if reset { 0x90 } else { 0x10 };
        b[6..10].copy_from_slice(&((base >> 1) as u32).to_be_bytes());
        b[10] = 0x7e;
        b[11] = 0;
        a.feed(&b);
    }
    assert_eq!(a.pcr_errors, 1);
    assert!(recent(a.clock));
}
fn packet(id: u16, c: u8) -> [u8; TS] {
    let mut b = [0xff; TS];
    b[..4].copy_from_slice(&[0x47, (id >> 8) as u8, id as u8, 16 | c]);
    b
}
#[test]
fn resync_and_counter() {
    let mut a = Analyzer::default();
    a.feed(&[3, 4, 5]);
    for c in [15, 0, 0, 2] {
        let b = packet(256, c);
        for chunk in b.chunks(13) {
            a.feed(chunk)
        }
    }
    let r = a.report(1);
    assert_eq!(r["syncBytes"], 3);
    assert_eq!(r["cc"], 1);
    assert_eq!(r["pids"][0]["cc"], 1);
    assert_eq!(a.report(1)["cc"], 0);
}
#[test]
fn ignores_adaptation_and_discontinuity() {
    let mut a = Analyzer::default();
    a.feed(&packet(12, 1));
    let mut b = packet(12, 1);
    b[3] = 0x21;
    b[4] = 183;
    b[5] = 0;
    a.feed(&b);
    a.feed(&packet(12, 2));
    b[3] = 0x39;
    b[4] = 1;
    b[5] = 128;
    a.feed(&b);
    a.feed(&packet(8191, 3));
    a.feed(&packet(8191, 8));
    assert_eq!(a.cc, 0);
    b[1] |= 128;
    a.feed(&b);
    assert_eq!(a.tei, 1);
}
#[test]
fn fragmented_tables_and_invalid_pes() {
    let mut a = Analyzer::default();
    a.pids.entry(0).or_default();
    let mut pat = vec![0, 0, 0xb0, 13, 0, 1, 193, 0, 0, 0, 1, 0xf0, 0];
    pat.extend(crc(&pat[1..]).to_be_bytes());
    a.section(0, true, &pat[..7]);
    a.section(0, false, &pat[7..]);
    assert_eq!(a.program, Some((1, 4096)));
    pat[10] = 2;
    a.section(0, true, &pat);
    assert_eq!(a.psi, 1);
    let mut pmt = vec![
        0, 2, 0xb0, 18, 0, 1, 193, 0, 0, 0xe1, 0, 0xf0, 0, 27, 0xe1, 0, 0xf0, 0,
    ];
    pmt.extend(crc(&pmt[1..]).to_be_bytes());
    a.pids.entry(4096).or_default();
    a.section(4096, true, &pmt);
    assert_eq!(a.report(1)["missing"][0], 256);
    let mut b = packet(256, 0);
    b[1] |= 64;
    a.feed(&b);
    assert_eq!(a.pes, 1);
    assert_eq!(a.tracks[&256], 27);
}
#[test]
fn malformed_packets_stay_bounded() {
    let mut a = Analyzer::default();
    for i in 0..8192 {
        let mut b = packet(i, 0);
        b[3] = 48;
        b[4] = i as u8;
        b[1] |= 64;
        a.feed(&b);
    }
    assert_eq!(a.pids.len(), MAX_PIDS);
    assert!(a.overflow);
}
