(() => {
  const message = document.getElementById('scheduleMessage');
  for (const time of document.querySelectorAll('main time')) {
    if (time.textContent.endsWith('Z'))
      time.textContent = time.textContent
        .replace('T', ' ')
        .replace(/(\.000)?Z$/, '');
  }
  for (const row of document.querySelectorAll('main [data-at]')) {
    const input = row.querySelector('input');
    input.value = row.dataset.at.slice(0, 19);
    row.onclick = async (event) => {
      const action = event.target.dataset.action;
      if (!action) return;
      const body = { ...row.dataset, action };
      if (action === 'move') {
        const ms = Date.parse(input.value + 'Z');
        if (!(ms > Date.now()))
          return (message.textContent = 'Укажите будущее время в UTC.');
        body.time = new Date(ms).toISOString();
      }
      if (
        !confirm(
          `Канал ${body.number}: ${body.time ? 'перенести на ' + body.time : 'отменить переключение ' + body.at}?`,
        )
      )
        return;
      const buttons = row.querySelectorAll('button');
      buttons.forEach((b) => (b.disabled = true));
      try {
        const response = await fetch('/scheduler', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-CSRF-Token': document.querySelector('meta[name=csrf-token]')
              .content,
          },
          body: JSON.stringify(body),
        });
        const result = await response.json();
        if (!response.ok || !result.saved)
          throw Error(
            result.message || 'Обновите список и проверьте состояние задания.',
          );
        location.reload();
      } catch (e) {
        message.textContent = e.message;
        buttons.forEach((b) => (b.disabled = false));
      }
    };
  }
})();
