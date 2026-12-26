(() => {
  'use strict';
  const el = (id) => document.getElementById(id);
  const numbers = [
    'port',
    'bufferMs',
    'clientTimeoutSec',
    'maxClientsPerStream',
    'maxClientsTotal',
  ];
  let current, pendingRequest;
  function read() {
    return {
      host: el('host').value.trim(),
      host6: el('host6').value.trim(),
      mode: el('mode').value,
      publicUrl: el('publicUrl').value.trim(),
      enabled: el('enabled').checked,
      ...Object.fromEntries(numbers.map((k) => [k, el(k).valueAsNumber])),
      access: {
        enabled: el('restricted').checked,
        allowedNetworks: el('networks').value.split(/\s+/).filter(Boolean),
      },
      playlist: { enabled: el('m3u').checked, path: el('path').value.trim() },
    };
  }
  function fill() {
    const s = current.settings;
    el('enabled').checked = s.enabled;
    el('mode').value = s.mode || 'ipv4';
    el('host6').value = s.host6 || '::1';
    el('publicUrl').value = s.publicUrl || '';
    for (const k of ['host', ...numbers]) el(k).value = s[k];
    el('restricted').checked = s.access.enabled;
    el('networks').value = s.access.allowedNetworks.join('\n');
    el('m3u').checked = s.playlist.enabled;
    el('path').value = s.playlist.path;
    warn();
  }
  function warn() {
    const s = read();
    el('host').disabled = s.mode === 'ipv6';
    el('host6').disabled = s.mode === 'ipv4';
    const restart =
      !!current.started !== s.enabled ||
      (s.enabled && (s.mode !== current.mode || (!el('host').disabled && s.host !== current.host) ||
        (!el('host6').disabled && s.host6 !== current.host6) || s.port !== current.port));
    el('warning').hidden = !restart && s.access.enabled;
    el('warning').textContent =
      (restart
        ? 'Изменение режима, адресов или порта может прервать HTTP-подключения. '
        : '') +
      (!s.access.enabled
        ? 'Без фильтра IP каналы и плейлист доступны всем, кто может подключиться к порту.'
        : '');
    return restart;
  }
  function row(id, ...cells) {
    const tr = el(id).insertRow();
    for (const value of cells) tr.insertCell().textContent = value;
    return tr;
  }
  const rate = (list) => list.reduce((n, c) => n + c.mbps, 0).toFixed(2);
  function show(data, reset) {
    current = data;
    if (reset) fill();
    const { started, port, channels, settings, families } = data;
    const clients = channels.flatMap((c) => c.clients);
    const mib = channels.reduce((n, c) => n + c.bytes, 0) / 1048576;
    const bases = window.httpBases(data);
    el('listeners').replaceChildren();
    for (const family of ['ipv4','ipv6']) {
      if (data.mode !== 'dual' && data.mode !== family) continue;
      const v6 = family === 'ipv6';
      const group = clients.filter(c => c.ip.includes(':') === v6);
      const line = document.createElement('div');
      const up = families.includes(family);
      if (started && !up) line.className = 'alarm';
      const state = !started ? 'Остановлен' : up ? 'Работает' : 'Недоступен · повтор через 3 с';
      line.textContent = `${v6 ? 'IPv6 ['+data.host6+']' : 'IPv4 '+data.host}:${port} · ${state} · Клиентов: ${group.length} · ${rate(group)} Мбит/с`;
      el('listeners').append(line);
    }
    el('state').textContent = started
      ? `${families.length ? 'Работает' : 'Нет активных сокетов'} · ${data.engine} · с ${window.lassoTime(started)}${data.droppedBytes ? ' · Пропущено при передаче: '+data.droppedBytes+' Б' : ''}`
      : 'HTTP остановлен';
    el('summary').textContent =
      `Каналов: ${channels.length} · Клиентов: ${clients.length}/${settings.maxClientsTotal} · Выдача: ${rate(clients)} Мбит/с · Буфер: ${mib.toFixed(1)} МиБ`;
    el('playlistUrl').textContent =
      started && settings.playlist.enabled ? bases.map(base=>base+settings.playlist.path).join(' · ') : '';
    el('pending').hidden = !data.pending;
    const recovery = data.recovery;
    const warnings = [data.error];
    if (data.calendarError) warnings.push('Ядро не подтвердило синхронизацию расписания. Проверьте связь и журнал.');
    if (data.reserve) {
      const { checks, returns, errors, quality } = data.reserve;
      el('summary').textContent += ` · Без NestJS с запуска ядра: FFprobe ${checks}, запросов возврата ${returns}, ошибок FFprobe ${errors}`;
      if (quality) {
        el('summary').textContent += ` · Выходов под контролем ${quality.outputs}, с ухудшением ${quality.degraded}, переходов по качеству ${quality.switches}, ошибок диагностики ${quality.errors}`;
      } else warnings.push('Обновите lasso-core для автономного расписания и контроля MPEG-TS.');
    } else if (recovery) {
      warnings.push('Для автономной проверки резервов обновите lasso-core.');
    }
    if (recovery?.enabled) {
      el('summary').textContent += recovery.failed
        ? ' · Снимок не обновлён'
        : recovery.saved
          ? ` · Снимок сохранён · Восстановлено при запуске: ${recovery.restored}`
          : ' · Ожидание первого снимка';
      if (recovery.failed) warnings.push('Ошибка записи состояния ядра. Проверьте диск и права перед перезапуском.');
      if (recovery.skipped) warnings.push('При восстановлении пропущены данные. Проверьте каналы и журнал lasso-core.');
    } else if (recovery) {
      el('summary').textContent += ' · Автовосстановление выключено';
    }
    el('error').textContent = warnings.filter(Boolean).join(' ');
    el('error').hidden = !el('error').textContent;
    el('restart').disabled = !settings.enabled;
    el('restart').textContent = started
      ? 'Перезапустить HTTP'
      : 'Запустить HTTP';
    el('stop').disabled = !started;
    el('channels').replaceChildren();
    el('clients').replaceChildren();
    for (const ch of channels) {
      const name = `${ch.number} · ${ch.name}`;
      const tr = row(
        'channels',
        name,
        started && bases.length ? '' : ch.path,
        ch.clients.length,
        ch.mbps.toFixed(2),
        rate(ch.clients),
      );
      for (const base of started ? bases : []) {
        const cell = tr.cells[1];
        const url = base + ch.path;
        const line = document.createElement('div');
        line.textContent = url;
        const copy = document.createElement('button');
        copy.type = 'button';
        copy.className = 'btn btn-sm btn-link';
        copy.textContent = 'Копировать';
        copy.onclick = async () => {
          try {
            await navigator.clipboard.writeText(url);
            el('message').textContent = 'Адрес скопирован.';
          } catch {
            window.prompt('Скопируйте адрес канала', url);
          }
        };
        line.append(copy);
        cell.append(line);
      }
      for (const c of ch.clients)
        row(
          'clients',
          name,
          c.ip.includes(':') ? 'IPv6' : 'IPv4',
          c.ip,
          window.lassoTime(c.since),
          Math.floor((Date.now() - c.since) / 1000),
          c.mbps.toFixed(2),
          (c.bytes / 1048576).toFixed(2),
        );
    }
  }
  async function request(action) {
    if (pendingRequest) {
      if (!action || pendingRequest.action) return;
      pendingRequest.controller.abort();
    }
    const requestState = { action, controller: new AbortController() };
    pendingRequest = requestState;
    const settings = action && read();
    if (action) el('fields').disabled = true;
    try {
      const options = action
        ? {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-CSRF-Token': document.querySelector('meta[name="csrf-token"]')
                .content,
            },
            body: JSON.stringify({ action, settings }),
          }
        : {};
      options.signal = requestState.controller.signal;
      const response = await fetch(
        action ? '/streaming' : '/streaming/status',
        options,
      );
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || response.status);
      show(data, !current || !!action);
      if (action)
        el('message').textContent =
          action === 'save' ? 'Настройки сохранены.' : 'Команда выполнена.';
    } catch (e) {
      if (e.name !== 'AbortError')
        el('message').textContent = `Ошибка: ${e.message}`;
    } finally {
      if (pendingRequest === requestState) {
        pendingRequest = undefined;
        el('fields').disabled = !current;
      }
    }
  }
  el('settings').oninput = warn;
  el('settings').onsubmit = (event) => {
    event.preventDefault();
    const action = event.submitter?.value || 'apply';
    if (
      (action === 'apply' && warn() && current.started) ||
      !el('restricted').checked
    )
      if (!confirm(el('warning').textContent + ' Продолжить?')) return;
    request(action);
  };
  el('cancel').onclick = fill;
  for (const action of ['restart', 'stop'])
    el(action).onclick = () => {
      if (
        confirm(
          'Используются сохранённые настройки. HTTP-подключения будут закрыты. Остановка действует до следующего запуска сервиса. Продолжить?',
        )
      )
        request(action);
    };
  request();
  setInterval(() => {
    if (!document.hidden) request();
  }, 3000);
})();
