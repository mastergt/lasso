(() => {
  const key = 'lasso.timeZone';
  const moscow = 'Europe/Moscow';
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const zones = new Set([
    moscow,
    'UTC',
    local,
    ...(Intl.supportedValuesOf?.('timeZone') || []),
  ]);
  let zone = moscow;
  try {
    const saved = localStorage.getItem(key);
    if (zones.has(saved)) zone = saved;
  } catch {
    // Storage may be disabled.
  }
  const options = {
    timeZone: zone,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'shortOffset',
  };
  const clock = new Intl.DateTimeFormat('ru-RU', options);
  const full = new Intl.DateTimeFormat('ru-RU', {
    ...options,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  window.lassoTime = (value, timeOnly = false) => {
    const date = new Date(value);
    return Number.isFinite(date.getTime())
      ? (timeOnly ? clock : full).format(date).replace('GMT', 'UTC')
      : '—';
  };
  document.addEventListener('DOMContentLoaded', () => {
    for (const el of document.querySelectorAll('[data-instant]')) {
      const value = el.dataset.instant;
      if (value)
        el.textContent = window.lassoTime(
          /^\d+$/.test(value) ? Number(value) * 1000 : value,
        );
    }
    const select = document.getElementById('displayZone');
    if (!select) return;
    for (const id of zones) {
      const label = id === moscow ? 'Москва (UTC+3)' : id;
      select.add(
        new Option(
          id === local ? label + ' · часовой пояс браузера' : label,
          id,
        ),
      );
    }
    select.value = zone;
    select.addEventListener('change', () => {
      const status = document.getElementById('zoneStatus');
      try {
        localStorage.setItem(key, select.value);
        status.textContent = 'Сохранено. Обновите ранее открытые страницы.';
      } catch {
        select.value = zone;
        status.textContent = 'Браузер запретил сохранение настроек.';
      }
    });
  });
})();
