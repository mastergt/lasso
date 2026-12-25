const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { execFileSync } = require('node:child_process');
const { detect, render, save } = require('./service.cjs');
const { install, account } = require('./service-install.cjs');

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
      `ExecStart=/opt/demo/http-engine/target/release/lasso-core ${socket} /var/lib/lasso-core\n`,
    ),
  );
  assert.match(text, /RuntimeDirectoryMode=0700/);
  assert.match(text, /StateDirectory=lasso-core\nStateDirectoryMode=0700/);
  assert.equal(socket, '/run/lasso-core/control.sock');
});
test('OpenRC uses supervise-daemon and a private runtime directory', () => {
  const { text } = render('openrc', 'stream', '/opt/demo');
  assert.match(text, /^supervisor=supervise-daemon$/m);
  assert.match(text, /command_user="stream"/);
  assert.match(text, /checkpath -d -m 0700/);
  assert.match(
    text,
    /command_args="\/run\/lasso-core\/control.sock \/var\/lib\/lasso-core"/,
  );
  execFileSync('sh', ['-n'], { input: text });
});
test('Bash starts in the project directory with a private socket', () => {
  const { text, socket } = render('bash', 'stream', '/opt/demo');
  assert.equal(socket, '/opt/demo/.lasso-run/control.sock');
  assert.ok(
    text.includes(
      `exec '/opt/demo/http-engine/target/release/lasso-core' '${socket}' '/opt/demo/.lasso-run/state'`,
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

// All privileged operations are simulated. The actual service files are
// written under a fresh private directory and never touch the host's /etc.
function fixture(t, type) {
  const base = fs.mkdtempSync(path.join(tmpdir(), 'lasso-install-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dir = path.join(base, 'app');
  const release = path.join(dir, 'http-engine/target/release');
  fs.mkdirSync(release, { recursive: true });
  for (const name of ['lasso-core', 'lasso-http'])
    fs.writeFileSync(path.join(release, name), '', { mode: 0o755 });
  const file = path.join(
    base,
    type === 'systemd'
      ? 'systemd/system/lasso-core.service'
      : 'init.d/lasso-core',
  );
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const calls = [];
  let created = false,
    active = false;
  const sys = {
    log: () => {},
    base,
    find: (name) => '/usr/bin/' + name,
    run: (name, args) => {
      calls.push([name, ...args].join(' '));
      if (name === 'getent')
        return created
          ? {
              status: 0,
              stdout: 'lasso:x:987:987::/nonexistent:/sbin/nologin\n',
            }
          : { status: 2 };
      if (name === 'useradd') created = true;
      if (args.includes('start')) active = true;
      if (args.includes('status') || args.includes('is-active'))
        return { status: active ? 0 : 3 };
      return { status: 0 };
    },
  };
  const options = {
    type,
    user: 'lasso',
    dir,
    text: render(type, 'lasso', dir).text,
    confirm: async () => false,
  };
  return { options, sys, file, calls };
}

for (const type of ['systemd', 'openrc']) {
  test(`${type}: creates a missing account, installs, enables and starts only once`, async (t) => {
    const { options, sys, file, calls } = fixture(t, type);
    await install(options, sys);
    assert.equal(fs.readFileSync(file, 'utf8'), options.text);
    assert.equal(
      fs.statSync(file).mode & 0o777,
      type === 'systemd' ? 0o644 : 0o755,
    );
    assert.ok(
      calls.includes(
        type === 'systemd'
          ? 'systemctl enable lasso-core'
          : 'rc-update add lasso-core default',
      ),
    );
    await install(options, sys);
    assert.equal(
      calls.filter((s) => s.startsWith('useradd --system')).length,
      1,
    );
    assert.equal(calls.filter((s) => s.split(' ').includes('start')).length, 1);
    assert.ok(!calls.some((s) => /\b(restart|stop)\b/.test(s)));
  });
}
test('missing ffprobe warns without preventing broadcasting', async (t) => {
  const { options, sys, file } = fixture(t, 'systemd');
  const messages = [];
  const find = sys.find;
  sys.find = (name) => (name === 'ffprobe' ? undefined : find(name));
  sys.log = (line) => messages.push(line);
  assert(await install(options, sys));
  assert(messages.some((line) => line.includes('ffprobe')));
  assert(fs.existsSync(file));
});
test('replacement requires consent and preserves the previous service', async (t) => {
  const { options, sys, file, calls } = fixture(t, 'systemd');
  fs.writeFileSync(file, 'previous');
  assert.equal(await install(options, sys), false);
  assert.equal(calls.length, 0);
  await install({ ...options, force: true }, sys);
  const backup = fs.readdirSync(sys.base).find((s) => s.includes('.bak-'));
  assert.equal(
    fs.readFileSync(path.join(sys.base, backup), 'utf8'),
    'previous',
  );
});
test('rejects aliases of UID zero and does not create an account on lookup errors', () => {
  assert.throws(
    () =>
      account('admin', () => ({
        status: 0,
        stdout: 'admin:x:0:0::/:/bin/bash',
      })),
    /UID/,
  );
  assert.throws(
    () =>
      account('stream', () => {
        throw Error('NSS error');
      }),
    /NSS error/,
  );
});
test('missing binary fails before creating a user or writing a service', async (t) => {
  const { options, sys, file, calls } = fixture(t, 'openrc');
  fs.unlinkSync(
    path.join(options.dir, 'http-engine/target/release/lasso-http'),
  );
  await assert.rejects(install(options, sys), /cargo build/);
  assert.equal(calls.length, 0);
  assert.equal(fs.existsSync(file), false);
});
