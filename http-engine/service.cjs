const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { createInterface } = require('node:readline/promises');
const { install, elevate } = require('./service-install.cjs');

const root = path.resolve(__dirname, '..');
const formats = new Map([
  ['systemd', 'lasso-core.service'],
  ['openrc', 'lasso-core'],
  ['bash', 'start-lasso-core.sh'],
]);
const help = `npm run core:service -- [--type systemd|openrc|bash] [--user USER] [--dir /путь/к/lasso] [--generate-only] [--force]
Без --type: автоопределение на текущей машине, при необходимости — выбор.
systemd/OpenRC: установка, автозапуск и старт службы от root или через sudo.
--user: пользователь NestJS (рекомендуется lasso). Если его нет, установщик создаст системную учётную запись.
--dir: абсолютный каталог проекта на целевой машине.
--generate-only: только создать файл в generated-services/ без установки и создания пользователя.
--force: разрешить замену отличающегося файла без вопроса.
--type bash: только создать скрипт для ручного запуска.`;

async function ask(prompt) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(prompt)).trim();
  } finally {
    rl.close();
  }
}
async function confirm(prompt) {
  if (!process.stdin.isTTY)
    throw Error(`${prompt} Для подтверждения без терминала укажите --force.`);
  return /^(да|д|yes|y)$/i.test(await ask(`${prompt} [д/Н] `));
}

function detect(pid1, exists = fs.existsSync) {
  if (pid1 === 'systemd') return 'systemd';
  if (pid1 === 'openrc-init') return 'openrc';
  const systemd = exists('/run/systemd/system');
  const openrc = exists('/run/openrc/softlevel');
  if (systemd !== openrc) return systemd ? 'systemd' : 'openrc';
}

async function choose() {
  let pid1 = '';
  try {
    pid1 = fs.readFileSync('/proc/1/comm', 'utf8').trim();
  } catch {
    // Some containers expose only the runtime directory.
  }
  const detected = detect(pid1);
  if (detected) {
    console.log(
      `Обнаружен ${detected}. Для обычного скрипта: npm run core:service -- --type bash`,
    );
    return detected;
  }
  if (!process.stdin.isTTY)
    throw Error(
      'Система инициализации не определена. Укажите --type systemd, openrc или bash.',
    );
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    while (true) {
      const answer = (
        await rl.question('Что создать? 1) systemd  2) OpenRC  3) Bash: ')
      )
        .trim()
        .toLowerCase();
      if (formats.has(answer)) return answer;
      if (/^[123]$/.test(answer))
        return [...formats.keys()][Number(answer) - 1];
    }
  } finally {
    rl.close();
  }
}

function render(type, user, dir) {
  if (!formats.has(type))
    throw Error('Допустимые --type: systemd, openrc, bash.');
  if (!/^[a-zA-Z_][a-zA-Z0-9_.-]*$/.test(user) || user === 'root')
    throw Error(
      'Укажите непривилегированного пользователя NestJS через --user.',
    );
  // OpenRC may evaluate the command a second time. Reject shell syntax and
  // systemd specifiers before inserting any values into a privileged file.
  if (!/^\/[\p{L}\p{N}_./+-]+$/u.test(dir) || path.resolve(dir) === '/')
    throw Error(
      'Нужен абсолютный путь к проекту без пробелов и специальных символов.',
    );
  dir = path.resolve(dir);
  const exe = `${dir}/http-engine/target/release/lasso-core`;
  const runtime = type === 'bash' ? `${dir}/.lasso-run` : '/run/lasso-core';
  const socket = `${runtime}/control.sock`;
  const storage = type === 'bash' ? `${runtime}/state` : '/var/lib/lasso-core';
  if (Buffer.byteLength(socket) > 107)
    throw Error(
      'Слишком длинный путь Unix-сокета. Используйте более короткий --dir.',
    );
  let text, instructions;
  if (type === 'systemd') {
    text = fs
      .readFileSync(path.join(__dirname, 'lasso-core.service.example'), 'utf8')
      .replace(/^User=.*$/m, `User=${user}`)
      .replace(/^WorkingDirectory=.*$/m, `WorkingDirectory=${dir}`)
      .replace(/^ExecStart=.*$/m, `ExecStart=${exe} ${socket} ${storage}`);
    instructions = `sudo install -m 0644 generated-services/lasso-core.service /etc/systemd/system/lasso-core.service
sudo systemctl daemon-reload
sudo systemctl enable --now lasso-core
sudo systemctl status lasso-core`;
  } else if (type === 'openrc') {
    text = `#!/sbin/openrc-run
description="Lasso FFmpeg and HTTP supervisor"
supervisor=supervise-daemon
directory="${dir}"
command="${exe}"
command_args="${socket} ${storage}"
command_user="${user}"
umask=0077
rc_ulimit="-n 16384"
respawn_delay=3
respawn_max=5
respawn_period=60

depend() {
    need net
}

start_pre() {
    checkpath -d -m 0700 -o "$command_user" "${runtime}" "${storage}"
}
`;
    instructions = `sudo install -m 0755 generated-services/lasso-core /etc/init.d/lasso-core
sudo rc-update add lasso-core default
sudo rc-service lasso-core start
sudo rc-service lasso-core status`;
  } else {
    text = `#!/usr/bin/env bash
set -euo pipefail
umask 077
if [[ $EUID == 0 || $(id -un) != '${user}' ]]; then
    echo 'Запустите от пользователя ${user}.' >&2
    exit 1
fi
cd '${dir}'
mkdir -p -m 0700 -- '${storage}'
exec '${exe}' '${socket}' '${storage}'
`;
    instructions = `От пользователя ${user} в отдельном терминале:
bash generated-services/start-lasso-core.sh
Процесс работает на переднем плане. Ctrl+C остановит вещание.`;
  }
  return { text, socket, instructions };
}

function save(type, text, force, base = root) {
  const folder = path.join(base, 'generated-services');
  if (!fs.existsSync(folder)) fs.mkdirSync(folder, { mode: 0o700 });
  if (!fs.lstatSync(folder).isDirectory())
    throw Error('generated-services должен быть обычным каталогом.');
  const file = path.join(folder, formats.get(type));
  const mode = type === 'systemd' ? 0o644 : 0o755;
  const tmp = force ? fs.mkdtempSync(path.join(folder, '.tmp-')) : undefined;
  const source = force ? path.join(tmp, 'output') : file;
  try {
    fs.writeFileSync(source, text, { mode, flag: 'wx' });
    if (force) fs.renameSync(source, file);
  } catch (e) {
    if (e.code === 'EEXIST')
      throw Error(`${file} уже существует. Для замены добавьте --force.`);
    throw e;
  } finally {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  }
  return file;
}

async function main() {
  const { values } = parseArgs({
    options: {
      type: { type: 'string' },
      user: { type: 'string' },
      dir: { type: 'string' },
      'generate-only': { type: 'boolean' },
      force: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return console.log(help);
  const type = values.type ?? (await choose());
  if (!formats.has(type))
    throw Error('Допустимые --type: systemd, openrc, bash.');
  const generate = values['generate-only'] || type === 'bash';
  const privileged = process.geteuid() === 0;
  if (!generate && !privileged) {
    if (
      !process.stdin.isTTY ||
      !(await confirm('Для установки нужны права root. Продолжить через sudo?'))
    ) {
      throw Error(
        'Запустите npm run core:service от root или через sudo. Для генерации без установки добавьте -- --generate-only.',
      );
    }
  }
  let user = values.user;
  if (user === undefined) {
    if (generate && !privileged) user = os.userInfo().username;
    else if (process.stdin.isTTY) {
      console.log(
        'Ядро и NestJS должны работать от одного пользователя. Рекомендуется lasso.',
      );
      if (!generate)
        console.log('Отсутствующий пользователь будет создан как системный.');
      user = (await ask('Пользователь службы [lasso]: ')) || 'lasso';
    } else throw Error('Без терминала укажите --user, например --user lasso.');
  }
  const dir = values.dir ?? root;
  const { text, socket, instructions } = render(type, user, dir);
  if (!generate) {
    if (!privileged) return elevate(type, user, dir, values.force);
    console.log(`Установка: ${type} · пользователь ${user} · ${dir}`);
    if (
      await install({ type, user, dir, text, force: values.force, confirm })
    ) {
      console.log(
        `\nВ .env для NestJS:\nhttpEngine=rust\ncoreSocket=${socket}\n\nЗапускайте NestJS от ${user}. Первый переход выполняйте в окно обслуживания.`,
      );
    }
    return;
  }
  const file = save(type, text, values.force);
  console.log(`Создан ${file}\nПользователь: ${user}\nКаталог: ${dir}

На целевой машине из корня проекта:
cargo build --locked --release --manifest-path http-engine/Cargo.toml
${instructions}

В .env для NestJS:
httpEngine=rust
coreSocket=${socket}

Первый переход выполняйте в окно обслуживания. Не запускайте две копии ядра.`);
}

if (require.main === module)
  main().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
module.exports = { detect, render, save };
