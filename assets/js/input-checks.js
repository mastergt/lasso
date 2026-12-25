(() => {
  const panel = document.getElementById('inputChecks');
  const url = `/streams/${panel.dataset.channel}/input-quality`;
  const notice = document.getElementById('inputNotice');
  const buttons = [...document.querySelectorAll('[data-check-input]')];
  const rows = [...panel.querySelectorAll('[data-input-result]')];
  const form = document.getElementById('automationForm');
  const offline = document.getElementById('offlineReturn');
  if (offline) {
    const select = document.getElementById('preferredInput');
    const update = () => {
      offline.disabled = !select.value;
      if (offline.disabled) offline.checked = false;
    };
    select.addEventListener('change', update);
    update();
  }
  if (form)
    form.onsubmit = async (event) => {
      event.preventDefault();
      const failover = document.getElementById('qualityFailover').checked;
      const preferred = document.getElementById('preferredInput').value;
      if (
        (failover || preferred) &&
        !confirm(
          'Разрешить автоматический перезапуск FFmpeg при смене входа? Возможен краткий перерыв вещания.',
        )
      )
        return;
      const button = form.querySelector('button');
      button.disabled = true;
      try {
        const response = await fetch(
          `/streams/${panel.dataset.channel}/automation`,
          {
            method: 'PUT',
            headers: {
              'Content-Type': 'application/json',
              'X-CSRF-Token': document.querySelector('meta[name=csrf-token]')
                .content,
            },
            body: JSON.stringify({ failover, preferred, offlineReturn: !!offline?.checked }),
            signal: AbortSignal.timeout(6000),
          },
        );
        if (!response.ok)
          throw Error((await response.json()).message || 'Ошибка сохранения');
        location.reload();
      } catch (error) {
        document.getElementById('automationMessage').textContent =
          error.message;
        button.disabled = false;
      }
    };
  let timer,
    active = false,
    version = 0;
  function render(results) {
    const byId = new Map(results.map((r) => [r.id, r]));
    active = results.some((r) => !r.finished);
    let count = 0;
    for (const row of rows) {
      const r = byId.get(row.dataset.inputResult);
      row.hidden = !r;
      if (!r) continue;
      count++;
      const seconds = Math.round(
        ((r.finished || r.measuredAt || r.started) - r.started) / 1000,
      );
      const title = row.querySelector('span');
      title.textContent = `${r.automatic ? 'По расписанию' : 'Вручную'} · ${r.mode} · ${r.message} · ${new Date(r.started).toLocaleString('ru-RU')} (${seconds} с)`;
      const e = r.errors;
      const line = row.querySelector('div');
      const last = r.samples
        ? `Последний замер: ${r.state} · ${(r.bps / 1e6).toFixed(2)} Мбит/с`
        : '';
      line.textContent = [
        r.decision,
        r.verdict,
        last,
        r.automatic && r.samples
          ? `Среднее: ${Math.round(r.meanKbps)} Кбит/с`
          : '',
        ...r.tracks,
      ]
        .filter(Boolean)
        .join(' · ');
      const summary = row.querySelector('small');
      summary.textContent = r.samples
        ? `Замеров: ${r.samples} · Всего ошибок: CC ${e.cc} · TEI ${e.tei} · PES ${e.pes} · PSI ${e.psi} · PCR > 100 мс: ${e.pcr} · Потеря синхронизации: ${e.syncBytes} Б`
        : '';
      if (r.incomplete) summary.textContent += ' · Данные неполные';
    }
    document.getElementById('noInputChecks').hidden = count > 0;
    for (const b of buttons) {
      const result = byId.get(b.dataset.checkInput);
      const running = result && !result.finished;
      b.dataset.action = running ? 'stop' : 'start';
      b.textContent = running ? 'Прервать проверку' : 'Проверить вход';
    }
  }
  async function update(command) {
    clearTimeout(timer);
    const current = ++version;
    if (command) buttons.forEach((b) => (b.disabled = true));
    try {
      if (!command && document.hidden) return;
      const options = { signal: AbortSignal.timeout(5000) };
      if (command)
        Object.assign(options, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-CSRF-Token': document.querySelector('meta[name=csrf-token]')
              .content,
          },
          body: JSON.stringify(command),
        });
      const response = await fetch(url, options);
      const data = await response.json();
      if (current !== version) return;
      if (!response.ok) throw Error(data.message || 'Ошибка проверки');
      render(data);
      if (command || notice.dataset.network === 'true') notice.hidden = true;
    } catch (error) {
      if (current !== version) return;
      notice.dataset.network = String(!command);
      notice.hidden = false;
      notice.textContent = command
        ? error.message
        : 'Не удалось обновить диагностику входов. Данные могут устареть.';
    } finally {
      if (current === version) {
        buttons.forEach((b) => (b.disabled = false));
        timer = setTimeout(() => update(), active ? 1000 : 10000);
      }
    }
  }
  for (const b of buttons)
    b.onclick = () => {
      const action = b.dataset.action || 'start';
      if (
        action === 'start' &&
        !confirm(
          `Проверить вход ${b.dataset.priority}? Будет открыто дополнительное подключение на срок до 30 секунд. Проверьте лимиты поставщика: новое соединение может вытеснить рабочее.`,
        )
      )
        return;
      update({ id: b.dataset.checkInput, action });
    };
  update();
})();
