(() => {
  const el = (key) => document.getElementById('quality' + key);
  const endpoint = `/streams/${el('').dataset.channel}/quality`;
  const time = (at) => new Date(Number(at)).toLocaleString('ru-RU');
  const mb = (bps) => (bps / 1e6).toFixed(2);
  const set = (key, value) => {
    el(key).textContent = value;
  };
  function tracks(r, data) {
    const cards = [];
    let padding = 0;
    for (const p of r.pids) {
      if (p.pid === 8191) padding = p.bps;
      if (!['video', 'audio'].includes(p.type)) continue;
      const f = p.format || {},
        video = p.type === 'video';
      const card = document.createElement('div'),
        title = document.createElement('strong');
      title.textContent = `${video ? 'Видео' : 'Аудио'} · PID ${p.pid} · ${p.codec}${f.profile ? ' ' + f.profile : ''}${f.level ? ' @ ' + f.level : ''}`;
      const fields = video
        ? [
            f.width && `${f.width}×${f.height}${f.scan || ''}`,
            f.aspect,
            f.fps && `≈ ${f.fps} FPS`,
            f.depth && `${f.depth} бит`,
            f.chroma,
            f.gop && `GOP ≈ ${f.gop}`,
            `${mb(p.bps)} Мбит/с`,
          ]
        : [
            f.sampleRate && `${f.sampleRate / 1000} кГц`,
            f.channels &&
              ({ 1: 'Mono', 2: 'Stereo', 6: '5.1', 8: '7.1' }[f.channels] ||
                `${f.channels} кан.`),
            p.language,
            `${(p.bps / 1000).toFixed(1)} Кбит/с`,
          ];
      card.append(
        title,
        document.createElement('br'),
        fields.filter(Boolean).join(' · '),
      );
      if (r.missing.includes(p.pid)) {
        card.className = 'alarm';
        card.append(' · Нет данных');
      }
      cards.push(card);
    }
    el('Tracks').replaceChildren(...cards);
    const seconds = Math.max(
      0,
      Math.floor((data.measuredAt - data.cleanSince) / 1000),
    );
    const duration = data.cleanSince
      ? `${Math.floor(seconds / 86400)} д ${[Math.floor(seconds / 3600) % 24, Math.floor(seconds / 60) % 60, seconds % 60].map((n) => String(n).padStart(2, '0')).join(':')}`
      : '—';
    set(
      'Transport',
      `Без Null: ${mb(r.bps - padding)} Мбит/с · Null: ${r.bps ? ((padding * 100) / r.bps).toFixed(2) + '%' : '—'} · Без ошибок: ${duration}`,
    );
    const table = el('Counters');
    table.replaceChildren();
    const points = data.points || [];
    ['CC', 'TEI', 'PES', 'PCR', 'PSI', 'Потеря синхр.¹'].forEach((name, i) => {
      const row = table.insertRow();
      const count = points.reduce((sum, p) => sum + (p.counts?.[i] || 0), 0);
      for (const value of [
        name,
        points.at(-1)?.counts?.[i],
        count,
        data.totals?.[i],
      ])
        row.insertCell().textContent = value ?? '—';
    });
  }
  function live(data) {
    el('Body').hidden = !data.enabled;
    const localOnly = data.database === 'Отключена';
    for (const option of el('Period').options) {
      if (option.value !== '1') option.hidden = option.disabled = localOnly;
    }
    if (localOnly) el('Period').value = '1';
    const r = data.current;
    set(
      'State',
      !data.enabled
        ? 'Мониторинг отключён'
        : !data.online
          ? 'Анализатор недоступен'
          : !data.source
            ? 'Нет подключённого выхода'
            : data.state ||
              (data.measuredAt ? 'Замер устарел' : 'Ожидание данных…'),
    );
    el('State').className =
      'status ' +
      (data.state === 'Норма'
        ? 'good'
        : data.state === 'Интервал PCR > 100 мс'
          ? 'warn'
          : !r ||
              r.limited ||
              ['Пропуск диагностики', 'Инициализация'].includes(data.state)
            ? ''
            : 'alarm');
    set(
      'Source',
      `${data.source || '—'} · PostgreSQL: ${data.database} · Потеряно замеров по системе: ${data.lost} · Пропущено байт диагностики канала: ${data.dropped || 0}`,
    );
    el('Live').hidden = !r;
    const codecs = r?.pids.filter(p => ['audio','video'].includes(p.type)).map(p=>p.codec).join(' · ');
    for(const label of document.querySelectorAll('[data-output-codecs]'))label.textContent=codecs?'Выход: '+codecs:'';
    if (!r) return;
    tracks(r, data);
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
      `¹ Интервалы с потерей синхронизации. Сейчас: ${r.syncBytes} Б · Скремблировано пакетов: ${r.scrambled} · Последняя ошибка: ${data.lastError ? time(data.lastError) : '—'}`,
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
  let cached = {},
    cursor;
  const series = [
    ['bps', 'Line', 'TotalOn', 'Общий'],
    ['video', 'Video', 'VideoOn', 'Видео'],
    ['audio', 'Audio', 'AudioOn', 'Аудио'],
  ];
  function chart(data, period) {
    cached = data;
    const { points = [], events = [], unavailable } = data;
    const [range, step] = {
      1: [300, 1],
      10: [86400, 120],
      60: [2592000, 3600],
    }[period];
    const span = (range * 1000) / Number(el('Zoom').value);
    el('Pan').hidden = el('Zoom').value === '1';
    const end =
      Date.now() - (range * 1000 - span) * (1 - el('Pan').value / 100);
    const start = end - span;
    const visible = points.filter((p) => p.at >= start && p.at <= end);
    const x = (p) => (720 * (p.at - start)) / span;
    const valid = visible.filter(
      (p) => !Number(p.dropped) && p.state !== 'Анализатор недоступен',
    );
    const peak = Math.max(
      0,
      ...series.flatMap(([k, , toggle]) =>
        el(toggle).checked
          ? valid.filter((p) => p[k] != null).map((p) => Number(p[k]))
          : [],
      ),
    );
    const max = Math.max(1, peak);
    const stats = [];
    for (const [key, path, toggle, name] of series) {
      const values = el(toggle).checked
        ? valid.filter((p) => p[key] != null)
        : [];
      let line = '',
        last = 0;
      for (const p of values) {
        const y = 148 - (146 * p[key]) / max;
        line += p.at - last > step * 1800 ? `M${x(p)} ${y}h1` : `L${x(p)} ${y}`;
        last = p.at;
      }
      el(path).setAttribute('d', line);
      if (values.length) {
        const rates = values.map((p) => Number(p[key]));
        stats.push(
          `${name}: ${mb(Math.min(...rates))} / ${mb(rates.reduce((a, b) => a + b, 0) / rates.length)} / ${mb(Math.max(...rates))}`,
        );
      }
    }
    set(
      'Summary',
      stats.length ? `Мин / среднее / макс, Мбит/с · ${stats.join(' · ')}` : '',
    );
    el('Marks').setAttribute(
      'd',
      visible
        .filter(
          (p) =>
            Number(p.errors) ||
            Number(p.bad) ||
            (p.state && !['Норма', 'Инициализация'].includes(p.state)),
        )
        .map((p) => `M${x(p)} 151v7`)
        .join(''),
    );
    const switched = (p) => Number(p.switches) || p.note === 'Смена входа';
    el('Switches').setAttribute(
      'd',
      visible
        .filter(switched)
        .map((p) => `M${x(p)} 158l5 5-5 5-5-5Z`)
        .join(''),
    );
    const near =
      cursor == null
        ? null
        : visible.reduce(
            (a, p) =>
              !a || Math.abs(x(p) - cursor) < Math.abs(x(a) - cursor) ? p : a,
            null,
          );
    el('Cursor').setAttribute('d', near ? `M${x(near)} 0V149` : '');
    set(
      'Tip',
      near
        ? [
            time(near.at),
            ...series
              .filter(([k]) => near[k] != null)
              .map(([k, , , n]) => `${n}: ${mb(near[k])} Мбит/с`),
            `Ошибки: ${near.errors}`,
            near.state,
            switched(near) ? 'Смена входа' : near.note,
          ]
            .filter(Boolean)
            .join(' · ')
        : '',
    );
    set(
      'Range',
      unavailable
        ? 'История PostgreSQL недоступна'
        : !visible.length
          ? 'Нет замеров за период'
          : `${time(start)} — ${time(end)}${stats.length ? ' · Пик: ' + mb(peak) + ' Мбит/с' : ''}`,
    );
    el('Events').replaceChildren(
      ...events.map((e) => {
        const li = document.createElement('li');
        li.textContent = `${time(e.at)} · ${e.state}`;
        return li;
      }),
    );
  }
  const redraw = () => chart(cached, el('Period').value);
  for (const id of ['Zoom', 'Pan', 'TotalOn', 'VideoOn', 'AudioOn'])
    el(id).oninput = redraw;
  el('Chart').onpointermove = (event) => {
    const rect = el('Chart').getBoundingClientRect();
    cursor = (720 * (event.clientX - rect.left)) / rect.width;
    redraw();
  };
  el('Chart').onpointerleave = () => {
    cursor = null;
    redraw();
  };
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
