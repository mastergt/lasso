(() => {
  const el = (key) => document.getElementById('quality' + key);
  const endpoint = `/streams/${el('').dataset.channel}/quality`;
  const time = (at) => new Date(Number(at)).toLocaleString('ru-RU');
  const mb = (bps) => (bps / 1e6).toFixed(2);
  const set = (key, value) => {
    el(key).textContent = value;
  };
  function live(data) {
    el('Body').hidden = !data.enabled;
    const r = data.current;
    set(
      'State',
      !data.enabled
        ? 'Мониторинг отключён'
        : !data.online
          ? 'Анализатор недоступен'
          : !data.source
            ? 'Нет подключённого выхода'
            : data.state || 'Ожидание данных…',
    );
    el('State').className =
      'status ' + (data.state === 'Норма' ? 'good' : 'warn');
    set(
      'Source',
      `${data.source || '—'} · PostgreSQL: ${data.database} · Потеряно замеров по системе: ${data.lost} · Пропущено байт диагностики канала: ${data.dropped || 0}`,
    );
    el('Live').hidden = !r;
    if (!r) return;
    set('Rate', mb(r.bps));
    for (const key of ['cc', 'tei', 'pes']) set(key.toUpperCase(), r[key]);
    set(
      'Flags',
      ['pat', 'pmt', 'sdt', 'pcr']
        .map((k) => `${k.toUpperCase()}: ${r[k] ? 'есть' : 'нет'}`)
        .join(' · ') +
        (r.missing.length ? ` · Нет данных PID: ${r.missing.join(', ')}` : ''),
    );
    set(
      'Errors',
      `За интервал (~1 с): ошибки PSI: ${r.psi} · Интервалы PCR > 100 мс: ${r.pcrErrors} · Потеря синхронизации: ${r.syncBytes} Б · Скремблировано пакетов: ${r.scrambled} · Последняя ошибка: ${data.lastError ? time(data.lastError) : '—'}`,
    );
    const body = el('Pids');
    body.replaceChildren();
    for (const p of r.pids) {
      const row = body.insertRow();
      for (const field of [
        p.pid,
        { audio: 'Аудио', video: 'Видео', data: 'Данные' }[p.type] || p.type,
        p.codec,
        (p.bps / 1000).toFixed(1),
        p.cc,
      ])
        row.insertCell().textContent = field;
    }
  }
  function chart({ points = [], events = [], unavailable }, period) {
    const [range, step] = {
      1: [300, 1],
      10: [86400, 120],
      60: [2592000, 3600],
    }[period];
    const end = Number(points.at(-1)?.at) || Date.now();
    const max = Math.max(1, ...points.map((p) => Number(p.bps)));
    let line = '',
      marks = '',
      last = 0;
    for (const p of points) {
      const x = Math.max(1, 719 - (718 * (end - p.at)) / (range * 1000));
      const y = 76 - (70 * p.bps) / max;
      line += p.at - last > step * 1800 ? `M${x} ${y}h0.5` : `L${x} ${y}`;
      if (Number(p.bad) || (p.state && p.state !== 'Норма'))
        marks += `M${x} 80v5`;
      last = p.at;
    }
    el('Line').setAttribute('d', line);
    el('Marks').setAttribute('d', marks);
    set(
      'Range',
      unavailable
        ? 'История PostgreSQL недоступна'
        : !points.length
          ? 'Нет замеров за период'
          : `${time(end - range * 1000)} — ${time(end)} · Пик: ${mb(max)} Мбит/с · Красным отмечены отклонения`,
    );
    el('Events').replaceChildren(
      ...events.map((e) => {
        const li = document.createElement('li');
        li.textContent = `${time(e.at)} · ${e.state}`;
        return li;
      }),
    );
  }
  let next = 0;
  async function get(url) {
    const response = await fetch(url, { signal: AbortSignal.timeout(6000) });
    if (!response.ok) throw Error();
    return response.json();
  }
  async function refresh() {
    try {
      if (document.hidden) return;
      const data = await get(endpoint);
      live(data);
      if (!data.enabled) return;
      const period = el('Period').value;
      if (period === '1') chart(data, period);
      else if (Date.now() > next) {
        next = Date.now() + 30000;
        const history = await get(`${endpoint}?period=${period}`).catch(() => ({
          unavailable: true,
        }));
        if (period === el('Period').value) chart(history, period);
      }
    } catch {
      set('State', 'Не удалось обновить данные');
      el('Live').hidden = true;
    } finally {
      setTimeout(refresh, 1000);
    }
  }
  el('Period').onchange = () => {
    next = 0;
    chart({}, el('Period').value);
  };
  refresh();
})();
