// Linux, run after both builds. Temporary Unix socket, localhost only, no db.json.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once, EventEmitter } = require('node:events');
const {
  mkdtemp,
  rm,
  mkdir,
  stat,
  writeFile,
  readdir,
} = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { createServer } = require('node:net');
const { createSocket } = require('node:dgram');
const { setTimeout: delay } = require('node:timers/promises');
const { MediaCore, CoreEngine } = require('../dist/streams/media-core');
const { MediaPolicy } = require('../dist/streams/media-policy');
const { defaults } = require('../dist/streams/http-settings');

async function until(test, ms = 12000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await test()) return;
    await delay(100);
  }
  assert.fail('Timed out waiting for lasso-core');
}
async function port(udp = false) {
  const socket = udp ? createSocket('udp4') : createServer();
  socket[udp ? 'bind' : 'listen'](0, '127.0.0.1');
  await once(socket, 'listening');
  const n = socket.address().port;
  socket.close();
  await once(socket, 'close');
  return n;
}
async function run() {
  const dir = await mkdtemp(tmpdir() + '/lasso-core-');
  const path = dir + '/control.sock';
  const config = { get: (k) => (k === 'coreSocket' ? path : 'rust') };
  const storage = dir + '/state';
  await mkdir(storage, { mode: 0o700 });
  const start = () =>
    spawn('http-engine/target/release/lasso-core', [path, storage], {
      stdio: 'inherit',
    });
  const udp = createSocket('udp4');
  let packets = 0;
  udp.on('message', () => packets++);
  udp.bind(0, '127.0.0.1');
  await once(udp, 'listening');
  let daemon = start();
  const senders = [];
  let core = new MediaCore(config);
  const status = () => core.call({ op: 'status' });
  const row = async () => (await status()).streams[0];
  const reboot = async (damage = false) => {
    core.onModuleDestroy();
    daemon.kill('SIGKILL');
    await once(daemon, 'exit');
    if (damage) await writeFile(storage + '/recovery.json', '{');
    daemon = start();
    core = new MediaCore(config);
    // No bootstrap or commands to start channels: only observe the new core.
    await until(() =>
      status().then(
        () => true,
        () => false,
      ),
    );
  };
  try {
    await until(() =>
      status().then(
        () => true,
        () => false,
      ),
    );
    const settings = {
      ...defaults,
      mode: 'dual',
      host6: '::1',
      enabled: true,
      port: await port(),
      access: { enabled: true, allowedNetworks: ['127.0.0.1'] },
    };
    const ready = await core.call({ op: 'http', action: 'ensure', settings });
    assert(ready.families.includes('ipv4'));
    const inputs = [];
    for (const priority of [1, 2]) {
      const uri = `udp://127.0.0.1:${await port(true)}`;
      const sender = spawn(
        'ffmpeg',
        [
          '-nostdin',
          '-loglevel',
          'error',
          '-re',
          '-f',
          'lavfi',
          '-i',
          'testsrc2=size=160x120:rate=25',
          '-c:v',
          'mpeg2video',
          '-g',
          '10',
          '-f',
          'mpegts',
          uri + '?pkt_size=1316',
        ],
        { stdio: 'ignore' },
      );
      senders.push(sender);
      inputs.push({ priority, uri, isActive: true, isBroken: false });
    }
    const stream = {
      number: 1,
      name: 'Test',
      inputs,
      output: `udp://${process.argv.includes('--dns') ? 'localhost' : '127.0.0.1'}:${udp.address().port}`,
      httpEnabled: true,
    };
    const profile = {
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
    };
    const attach = async () => {
      await core.onApplicationBootstrap();
      const engine = new CoreEngine(
        core,
        structuredClone(stream),
        profile,
        new MediaPolicy(),
        new EventEmitter(),
      );
      await engine.start();
      await until(() => engine.stats.isRunning);
      return engine;
    };
    let engine = await attach();
    const first = engine.stats.pid;
    const url = `http://127.0.0.1:${settings.port}/live/1`;
    const response = await fetch(url);
    assert.equal(response.status, 200);
    let bytes = 0;
    const consume = (async () => {
      for await (const chunk of response.body) bytes += chunk.length;
    })().catch(() => {});
    await until(() => bytes > 10000);
    await core.call({
      op: 'http',
      action: 'apply',
      settings: { ...settings, mode: 'ipv4' },
    });
    const dual = await core.call({ op: 'http', action: 'apply', settings });
    assert(dual.families.includes('ipv4'));
    assert.equal((await row()).pid, first);
    core.onModuleDestroy();
    const n = bytes;
    await until(() => bytes > n + 150000);
    core = new MediaCore(config);
    engine = await attach();
    assert.equal(engine.stats.pid, first);
    await assert.rejects(
      core.call({ op: 'trial', id: 1, pid: first + 1, uri: inputs[1].uri }),
    );
    await assert.rejects(core.call({ op: 'restart', id: 1, plan: {} }));
    assert.equal((await row()).pid, first);
    assert(await engine.tryInput(inputs[1].uri));
    await until(() => engine.stats.isRunning && engine.inputNumber === 2);
    const second = engine.stats.pid;
    if (process.argv.includes('--reserve')) {
      engine.params.automation = {
        offlineReturn: true,
        preferredUri: inputs[0].uri,
        paused: false,
        failover: false,
      };
      core.settings = async () => ({
        refreshStreams: { enabled: true, interval: 1 },
        reserveQuality: {
          enabled: true,
          channels: [1],
          interval: 1,
          seconds: 5,
          minKbps: 0,
          maxCc: 0,
          maxPes: 0,
        },
      });
      await delay(4000);
      await reboot();
      await consume;
      assert.equal((await row()).inputNumber, 2);
      const t = Date.now();
      await until(async () => {
        const r = await row();
        if (Date.now() - t < 119000) assert.equal(r.inputNumber, 2);
        return r.inputNumber === 1 && r.state === 'running';
      }, 210000);
      const elapsed = Date.now() - t;
      const { reserve } = await status();
      assert(reserve.checks >= 2);
      assert.equal(reserve.returns, 1);
      const pid = (await row()).pid;
      const received = packets;
      await until(() => packets > received + 5);
      engine = await attach();
      assert.equal(engine.stats.pid, pid);
      console.log('Autonomous return and reattach OK', elapsed, 'ms');
      return;
    }
    const more = bytes;
    await until(() => bytes > more + 10000);
    core.onModuleDestroy();
    process.kill(second, 'SIGKILL');
    const before = bytes;
    await until(() => bytes > before + 150000);
    core = new MediaCore(config);
    engine = await attach();
    assert.notEqual(engine.stats.pid, second);
    assert.equal(engine.inputNumber, 1);
    if (process.argv.includes('--watchdog')) {
      const stalled = engine.stats.pid;
      process.kill(stalled, 'SIGSTOP');
      await until(
        () =>
          engine.stats.isRunning &&
          engine.inputNumber === 2 &&
          engine.stats.pid !== stalled,
        46000,
      );
    }
    await engine.restart();
    await until(() => engine.stats.isRunning);
    const selected = (await row()).inputNumber;
    assert.equal((await stat(storage + '/recovery.json')).mode & 0o777, 0o600);
    await reboot();
    await consume;
    assert.equal((await status()).recovery.restored, 1);
    const baseline = packets;
    await until(
      async () => packets > baseline + 10 && (await row()).state === 'running',
    );
    assert.equal((await row()).inputNumber, selected);
    const resumed = await fetch(url, { signal: AbortSignal.timeout(10000) });
    assert.equal(resumed.status, 200);
    const reader = resumed.body.getReader();
    assert((await reader.read()).value.length > 0);
    await mkdir(storage + '/.recovery.tmp');
    await assert.rejects(core.call({ op: 'stop', id: 1 }));
    assert((await status()).recovery.failed);
    assert((await reader.read()).value.length > 0);
    await reader.cancel();
    await rm(storage + '/.recovery.tmp', { recursive: true });
    await until(async () => !(await status()).recovery.failed);
    engine = await attach();
    assert(await engine.dispose());
    assert.equal((await status()).streams.length, 0);
    assert.equal((await fetch(url)).status, 404);
    await core.call({ op: 'http', action: 'stop' });
    await reboot();
    assert.equal((await status()).streams.length, 0);
    assert.equal((await status()).http.started, 0);
    await reboot(true);
    assert.equal((await status()).recovery.skipped, 1);
    assert(
      (await readdir(storage)).some((name) =>
        name.startsWith('recovery.invalid-'),
      ),
    );
    await core.call({ op: 'http', action: 'ensure', settings });
    assert((await status()).recovery.saved);
    console.log('lasso-core smoke OK');
  } finally {
    udp.close();
    core.onModuleDestroy();
    for (const sender of senders) sender.kill();
    daemon.kill();
    await rm(dir, { recursive: true, force: true });
  }
}
run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
