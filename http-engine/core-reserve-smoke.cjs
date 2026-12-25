// Verify the offline scheduler against slow, local-only inputs. No application DB.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdtemp, rm } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { MediaCore } = require('../dist/streams/media-core');
const { MediaPolicy } = require('../dist/streams/media-policy');

async function until(test, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await test()) return;
    await delay(100);
  }
  assert.fail('Timed out waiting for reserve checks');
}

async function run() {
  const dir = await mkdtemp(join(tmpdir(), 'lasso-reserve-'));
  const path = join(dir, 'control.sock');
  const peers = new Set();
  const source = createServer((req, res) => {
    // Keep requests open until the supervisor cancels them.
    peers.add(req);
    res.on('close', () => peers.delete(req));
  });
  const daemon = spawn(join(__dirname, 'target/release/lasso-core'), [path], {
    stdio: 'inherit',
  });
  const core = new MediaCore({
    get: (key) => (key === 'coreSocket' ? path : 'rust'),
  });
  const status = () => core.call({ op: 'status' });
  try {
    source.listen(0, '127.0.0.1');
    await once(source, 'listening');
    await until(
      () =>
        status().then(
          () => true,
          () => false,
        ),
      5000,
    );
    const policies = {};
    for (let id = 1; id <= 7; id++) {
      // Two channels share a URI. The seventh has no enabled policy.
      const uri = `http://127.0.0.1:${source.address().port}/${Math.max(2, id)}.ts`;
      const args = new MediaPolicy().arguments(
        {
          params: [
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
      const plan = {
        id,
        name: `Reserve ${id}`,
        command: 'ffmpeg',
        output: '',
        path: `/live/${id}`,
        inputs: [{ uri, priority: 1, broken: true, args }],
      };
      const row = await core.call({ op: 'ensure', id, plan });
      assert.equal(row.state, 'waiting');
      policies[id] =
        id === 7
          ? null
          : { refresh: 1, interval: 0, inputs: [uri], scheduled: [] };
    }
    await core.call({ op: 'status', controller: true, policies });
    const t = performance.now();
    await until(() => peers.size >= 4, 40000);
    assert(performance.now() - t >= 29500);
    const urls = [...peers].map((req) => req.url);
    assert.equal(new Set(urls).size, 4);
    assert(!urls.includes('/7.ts'));
    assert.equal((await status()).reserve.active, 4);
    await core.call({ op: 'status', controller: true, policies });
    await until(
      async () => peers.size === 0 && (await status()).reserve.active === 0,
      3000,
    );
    const result = await status();
    assert.equal(result.reserve.checks, 0);
    assert.equal(result.reserve.returns, 0);
    assert(
      result.streams.every(
        (row) => row.state === 'waiting' && row.broken.length === 1,
      ),
    );
    console.log(
      'Offline grace, probe concurrency, URI deduplication and cancellation OK',
    );
  } finally {
    core.onModuleDestroy();
    source.close();
    source.closeAllConnections();
    if (daemon.kill()) await once(daemon, 'exit');
    await rm(dir, { recursive: true, force: true });
  }
}
run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
