// Standalone Linux test. All listeners and media destinations are loopback-only.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createSocket } = require('node:dgram');
const { once } = require('node:events');
const { mkdtemp, mkdir, rm } = require('node:fs/promises');
const { createServer, get } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { MediaCore } = require('../dist/streams/media-core');
const { MediaPolicy } = require('../dist/streams/media-policy');
const { defaults } = require('../dist/streams/http-settings');

const host = '127.0.0.1';
const count = Number(process.argv[2] ?? 42);
const seconds = Number(process.argv[3] ?? 5);
const monitor = process.argv.includes('--media');
const now = () => performance.now();

async function listen(server) {
  server.listen(0, host);
  await once(server, 'listening');
  return server.address().port;
}

async function run() {
  assert(
    Number.isInteger(count) && count >= 1 && count <= 42,
    'Нужно 1–42 канала',
  );
  assert(
    Number.isInteger(seconds) && seconds >= 1 && seconds <= 3600,
    'Замер: 1–3600 секунд',
  );
  const dir = await mkdtemp(join(tmpdir(), 'lasso-load-'));
  const socket = join(dir, 'control.sock');
  const storage = join(dir, 'state');
  const core = new MediaCore({
    get: (key) => (key === 'coreSocket' ? socket : 'rust'),
  });
  const policy = new MediaPolicy();
  const clients = new Set();
  const source = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'video/mp2t' });
    clients.add(res);
    res.once('close', () => clients.delete(res));
  });
  const channels = [];
  let daemon, generator, failure;
  const fail = (err) => {
    failure ??= err;
  };
  const interrupt = () => fail(Error('Тест прерван'));
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  const status = () => core.call({ op: 'status' });
  const start = () =>
    spawn(join(__dirname, 'target/release/lasso-core'), [socket, storage], {
      stdio: 'inherit',
    }).on('error', fail);
  async function until(test, stopped = false) {
    const deadline = now() + 30000;
    do {
      if (failure) throw failure;
      if (!stopped)
        assert(
          daemon.exitCode === null && daemon.signalCode === null,
          'Ядро завершилось',
        );
      if (await test()) return;
      await delay(50);
    } while (now() < deadline);
    throw Error(
      `Тайм-аут. UDP: ${channels.filter((c) => c.udp).length}, HTTP: ${channels.filter((c) => c.http).length}, входы: ${clients.size}`,
    );
  }
  async function stop(child) {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const done = once(child, 'exit');
      child.kill('SIGKILL');
      await done;
    }
  }
  const disconnect = () => {
    for (const c of channels) {
      c.request?.destroy();
      c.request = undefined;
    }
  };
  async function measure(phase, begin, port) {
    await until(async () => {
      const snap = await status().catch(() => null);
      if (!snap?.http.started) return false;
      assert.equal(snap.streams.length, count);
      assert(
        snap.recovery.saved && !snap.recovery.failed && !snap.recovery.skipped,
      );
      if (phase === 'recovery') assert.equal(snap.recovery.restored, count);
      return true;
    });
    for (const c of channels) {
      const req = (c.request = get(
        { host, port, path: `/live/${c.id}`, agent: false },
        (res) => {
          if (res.statusCode !== 200)
            return fail(Error(`HTTP ${c.id}: ${res.statusCode}`));
          res.on('data', (data) => {
            if (c.request !== req) return;
            if (!c.http && data[0] !== 0x47)
              fail(Error(`HTTP ${c.id}: нет синхронизации TS`));
            c.http += data.length;
          });
          res.on('close', () => {
            if (c.request === req)
              fail(Error(`HTTP ${c.id}: соединение закрыто`));
          });
          res.on('error', (err) => {
            if (c.request === req) fail(err);
          });
        },
      ));
      req.on('error', (err) => {
        if (c.request === req) fail(err);
      });
    }
    await until(() =>
      channels.every((c) => c.udp >= 188 * 100 && c.http >= 188 * 100),
    );
    const signalMs = Math.round(now() - begin);
    const before = await status();
    const t = now();
    let udp = 0,
      http = 0;
    for (let second = 1; second <= seconds; second++) {
      const baseline = channels.map((c) => [c.udp, c.http]);
      await delay(1000);
      if (failure) throw failure;
      for (const [i, c] of channels.entries()) {
        const u = c.udp - baseline[i][0],
          h = c.http - baseline[i][1];
        assert(
          u > 0 && h > 0,
          `${phase}, секунда ${second}, канал ${c.id}: UDP ${u} Б, HTTP ${h} Б`,
        );
        udp += u;
        http += h;
      }
    }
    const elapsed = now() - t;
    const after = await status();
    if (monitor) {
      assert.equal(after.reserve.quality.outputs, count);
      assert.equal(after.reserve.quality.errors, 0);
    }
    if (failure) throw failure;
    assert.equal(after.streams.length, count);
    assert.equal(after.http.dropped, 0);
    assert.equal(new Set(after.streams.map((s) => s.pid)).size, count);
    for (const s of after.streams) {
      assert.equal(s.state, 'running');
      assert.equal(
        s.pid,
        before.streams.find((row) => row.number === s.number)?.pid,
      );
    }
    const rate = (bytes) => +((bytes * 8) / elapsed / 1000).toFixed(2);
    console.log({
      phase,
      count,
      signalMs,
      seconds,
      udpMbps: rate(udp),
      httpMbps: rate(http),
      coreDroppedBytes: after.http.dropped,
      monitored: after.reserve?.quality?.outputs,
    });
  }
  try {
    if (monitor)
      assert(seconds >= 35, 'Для --media нужен замер минимум 35 секунд');
    await mkdir(storage, { mode: 0o700 });
    const input = await listen(source);
    const probe = createServer();
    const port = await listen(probe);
    probe.close();
    await once(probe, 'close');
    generator = spawn(
      'ffmpeg',
      [
        '-nostdin',
        '-loglevel',
        'error',
        '-re',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=640x360:rate=25',
        '-c:v',
        'mpeg2video',
        '-threads',
        '2',
        '-b:v',
        '6M',
        '-g',
        '10',
        '-f',
        'mpegts',
        'pipe:1',
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    generator.on('error', fail);
    generator.on('exit', () => fail(Error('Генератор завершился')));
    generator.stdout.on('data', (data) => {
      for (const res of clients) {
        if (res.writableLength > 2 * 1024 * 1024) {
          fail(Error('Переполнение очереди источника'));
          res.destroy();
        } else res.write(data);
      }
    });
    daemon = start();
    await until(() =>
      status().then(
        () => true,
        () => false,
      ),
    );
    await core.call({
      op: 'http',
      action: 'ensure',
      settings: {
        ...defaults,
        host,
        port,
        enabled: true,
        access: { enabled: true, allowedNetworks: [host] },
      },
    });
    const begin = now();
    for (let id = 1; id <= count; id++) {
      if (failure) throw failure;
      const receiver = createSocket('udp4');
      const c = { id, receiver, udp: 0, http: 0 };
      channels.push(c);
      receiver.bind(0, host);
      await once(receiver, 'listening');
      receiver.on('error', fail);
      receiver.on('message', (data) => {
        if (data.length % 188 || data[0] !== 0x47)
          fail(Error(`UDP ${id}: неверный пакет TS`));
        c.udp += data.length;
      });
      const uri = `http://${host}:${input}/${id}.ts`;
      const output = `udp://${host}:${receiver.address().port}?pkt_size=1316`;
      const args = policy.arguments(
        {
          params: [
            '-loglevel',
            'error',
            '-analyzeduration',
            '300000',
            '-probesize',
            '200000',
            '-i',
            '{{input}}',
            '-map',
            '0:v',
            '-c',
            'copy',
            '-f',
            'mpegts',
            '{{output}}',
          ],
        },
        uri,
        output,
        true,
      );
      await core.call({
        op: 'ensure',
        id,
        plan: {
          id,
          name: `Load ${id}`,
          path: `/live/${id}`,
          command: 'ffmpeg',
          output,
          inputs: [{ uri, priority: 1, broken: false, args }],
        },
      });
    }
    if (monitor) {
      const policies = Object.fromEntries(
        channels.map((c) => [
          c.id,
          { refresh: 0, interval: 0, monitor: true, scheduled: [], inputs: [] },
        ]),
      );
      await core.call({ op: 'status', controller: true, policies });
    }
    await measure('initial', begin, port);
    disconnect();
    await stop(daemon);
    await until(() => clients.size === 0, true);
    for (const c of channels) c.udp = c.http = 0;
    const restart = now();
    daemon = start();
    // Only read status from here on. No NestJS poller or channel commands.
    await measure('recovery', restart, port);
  } finally {
    disconnect();
    for (const c of channels) c.receiver.close();
    source.close();
    source.closeAllConnections();
    await Promise.all([stop(daemon), stop(generator)]);
    await rm(dir, { recursive: true, force: true });
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
}
run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
