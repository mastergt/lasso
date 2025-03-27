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
    let answer = confirm(`рестарт потока ${number}. Уверены?`)
    if (!answer) return;
    $.ajax({
        url: 'restart',
        type: 'PUT',
        contentType: 'application/json',
        data: JSON.stringify({ number: number }),
        success: function (data) {
        }
    });
    setTimeout(() => {
        stopReceiveLog()
        startReceiveLog()
    }, 3000);
});
var socket;
function startReceiveLog() {
    socket = io();
    let number = $('#numberId').val();
    if (!number) number = getUrlParameter('number');
    socket.emit('stream', { number: number });
    socket.on('log', function (data) {
        let len = $('#logs').children().length
        if (len > 100) $("#logs").find("p:last").remove();
        $('#logs').prepend('<p>' + data + '</p>')
        socket.emit('streamKeepalive', { number: number });
    });
    socket.on('error', console.error.bind(console));
    socket.on('message', console.log.bind(console));
    const beforeUnloadListener = (event) => {
        console.warn(`LEAVE PAGE`)
        if (socket) socket.disconnect()
    };
    window.addEventListener("beforeunload", beforeUnloadListener);
}
function stopReceiveLog() {
    if (socket) socket.disconnect();
}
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
    console.log(`click!`)
    let uri = $('#_modalUriId').val();
    console.log(uri)
    let time = $('#_modalTimeId').val();
    console.log(time)

    let number = $('#_numberId').val();
    console.log(number);
    let firstFlap = false;
    if ($('#_firstFlapId').is(":checked")) {
        firstFlap = true;
    }
    console.log(firstFlap);
    $.ajax({
        url: 'sheduler/create',
        data: {
            number: number,
            uri: uri,
            isFlap: firstFlap,
            time: time
        },
        success: function () {
            console.log(`request success`)
            $('#switchModal').modal('hide');
        },
        dataType: 'json'
    });


});
// Перенос данных в модальное окно.
$('button[name="shedule"]').click(buttonClickUp)
function buttonClickUp() {
    console.log(`open modal!`)
    let uri = $(this).parent().prev().prev().prev().prev().val();
    console.log(uri)
    $('#_modalUriId').val(uri)
}