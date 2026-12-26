$(function () {
  const rows = Array.from(document.querySelectorAll('#mainTable tbody tr'));
  $('#runningCount').text(
    rows.filter((row) => row.dataset.running === 'true').length,
  );
  $('#alertCount').text(
    rows.filter((row) => row.dataset.alert === 'true').length,
  );
  $('#clientCount').text(
    rows.reduce((total, row) => total + Number(row.dataset.clients || 0), 0),
  );
  for (const cell of document.querySelectorAll('[data-since]')) {
    if (!cell.dataset.since) continue;
    const seconds = Math.max(
      0,
      Math.floor(Date.now() / 1000) - Number(cell.dataset.since),
    );
    cell.textContent =
      'В эфире: ' +
      (seconds >= 86400 ? Math.floor(seconds / 86400) + ' д. ' : '') +
      [
        Math.floor(seconds / 3600) % 24,
        Math.floor(seconds / 60) % 60,
        seconds % 60,
      ]
        .map((n) => String(n).padStart(2, '0'))
        .join(':');
  }
  $('#mainTable').on('click', '[data-restart]', function () {
    const { restart: number, name } = this.dataset;
    if (
      !confirm(
        `Перезапустить канал ${number} «${name}» с сохранёнными настройками? Вещание кратковременно прервётся.`,
      )
    )
      return;
    const controls = $(this).closest('.actions').find('button');
    controls.prop('disabled', true);
    $.ajax({
      url: '/streams/restart',
      type: 'PUT',
      contentType: 'application/json',
      data: JSON.stringify({ number }),
      success: () => location.reload(),
      error: (xhr) => {
        controls.prop('disabled', false);
        alert(xhr.responseJSON?.message || 'Не удалось перезапустить канал.');
      },
    });
  });
  const buttons = $('#allStartBtn, #allStopBtn');
  buttons.on('click', function () {
    const action = this.id === 'allStartBtn' ? 'start' : 'stop';
    buttons.prop('disabled', true);
    $('#isProcessing').prop('hidden', false);
    $.ajax({
      url: '/all/stream/' + action,
      type: 'POST',
      success: () => location.reload(),
      error: (xhr) =>
        alert(
          xhr.responseJSON?.message ||
            'Операция прервана. Проверьте состояние потоков.',
        ),
      complete: () => {
        $('#isProcessing').prop('hidden', true);
        buttons.prop('disabled', false);
      },
    });
  });
  const table = $('#mainTable').DataTable({
    autoWidth: false,
    columnDefs: [{ orderable: false, searchable: false, targets: -1 }],
    pageLength: 15,
    lengthMenu: [15, 30, 45, 50, 100, { label: 'Все', value: -1 }],
    layout: { topStart: 'search', topEnd: 'pageLength' },
    language: {
      emptyTable: 'Потоков пока нет',
      zeroRecords: 'Нет совпадений',
      search: 'Поиск',
      searchPlaceholder: 'Канал, профиль, статус…',
      lengthMenu: 'На странице _MENU_',
      info: '_START_–_END_ из _TOTAL_',
      infoEmpty: 'Нет записей',
      infoFiltered: '(всего _MAX_)',
      aria: {
        paginate: {
          first: 'Первая',
          previous: 'Назад',
          next: 'Далее',
          last: 'Последняя',
        },
      },
    },
  });
  const column = $('#sortColumn'),
    direction = $('#sortDirection');
  column.on('change', () => table.order([Number(column.val()), 'asc']).draw());
  direction.on('click', () => {
    const order = table.order()[0];
    table
      .order([Number(column.val()), order?.[1] === 'asc' ? 'desc' : 'asc'])
      .draw();
  });
  table.on('order', () => {
    const order = table.order()[0];
    column.val(order?.[0] ?? 0);
    direction.text(order?.[1] === 'desc' ? '↓' : '↑');
  });
});
