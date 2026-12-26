(() => {
  const el = (id) => document.getElementById(id);
  const grid = el('monitorGrid'),
    search = el('monitorSearch'),
    hideStopped = el('hideStopped');
  const filters = Array.from(
    document.querySelectorAll('.monitor-filters button'),
  );
  const tiles = new Map();
  let filter = 'all',
    data,
    timer,
    pending = false;
  function text(node, value) {
    if (node.textContent !== value) node.textContent = value;
  }
  function tile(number) {
    if (tiles.has(number)) return tiles.get(number);
    const node = el('channelTile').content.firstElementChild.cloneNode(true);
    node.href = `/streams/logs?number=${number}`;
    const fields = {
      node,
      name: node.querySelector('strong'),
      state: node.querySelector('.monitor-line b'),
      rate: node.querySelector('.monitor-line span'),
      detail: node.querySelector('small'),
      errors: node.querySelectorAll('.monitor-errors b'),
    };
    node.querySelector('.monitor-title span').textContent = number;
    tiles.set(number, fields);
    return fields;
  }
  function label(r) {
    if(r.group==='starting' && r.state==='Инициализация')return r.state;
    if (r.group === 'stopped' || r.group === 'starting') return r.process;
    if (r.process !== 'Работает')
      return r.process === 'Остановлен' ? 'Не запущен' : r.process;
    if (r.alert) return 'Тревога FFmpeg';
    if (!data.enabled) return 'Анализ отключён';
    if (!data.online) return 'Нет связи с анализатором';
    return (
      r.state ||
      (!r.source
        ? 'Нет анализа выхода'
        : r.measuredAt
          ? 'Замер устарел'
          : 'Ожидание замера')
    );
  }
  function render() {
    if (!data) return;
    const query = search.value.trim().toLowerCase();
    const counts = { all: data.rows.length },
      present = new Set();
    let visible = 0,
      total = 0,
      measured = 0,
      clients = 0,
      previous = null;
    for (const r of data.rows) {
      counts[r.group] = (counts[r.group] || 0) + 1;
      present.add(r.number);
      const t = tile(r.number);
      const next = previous
        ? previous.nextElementSibling
        : grid.firstElementChild;
      if (next !== t.node) grid.insertBefore(t.node, next);
      previous = t.node;
      t.node.hidden =
        (filter !== 'all' && filter !== r.group) ||
        (hideStopped.checked && r.group === 'stopped') ||
        !`${r.number} ${r.name}`.toLowerCase().includes(query);
      if (t.node.hidden) continue;
      visible++;
      if (r.bps != null) {
        total += r.bps;
        measured++;
      }
      clients += r.clients || 0;
      t.node.dataset.group = r.group;
      text(t.name, r.name);
      if (t.name.title !== r.name) t.name.title = r.name;
      text(t.state, label(r));
      text(t.rate, r.bps == null ? '—' : `${(r.bps / 1e6).toFixed(2)} Мбит/с`);
      const details = r.process === label(r) ? [] : [r.process];
      if (r.input) details.push(`Вход ${r.input}`);
      if (r.preferred)
        details.push(
          r.onPreferred ? 'Целевой вход' : `Возврат: ${r.preferred}`,
        );
      if (r.paused) details.push('Автоматика на паузе');
      if (r.source) details.push(r.source === 'UDP multicast' ? 'UDP' : 'HTTP');
      if (r.clients != null) details.push(`Клиентов: ${r.clients}`);
      text(t.detail, details.join(' · ') || 'Нет активного выхода');
      t.errors.forEach((b, i) => {
        const n = [r.cc, r.tei, r.pes, r.pcr][i];
        text(b, String(n ?? '—'));
        b.classList.toggle('alarm', n > 0);
      });
    }
    for (const [number, t] of tiles) {
      if (!present.has(number)) {
        t.node.remove();
        tiles.delete(number);
      }
    }
    for (const button of filters) {
      const key = button.dataset.filter;
      button.setAttribute('aria-pressed', String(filter === key));
      text(button.querySelector('strong'), String(counts[key] || 0));
    }
    text(
      el('monitorTotals'),
      `Показано: ${visible} · С замером: ${measured} · Сумма: ${measured ? (total / 1e6).toFixed(2) + ' Мбит/с' : '—'} · HTTP-клиенты: ${clients}`,
    );
    el('monitorEmpty').hidden = visible > 0;
    text(
      el('monitorEmpty'),
      data.rows.length ? 'Каналов по фильтру нет' : 'Каналы пока не добавлены',
    );
  }
  function status(connected, message) {
    grid.classList.toggle('outdated', !connected);
    el('connection').className = 'status ' + (connected ? 'good' : 'warn');
    text(
      el('connection'),
      connected ? 'Обновление · 1 с' : 'Нет связи с Lasso',
    );
    el('monitorWarning').hidden = !message;
    text(el('monitorWarning'), message);
  }
  async function poll() {
    clearTimeout(timer);
    if (document.hidden || pending) return;
    pending = true;
    const start = performance.now();
    try {
      const response = await fetch('/monitoring/live', {
        cache: 'no-store',
        signal: AbortSignal.timeout(3500),
      });
      if (response.status === 401 || response.status === 403) {
        data = null;
        grid.replaceChildren();
        tiles.clear();
        text(el('monitorTotals'), '');
        text(el('updated'), '');
        filters.forEach((b) => text(b.querySelector('strong'), '—'));
        status(false, 'Нет доступа к мониторингу. Войдите в Lasso заново.');
        return;
      }
      if (!response.ok) throw Error();
      const snapshot = await response.json();
      if (!Array.isArray(snapshot.rows)) throw Error();
      data = snapshot;
      render();
      text(
        el('updated'),
        'Обновлено в ' + new Date(data.at).toLocaleTimeString('ru-RU'),
      );
      status(
        true,
        !data.enabled
          ? 'Анализ MPEG-TS отключён. Доступны состояния FFmpeg.'
          : !data.online
            ? 'Анализатор недоступен. Доступны состояния FFmpeg.'
            : '',
      );
    } catch {
      status(
        false,
        data
          ? 'Показаны устаревшие данные. Восстанавливаем связь…'
          : 'Не удалось получить данные. Повторяем запрос…',
      );
    } finally {
      pending = false;
      if (!document.hidden)
        timer = setTimeout(
          poll,
          Math.max(250, 1000 - (performance.now() - start)),
        );
    }
  }
  filters.forEach(
    (button) =>
      (button.onclick = () => {
        filter = button.dataset.filter;
        if (filter === 'stopped') hideStopped.checked = false;
        render();
      }),
  );
  search.oninput = render;
  hideStopped.onchange = () => {
    if (filter === 'stopped') filter = 'all';
    render();
  };
  document.addEventListener('visibilitychange', () => {
    clearTimeout(timer);
    if (!document.hidden) poll();
  });
  poll();
})();
