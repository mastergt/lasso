
$('#thNumberId').click(function () {
    sortField('number')
})

$('#thNameId').click(function () {
    sortField('name')
})
$('#thLastStartId').click(function () {
    sortField('lastStartTimePretty')
})
$('#thLastWorkId').click(function () {
    sortField('lastWorkTimePretty')
})
$('#thRestartId').click(function () {
    sortField('restartCount')
})
$('#thIsRunId').click(function () {
    sortField('isRunning')
})
$('#thIsActId').click(function () {
    sortField('isActive')
})
$('#thFfProfileId').click(function () {
    sortField('ffmpegProfile')
})

function sortField(field) {
    let order = getUrlParameter('order');
    if (!order) order = 'desc';
    else if (order == 'desc') order = 'asc';
    else order = 'desc';
    var url = new URL(window.location.href);
    url.searchParams.set('field', field);
    url.searchParams.set('order', order);
    window.location.href = url.href;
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