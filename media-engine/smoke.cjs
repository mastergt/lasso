// Linux, from project root, after both release builds. No network or DB.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { MediaMonitor } = require('../dist/streams/media-monitor');

test('warmup and source markers stay separate from failover measurements', async () => {
  const saved = [];
  const monitor = new MediaMonitor(
    { get: (key) => ({ mediaEnabled: 'true', mediaWarmupSeconds: '60' })[key] },
    { record: (_, point) => saved.push(point) },
  );
  const block = Buffer.alloc(188 * 8, 255);
  for (let i = 0; i < 8; i++) block.set([0x47, 1, 0, 16], 188 * i);
  const measure = async (uri) => {
    const tap = monitor.open(1, undefined, undefined, uri);
    try {
      tap.write(block);
      for (let i = 0; i < 40; i++) {
        await delay(100);
        const q = monitor.snapshot(1);
        if (q.current) return q;
      }
      assert.fail('No lasso-media report');
    } finally {
      tap.close();
    }
  };
  monitor.onModuleInit();
  try {
    const first = await measure('test-input-A');
    assert.equal(first.state, 'Инициализация');
    assert.equal(first.points[0].state, 'Ошибки MPEG-TS');
    const second = await measure('test-input-B');
    assert.equal(second.points.length, 1);
    assert.equal(second.timeline.length, 2);
    assert.equal(second.totals[0], second.current.cc);
    assert.equal(saved[1].note, 'Смена входа');
    assert.equal(saved[0].note, undefined);
    assert.doesNotMatch(JSON.stringify(second), /test-input/);
  } finally {
    monitor.onModuleDestroy();
  }
});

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
