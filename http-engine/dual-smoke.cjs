// Loopback only. Run after building NestJS and lasso-http.
const assert = require('node:assert/strict');
const net = require('node:net');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { HttpStreamer } = require('../dist/streams/http-streamer');
const { defaults } = require('../dist/streams/http-settings');

async function listen(host, port = 0) {
  const server = net.createServer((socket) => socket.destroy());
  server.listen({ host, port, ipv6Only: host === '::1' });
  await once(server, 'listening');
  return server;
}
async function check(engine) {
  const reserve = await listen('127.0.0.1');
  const port = reserve.address().port;
  await new Promise((resolve) => reserve.close(resolve));
  let busy;
  try {
    busy = await listen('::1', port);
  } catch (error) {
    if (
      !['ENOTSUP', 'EAFNOSUPPORT', 'EADDRNOTAVAIL', 'EPROTONOSUPPORT'].includes(
        error.code,
      )
    )
      throw error;
    console.log(engine, 'IPv6 loopback unavailable:', error.code);
    if (process.argv.includes('--require-ipv6')) throw error;
  }
  let saved = {
    ...defaults,
    enabled: true,
    mode: 'dual',
    host6: '::1',
    port,
    maxClientsTotal: 1,
    access: { enabled: true, allowedNetworks: ['127.0.0.1', '::1'] },
  };
  const server = new HttpStreamer(
    {
      storage: {
        getData: async () => ({ httpServer: saved }),
        push: async (_, s) => {
          saved = s;
        },
      },
      mutations: { run: (f) => f() },
    },
    { get: (k) => (k === 'httpEngine' ? engine : '0') },
  );
  const get = (host, path = '/playlist.m3u') =>
    fetch(`http://${host}:${port}${path}`, {
      signal: AbortSignal.timeout(15000),
    });
  const packet = Buffer.alloc(188);
  packet.set([71, 64, 0, 16]);
  try {
    await server.onApplicationBootstrap();
    const channel = server.open(42, 'Test', '/live/42');
    assert.deepEqual((await server.status()).families, ['ipv4']);
    assert.match(await (await get('127.0.0.1')).text(), /127\.0\.0\.1:/);
    const reader = (await get('127.0.0.1', '/live/42')).body.getReader();
    const verify = async () => {
      channel.write(packet);
      assert.deepEqual(Buffer.from((await reader.read()).value), packet);
    };
    await verify();
    await assert.rejects(server.change('apply', { ...saved, mode: 'ipv6' }));
    assert.equal(saved.mode, 'dual');
    await verify();
    if (busy) {
      await new Promise((resolve) => busy.close(resolve));
      for (
        let i = 0;
        i < 60 && !(await server.status()).families.includes('ipv6');
        i++
      )
        await delay(100);
      assert((await server.status()).families.includes('ipv6'));
      assert(
        (await (await get('[::1]')).text()).includes(
          `http://[::1]:${port}/live/42`,
        ),
      );
      assert.equal((await get('[::1]', '/live/42')).status, 503);
      await verify();
      await server.change('save', {
        ...saved,
        access: { enabled: true, allowedNetworks: ['127.0.0.1'] },
      });
      assert.equal((await get('[::1]')).status, 403);
      await server.change('apply', {
        ...saved,
        mode: 'ipv6',
        access: { enabled: true, allowedNetworks: ['::1'] },
      });
      await assert.rejects(get('127.0.0.1'));
      const v6 = (await get('[::1]', '/live/42')).body.getReader();
      channel.write(packet);
      assert((await v6.read()).value.length >= 188);
      await v6.cancel();
    } else {
      await server.change('apply', { ...saved, mode: 'ipv4' });
      await server.change('apply', { ...saved, mode: 'dual' });
      await verify();
    }
    console.log(engine, 'dual stack, rollback and live MPEG-TS OK');
  } finally {
    busy?.close();
    server.onModuleDestroy();
  }
}
check('node')
  .then(() => check('rust'))
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
