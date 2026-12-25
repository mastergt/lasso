const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { execFileSync } = require('node:child_process');
const { detect, render, save } = require('./service.cjs');

test('running init takes precedence over runtime markers', () => {
  assert.equal(
    detect('systemd', () => true),
    'systemd',
  );
  assert.equal(
    detect('openrc-init', () => true),
    'openrc',
  );
  assert.equal(
    detect('init', (s) => s.includes('openrc')),
    'openrc',
  );
  assert.equal(
    detect('init', (s) => s.includes('systemd')),
    'systemd',
  );
  assert.equal(
    detect('init', () => true),
    undefined,
  );
  assert.equal(
    detect('init', () => false),
    undefined,
  );
});
test('systemd replaces the target user and both paths in the example', () => {
  const { text, socket } = render('systemd', 'stream', '/opt/demo/');
  assert.match(text, /^User=stream$/m);
  assert.match(text, /^WorkingDirectory=\/opt\/demo$/m);
  assert.ok(
    text.includes(
      `ExecStart=/opt/demo/http-engine/target/release/lasso-core ${socket}\n`,
    ),
  );
  assert.match(text, /RuntimeDirectoryMode=0700/);
  assert.equal(socket, '/run/lasso-core/control.sock');
});
test('OpenRC uses supervise-daemon and a private runtime directory', () => {
  const { text } = render('openrc', 'stream', '/opt/demo');
  assert.match(text, /^supervisor=supervise-daemon$/m);
  assert.match(text, /command_user="stream"/);
  assert.match(text, /checkpath -d -m 0700/);
  execFileSync('sh', ['-n'], { input: text });
});
test('Bash starts in the project directory with a private socket', () => {
  const { text, socket } = render('bash', 'stream', '/opt/demo');
  assert.equal(socket, '/opt/demo/.lasso-run/control.sock');
  assert.ok(
    text.includes(
      `exec '/opt/demo/http-engine/target/release/lasso-core' '${socket}'`,
    ),
  );
  execFileSync('bash', ['-n'], { input: text });
});
test('rejects invalid init, root and unsafe substitutions', () => {
  for (const type of ['openrc', 'systemd', 'bash']) {
    for (const dir of [
      'relative',
      '/a;false',
      '/a%u',
      '/opt/a\nUser=root',
      '/opt/$HOME',
      '/x y',
    ])
      assert.throws(() => render(type, 'lasso', dir));
    for (const user of ['root', 'bad;id', 'bad\nUser=root', ''])
      assert.throws(() => render(type, user, '/opt/demo'));
  }
  assert.throws(() => render('unknown', 'lasso', '/opt/demo'));
});
test('refuses overwrite by default and replaces a symlink without following it', (t) => {
  const base = fs.mkdtempSync(path.join(tmpdir(), 'lasso-gen-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const name = save('bash', 'original', false, base);
  assert.throws(() => save('bash', 'new', false, base), /--force/);
  const other = path.join(base, 'other');
  fs.renameSync(name, other);
  fs.symlinkSync(other, name);
  save('bash', 'new', true, base);
  assert.equal(fs.readFileSync(other, 'utf8'), 'original');
  assert.equal(fs.readFileSync(name, 'utf8'), 'new');
  assert.ok(fs.statSync(name).mode & 0o100);
});
