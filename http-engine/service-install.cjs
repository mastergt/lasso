const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const binDirs = [
  '/usr/local/sbin',
  '/usr/local/bin',
  '/usr/sbin',
  '/usr/bin',
  '/sbin',
  '/bin',
];
function binary(name) {
  for (const dir of binDirs) {
    const file = path.join(dir, name);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return file;
    } catch {}
  }
}

// Do not resolve privileged tools via npm's node_modules/.bin.
function command(name, args, allowed = [0]) {
  const file = binary(name);
  if (!file) throw Error(`Не найдена команда ${name}.`);
  const result = spawnSync(file, args, {
    encoding: 'utf8',
    env: { PATH: binDirs.join(':'), LANG: 'C', HOME: '/root' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) throw result.error;
  if (!allowed.includes(result.status))
    throw Error(
      `${name} ${args.join(' ')}: ${result.stderr.trim() || result.stdout.trim() || 'команда завершилась с ошибкой'}`,
    );
  return result;
}

function elevate(type, user, dir, force) {
  const sudo = binary('sudo');
  if (!sudo)
    throw Error('sudo не найден. Запустите npm run core:service от root.');
  const result = spawnSync(
    sudo,
    [
      '--',
      process.execPath,
      path.join(__dirname, 'service.cjs'),
      '--type',
      type,
      '--user',
      user,
      '--dir',
      dir,
      ...(force ? ['--force'] : []),
    ],
    { stdio: 'inherit' },
  );
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

function account(user, run = command, find = binary, log = console.log) {
  const lookup = () => run('getent', ['passwd', user], [0, 2]);
  let record = lookup();
  if (record.status === 2) {
    const shell = find('nologin') || '/bin/false';
    if (find('useradd')) {
      run('useradd', [
        '--system',
        '--no-create-home',
        '--home-dir',
        '/nonexistent',
        '--shell',
        shell,
        user,
      ]);
    } else if (find('adduser') && fs.existsSync('/etc/alpine-release')) {
      run('adduser', ['-S', '-D', '-H', '-s', shell, user]);
    } else
      throw Error(
        `Создайте системного пользователя ${user} вручную: useradd не найден.`,
      );
    log(
      `Создан системный пользователь ${user} без пароля и интерактивного входа.`,
    );
    record = lookup();
  }
  const [name, , uid] = record.stdout.split(':');
  if (name !== user || !/^\d+$/.test(uid) || Number(uid) === 0)
    throw Error(`Нужен существующий пользователь ${user} с ненулевым UID.`);
}

function writeService(file, text, mode) {
  const tmp = fs.mkdtempSync(path.join(path.dirname(file), '.lasso-'));
  try {
    const source = path.join(tmp, 'service');
    fs.writeFileSync(source, text, { flag: 'wx' });
    fs.chmodSync(source, mode);
    fs.renameSync(source, file);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function install({ type, user, dir, text, force, confirm }, sys = {}) {
  const {
    run = command,
    find = binary,
    base = '/etc',
    log = console.log,
  } = sys;
  const systemd = type === 'systemd';
  const file = path.join(
    base,
    systemd ? 'systemd/system/lasso-core.service' : 'init.d/lasso-core',
  );
  const mode = systemd ? 0o644 : 0o755;
  const tools = systemd
    ? ['systemctl']
    : ['rc-service', 'rc-update', 'supervise-daemon', 'openrc-run'];
  for (const name of [...tools, 'getent', 'ffmpeg']) {
    if (!find(name))
      throw Error(
        `Не найдена команда ${name}. Проверьте --type и установленные пакеты.`,
      );
  }
  if (!find('ffprobe'))
    log(
      'Предупреждение: ffprobe не найден. Автономные проверки FFprobe будут недоступны.',
    );
  if (!find('curl'))
    log(
      'Предупреждение: без curl недоступен автономный анализ HTTP(S) резервов.',
    );
  if (!fs.existsSync(path.join(dir, 'media-engine/target/release/lasso-media')))
    log(
      'Для автономного контроля качества соберите media-engine/target/release/lasso-media.',
    );
  const files = ['lasso-core', 'lasso-http'].map((n) =>
    path.join(dir, 'http-engine/target/release', n),
  );
  for (const f of files) {
    try {
      fs.accessSync(f, fs.constants.X_OK);
      if (!fs.statSync(f).isFile()) throw Error();
    } catch {
      throw Error(
        `Нет исполняемого ${f}. Сначала соберите проект от обычного пользователя:\ncargo build --locked --release --manifest-path http-engine/Cargo.toml`,
      );
    }
  }
  const existing = fs.lstatSync(file, { throwIfNoEntry: false });
  if (existing && !existing.isFile())
    throw Error(`Ожидался обычный файл: ${file}`);
  const differs = existing && fs.readFileSync(file, 'utf8') !== text;
  if (
    differs &&
    !force &&
    !(await confirm(`Заменить ${file} с сохранением резервной копии?`))
  ) {
    log('Установка отменена.');
    return false;
  }
  account(user, run, find, log);
  if (find('runuser') && find('test')) {
    for (const f of files) {
      try {
        run('runuser', ['-u', user, '--', find('test'), '-x', f]);
      } catch {
        throw Error(
          `Проверьте доступ ${user} к ${f} и родительским каталогам.`,
        );
      }
    }
  }
  if (differs) {
    const backup = path.join(base, `lasso-core.${type}.bak-${Date.now()}`);
    fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
    log(`Предыдущая версия: ${backup}`);
  }
  if (
    !existing ||
    differs ||
    existing.uid !== process.geteuid() ||
    (existing.mode & 0o7777) !== mode
  ) {
    writeService(file, text, mode);
    log(`Установлен ${file}`);
  } else {
    log(`Файл уже актуален: ${file}`);
  }
  if (systemd) {
    run('systemctl', ['daemon-reload']);
    run('systemctl', ['enable', 'lasso-core']);
    if (
      run('systemctl', ['is-active', '--quiet', 'lasso-core'], [0, 3])
        .status !== 0
    )
      run('systemctl', ['start', 'lasso-core']);
    run('systemctl', ['is-active', '--quiet', 'lasso-core']);
  } else {
    run('rc-update', ['add', 'lasso-core', 'default']);
    if (run('rc-service', ['lasso-core', 'status'], [0, 1, 3, 32]).status !== 0)
      run('rc-service', ['lasso-core', 'start']);
    run('rc-service', ['lasso-core', 'status']);
  }
  log('Автозапуск включён. Служба lasso-core активна.');
  if (differs)
    log(
      'Работающий процесс не перезапускался. Изменения команды запуска вступят в силу при следующем запуске службы.',
    );
  return true;
}
module.exports = { install, elevate, account };
