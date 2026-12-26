// Linux, localhost only. Three interleaved copies produce continuity errors
// on the first FFmpeg output while video frames continue to advance.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdtemp, mkdir, rm, readFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { MediaCore, reservePolicy } = require('../dist/streams/media-core');
const { MediaPolicy } = require('../dist/streams/media-policy');

async function run() {
  const dir = await mkdtemp(join(tmpdir(), 'lasso-auto-'));
  const socket = join(dir, 'control.sock'),
    storage = join(dir, 'state');
  await mkdir(storage, { mode: 0o700 });
  const control = new MediaCore({
    get: (k) => (k === 'coreSocket' ? socket : 'rust'),
  });
  const call = (req) => control.call(req);
  const status = () => call({ op: 'status' });
  const peers = new Set();
  const server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'video/mp2t' });
    peers.add(res);
    res.on('close', () => peers.delete(res));
  });
  const start = () =>
    spawn(join(__dirname, 'target/release/lasso-core'), [socket, storage], {
      stdio: 'inherit',
    });
  let daemon = start();
  const generator = spawn(
    'ffmpeg',
    [
      '-nostdin',
      '-v',
      'error',
      '-re',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x240:rate=25',
      '-c:v',
      'mpeg2video',
      '-threads',
      '1',
      '-g',
      '10',
      '-muxrate',
      '2500k',
      '-pcr_period',
      '20',
      '-f',
      'mpegts',
      'pipe:1',
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  generator.stdout.on('data', (data) => {
    for (const p of peers)
      if (p.writableLength < 2 ** 20) p.write(data);
      else p.destroy();
  });
  async function until(fn, ms = 12000) {
    const end = Date.now() + ms;
    let s;
    do {
      s = await status().catch(() => null);
      if (s && (await fn(s))) return s;
      await delay(150);
    } while (Date.now() < end);
    assert.fail(`Timeout: ${JSON.stringify(s?.reserve)}`);
  }
  async function reboot() {
    daemon.kill('SIGKILL');
    await once(daemon, 'exit');
    daemon = start();
    await until((s) => s.recovery.restored === 1);
  }
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    const quality = process.argv.includes('--quality');
    const inputs = [1, 2].map((priority) => {
      const uri = `${base}/${priority}.ts`;
      const args = new MediaPolicy().arguments(
        {
          params: [
            '-v',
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
        '',
        true,
      );
      if (quality && priority === 1) {
        args.splice(
          args.lastIndexOf('-f') + 1,
          10,
          'tee',
          '-protocol_whitelist',
          'pipe',
          Array(3).fill('[f=mpegts]pipe:4').join('|'),
        );
      }
      return { priority, uri, broken: false, args };
    });
    await until(() => true);
    await call({
      op: 'ensure',
      id: 1,
      plan: {
        id: 1,
        command: 'ffmpeg',
        name: 'Local',
        output: '',
        path: '/live/1',
        inputs,
      },
    });
    const initial = await until((s) => s.streams[0]?.state === 'running');
    if (!quality) {
      const at = Date.now() + 4500;
      const task = {
        id: 1,
        uri: inputs[1].uri,
        at,
        active: true,
        available: true,
      };
      const tasks = [
        task,
        { ...task, id: 2, active: false },
        { ...task, id: 3, active: false, available: false },
        { ...task, id: 4, at: 1, active: false },
      ];
      await call({ op: 'calendar', tasks: [...tasks, { ...task, id: 5 }] });
      await call({ op: 'calendar', tasks });
      await reboot();
      const done = await until(
        (s) =>
          s.calendar.length === 4 &&
          s.streams[0].state === 'running' &&
          s.streams[0].currentUri === task.uri,
      );
      assert.equal(done.streams[0].inputNumber, 1);
      assert.deepEqual(
        Object.fromEntries(done.calendar.map((t) => [t.id, t.status])),
        { 1: 'started', 2: 'priority', 3: 'unavailable', 4: 'expired' },
      );
      const pid = done.streams[0].pid;
      await call({ op: 'calendar', tasks });
      await delay(1000);
      assert.equal((await status()).streams[0].pid, pid);
      await reboot();
      const restored = await until((s) => s.streams[0].state === 'running');
      assert.deepEqual(restored.calendar, done.calendar);
      assert.equal(restored.streams[0].currentUri, task.uri);
      await call({ op: 'calendar', tasks: [] });
      assert.deepEqual((await status()).calendar, []);
      console.log('Offline schedule, cancellation, receipts and recovery OK');
      return;
    }
    const policy = reservePolicy(
      {
        number: 1,
        httpEnabled: true,
        inputs: inputs.map((i) => ({ ...i, isActive: true })),
        automation: { failover: true, paused: false },
      },
      {
        reserveQuality: {
          enabled: true,
          channels: [1],
          interval: 1,
          seconds: 5,
          minKbps: 100,
          maxCc: 0,
          maxPes: 0,
        },
      },
      true,
    );
    await call({ op: 'status', controller: true, policies: { 1: policy } });
    const pid = initial.streams[0].pid;
    await until((s) => s.reserve.checks >= 1 && s.reserve.quality.outputs === 1, 48000);
    const children = await readFile(
      `/proc/${daemon.pid}/task/${daemon.pid}/children`,
      'utf8',
    );
    for (const id of children.trim().split(/\s+/)) {
      const name = await readFile(`/proc/${id}/comm`, 'utf8').catch(() => '');
      if (name.trim() === 'lasso-media') process.kill(Number(id), 'SIGSTOP');
    }
    await until((s) => s.reserve.quality.errors > 0);
    const observed = await until(
      (s) => s.reserve.quality.degraded === 1,
      27000,
    );
    assert.equal(observed.streams[0].pid, pid);
    const done = await until(
      (s) =>
        s.streams[0].currentUri === inputs[1].uri &&
        s.streams[0].state === 'running',
      145000,
    );
    assert.equal(done.reserve.quality.switches, 1);
    const returned = await call({ op: 'status', controller: true });
    assert.equal(returned.streams[0].pid, done.streams[0].pid);
    assert.equal(returned.reserve.quality.outputs, 0);
    console.log(
      'Offline quality failover and analyser isolation OK',
      done.reserve.quality,
    );
  } finally {
    daemon.kill();
    generator.kill();
    server.close();
    server.closeAllConnections();
    await rm(dir, { recursive: true, force: true });
  }
}
run().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
