(() => {
  const panel = document.getElementById('inputChecks');
  const url = `/streams/${panel.dataset.channel}/input-quality`;
  const notice = document.getElementById('inputNotice');
  let buttons = [...document.querySelectorAll('[data-check-input]')];
  const rows = [...document.querySelectorAll('[data-input-result]')];
  function probeTimes(el, checked, success) {
    el.textContent = [
      checked && 'Проверка: ' + window.lassoTime(checked * 1000),
      success && 'Успех: ' + window.lassoTime(success * 1000),
    ]
      .filter(Boolean)
      .join(' · ');
  }
  for (const el of document.querySelectorAll('[data-probe-times]'))
    probeTimes(el, Number(el.dataset.check), Number(el.dataset.success));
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
            body: JSON.stringify({
              failover,
              preferred,
              offlineReturn: !!offline?.checked,
            }),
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
  function refresh(inputs) {
    for (const row of rows) {
      const cell = row.closest('td');
      const input = inputs.find((i) => i.id === row.dataset.inputResult);
      const button = cell.querySelector('[data-check-input]');
      if (!input?.canCheck) button?.remove();
      const tr = cell.closest('tr');
      if (!input) {
        cell.querySelector('[data-state]').textContent =
          'Источник изменён. Обновите страницу.';
        for (const b of tr.querySelectorAll('button')) b.disabled = true;
        continue;
      }
      tr.className = 'table-' + input.trclass;
      cell.querySelector('[data-state]').textContent = input.status;
      cell.querySelector('[data-codecs]').textContent = input.probeLabel || '';
      probeTimes(
        cell.querySelector('[data-probe-times]'),
        !input.live && input.lastTimeCheck,
        !input.live && input.lastSuccess,
      );
      cell.querySelector('[data-output-codecs]').hidden = !input.live;
      row.hidden = !!input.live;
      for (const b of tr.querySelectorAll('form button,[name=shedule]'))
        b.disabled = input.buttonDisabled;
      if (input.canCheck && cell.hasAttribute('data-admin') && !button) {
        const b = document.createElement('button');
        b.className = 'btn btn-light btn-sm mt-2';
        b.type = 'button';
        b.dataset.checkInput = input.id;
        b.dataset.priority = cell.dataset.priority;
        cell.append(b);
      }
    }
    buttons = [...document.querySelectorAll('[data-check-input]')];
  }
  function render(results) {
    const byId = new Map(results.map((r) => [r.id, r]));
    active = results.some((r) => !r.finished);
    for (const row of rows) {
      const r = byId.get(row.dataset.inputResult);
      row.textContent = r
        ? [r.message, r.decision].filter(Boolean).join(' · ')
        : '';
    }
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
      const response = await fetch(command ? url : url + '?state=1', options);
      const data = await response.json();
      if (current !== version) return;
      if (!response.ok) throw Error(data.message || 'Ошибка проверки');
      if (!command) refresh(data.inputs);
      render(command ? data : data.results);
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
        timer = setTimeout(() => update(), active || command ? 700 : 3000);
      }
    }
  }
  document.addEventListener('click', (event) => {
    const b = event.target.closest('[data-check-input]');
    if (!b) return;
    const action = b.dataset.action || 'start';
    if (
      action === 'start' &&
      !confirm(
        `Проверить вход ${b.dataset.priority}? Будет открыто дополнительное подключение через FFprobe. Проверьте лимиты поставщика: новое соединение может вытеснить рабочее.`,
      )
    )
      return;
    update({ id: b.dataset.checkInput, action });
  });
  update();
})();
