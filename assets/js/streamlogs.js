$('#startButton').hide()


$('#stopButton').click(function () {
    $('#stopButton').hide()
    $('#startButton').show()
    stopReceiveLog()
})


$('#startButton').click(function () {
    $('#startButton').hide()
    $('#stopButton').show()
    startReceiveLog()
});


$('#restartButton').click(function () {
    let number = getUrlParameter('number');
    let answer = confirm(`Перезапустить поток ${number} с сохранёнными настройками? Вещание кратковременно прервётся.`)
    if (!answer) return;
    $('#restartButton').prop('disabled', true);
    $.ajax({
        url: 'restart',
        type: 'PUT',
        contentType: 'application/json',
        data: JSON.stringify({ number: number }),
        error: function (xhr) {
            alert(xhr.responseJSON?.message || 'Не удалось перезапустить поток. Проверьте его состояние.');
        },
        complete: function () {
            $('#restartButton').prop('disabled', false);
        }
    });
});
var socket;
function startReceiveLog() {
    if (socket) return;
    // У начального GET polling в том же origin браузер может пропустить Origin.
    const client = socket = io({
        transports: ['websocket'],
        auth: { csrfToken: document.querySelector('meta[name="csrf-token"]').content }
    });
    let number = $('#numberId').val();
    if (!number) number = getUrlParameter('number');
    client.on('connect', () => client.emit('stream', { number }));
    client.on('log', function (data) {
        let len = $('#logs').children().length
        if (len >= 100) $("#logs").find("p:last").remove();
        $('#logs').prepend($('<p>').text(String(data)))
    });
    const failed = message => {
        if (socket !== client) return;
        stopReceiveLog();
        $('#stopButton').hide();
        $('#startButton').show();
        $('#logs').prepend($('<p>').text(message));
    };
    client.on('streamError', failed);
    client.on('connect_error', error => failed(error.message === 'Unauthorized'
        ? 'Сервер отклонил подключение к журналу. Обновите страницу, войдите заново и проверьте allowedOrigins.'
        : 'Не удалось установить WebSocket-соединение. Проверьте сеть и проксирование /socket.io/.'));
    client.on('disconnect', reason => {
        if (reason === 'io server disconnect') failed('Подключение закрыто сервером. Проверьте сессию.');
    });
}
function stopReceiveLog() {
    if (!socket) return;
    const client = socket;
    socket = null;
    client.removeAllListeners();
    client.disconnect();
}
window.addEventListener('pagehide', stopReceiveLog);
var getUrlParameter = function getUrlParameter(sParam) {
    var sPageURL = window.location.search.substring(1),
        sURLVariables = sPageURL.split('&'),
        sParameterName,
        i;

    for (i = 0; i < sURLVariables.length; i++) {
        sParameterName = sURLVariables[i].split('=');

        if (sParameterName[0] === sParam) {
            return sParameterName[1] === undefined ? true : decodeURIComponent(sParameterName[1]);
        }
    }
    return false;
};
startReceiveLog();


// ========== Модальное окно планировщика переключения источника =======
$('#shedulerSave').click(function () {
    let uri = $('#_modalUriId').val();
    const time = new Date($('#_modalTimeId').val());
    let number = $('#_numberId').val();
    const firstFlap = $('#_firstFlapId').is(":checked");
    if (!firstFlap && !(time.getTime() > Date.now())) return alert('Выберите будущую дату и время');
    $(this).prop('disabled', true);
    $.ajax({
        url: 'sheduler/create',
        type: 'POST',
        data: {
            number: number,
            uri: uri,
            isFlap: firstFlap,
            time: firstFlap ? '' : time.toISOString()
        },
        success: function () {
            location.reload();
        },
        error: xhr => alert(xhr.responseJSON?.message || 'Не удалось сохранить задание'),
        complete: () => $(this).prop('disabled', false),
        dataType: 'json'
    });


});
// Перенос данных в модальное окно.
$('button[name="shedule"]').click(buttonClickUp)
function buttonClickUp() {
    $('#_numberId').val(this.dataset.number);
    $('#_modalUriId').val(this.dataset.uri);
    $('#_firstFlapId').prop('checked', false);
    $('#_modalTimeId').val('');
}
$('button[name="cancelSwitch"]').click(function () {
    $(this).prop('disabled', true);
    $.ajax({
        url: 'sheduler/cancel', type: 'POST',
        data: { number: this.dataset.number, uri: this.dataset.uri, time: this.dataset.at },
        success: () => location.reload(),
        complete: () => $(this).prop('disabled', false),
        error: xhr => alert(xhr.responseJSON?.message || 'Не удалось отменить задание')
    });
});
