// Run from the project root after both builds. No application DB or FFmpeg.
const assert = require('node:assert/strict');
const net = require('node:net');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { HttpStreamer } = require('../dist/streams/http-streamer');
const { defaults } = require('../dist/streams/http-settings');

async function until(test) {
  for (let i = 0; i < 80; i++) {
    if (await test()) return;
    await delay(100);
  }
  assert.fail('Timed out waiting for HTTP state');
}
async function run() {
  const reserve = net.createServer();
  const listen = async () => {
    reserve.listen(0, '127.0.0.1');
    await once(reserve, 'listening');
    return reserve.address().port;
  };
  const port = await listen();
  reserve.close();
  await once(reserve, 'close');
  const base = `http://127.0.0.1:${port}`;
  let saved = { ...defaults, enabled: true, port, maxClientsPerStream: 1 };
  const server = new HttpStreamer(
    {
      storage: {
        getData: async () => ({ httpServer: saved }),
        push: async (_, s) => {
          saved = s;
        },
      },
      mutations: { run: (fn) => fn() },
    },
    { get: (key) => (key === 'httpEngine' ? 'rust' : '0') },
  );
  const channel = server.open(42, 'Новости', '/live/local');
  const playlist = () => fetch(base + '/playlist.m3u');
  const tune = () =>
    fetch(base + '/live/local?test=1', { signal: AbortSignal.timeout(12000) });
  try {
    await server.onApplicationBootstrap();
    assert.equal((await playlist()).status, 403);
    assert.equal((await tune()).status, 403);
    await server.change('apply', {
      ...saved,
      access: { enabled: true, allowedNetworks: ['127.0.0.0/8'] },
    });
    assert.equal(
      await (await playlist()).text(),
      `#EXTM3U\n#EXTINF:-1,Новости\n${base}/live/local\n`,
    );
    assert.equal((await fetch(base + '/live/42')).status, 404);
    assert.equal(
      (await fetch(base + '/live/local', { method: 'POST' })).status,
      405,
    );
    const live = await tune();
    assert.equal(live.headers.get('content-type'), 'video/mp2t');
    assert.equal((await tune()).status, 503);
    const reader = live.body.getReader();
    const packet = Buffer.alloc(188);
    packet.set([71, 64, 0, 16]);
    channel.write(packet.subarray(0, 85));
    channel.write(packet.subarray(85));
    assert.deepEqual(Buffer.from((await reader.read()).value), packet);
    await until(() => server.live(42).clients === 1);
    assert.equal(server.live(42).receiving, true);
    await server.change('save', {
      ...saved,
      publicUrl: 'http.stream.example.ru/tv/media/',
    });
    assert.equal((await playlist()).status, 404);
    assert.equal((await tune()).status, 404);
    assert.equal(
      (await fetch(base + '/tv/media/live/local?test=1')).status,
      503,
    );
    assert.equal(
      await (await fetch(base + '/tv/media/playlist.m3u')).text(),
      `#EXTM3U\n#EXTINF:-1,Новости\nhttp://http.stream.example.ru/tv/media/live/local\n`,
    );
    channel.write(packet);
    assert.deepEqual(Buffer.from((await reader.read()).value), packet);
    await server.change('save', { ...saved, publicUrl: '' });
    await assert.rejects(
      server.change('apply', { ...saved, port: await listen() }),
      /открыть/,
    );
    assert.equal(saved.port, port);
    channel.write(packet.subarray(0, 19));
    channel.reset();
    packet[2] = 9;
    channel.write(packet);
    assert.deepEqual(Buffer.from((await reader.read()).value), packet);
    await server.change('save', { ...saved, access: defaults.access });
    assert.equal((await reader.read()).done, true);
    assert.equal((await playlist()).status, 403);
    await server.change('apply', {
      ...saved,
      access: { enabled: true, allowedNetworks: ['127.0.0.1'] },
    });
    server.rust.child.kill('SIGKILL');
    await until(() => !server.live(42).started);
    await until(() => server.live(42).started);
    assert.equal((await playlist()).status, 200);
    const resumed = await tune();
    channel.write(packet);
    assert.deepEqual(
      Buffer.from((await resumed.body.getReader().read()).value),
      packet,
    );
    server.remove(42);
    assert.equal((await tune()).status, 404);
    await server.change('restart');
    assert.equal((await playlist()).status, 200);
    // A wedged reader must not make the FFmpeg pipe wait or grow without bound.
    const stalled = server.open(7, 'Stall');
    server.rust.child.kill('SIGSTOP');
    const chunk = Buffer.alloc(188 * 300);
    for (let i = 0; i < 160; i++) stalled.write(chunk);
    assert.ok((await server.status()).droppedBytes > 0);
    await until(() => !server.live(7).started);
    await until(() => server.live(7).started);
    server.remove(7);
    await server.change('apply', { ...saved, clientTimeoutSec: 1 });
    server.open(42, 'Second', '/live/local');
    const idle = await tune();
    assert.equal((await idle.body.getReader().read()).done, true);
    await server.change('stop');
    assert.equal((await server.status()).started, 0);
    console.log('lasso-http smoke OK');
  } finally {
    server.onModuleDestroy();
    reserve.close();
  }
}
run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
