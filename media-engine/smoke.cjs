// Linux, from project root, after both release builds. No network or DB.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { MediaMonitor } = require('../dist/streams/media-monitor');

test('42 outputs, bounded loss and recovery after a stalled analyzer', async () => {
  const monitor = new MediaMonitor(
    { get: (key) => (key === 'mediaEnabled' ? 'true' : '') },
    { record() {} },
  );
  const block = Buffer.alloc(188 * 40, 255);
  for (let offset = 0; offset < block.length; offset += 188)
    block.set([0x47, 0x1f, 0xff, 0x10], offset);
  monitor.onModuleInit();
  const taps = Array.from({ length: 42 }, (_, i) => monitor.open(i + 1));
  let bytes = 0;
  const timer = setInterval(() => {
    for (const tap of taps) tap.write(block);
    bytes += block.length * taps.length;
  }, 10);
  const snapshots = () => taps.map((_, i) => monitor.snapshot(i + 1));
  try {
    await delay(10500);
    const active = snapshots().filter((s) => s.current?.bps > 0).length;
    const dropped = snapshots().reduce((sum, s) => sum + s.dropped, 0);
    console.log({ active, bytes, dropped });
    assert.equal(active, 42);
    assert.equal(dropped, 0);
    const child = monitor.child;
    child.kill('SIGSTOP');
    await delay(1500);
    assert.ok(child.stdin.writableLength < 3 * 1024 * 1024);
    assert.ok(snapshots().some((s) => s.dropped > 0));
    await delay(8200);
    assert.notEqual(monitor.child?.pid, child.pid);
    assert.ok(snapshots().every((s) => s.current?.bps > 0));
  } finally {
    clearInterval(timer);
    monitor.onModuleDestroy();
  }
});
