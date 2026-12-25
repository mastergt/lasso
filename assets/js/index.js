$(document).ready(function () {
    $('#mainTable').DataTable({
        //disable sorting on last column
        "columnDefs": [
            { "orderable": false, "targets": 5 }
        ],
        "pageLength": 15,
        language: {
            zeroRecords: "Ничего не найдено",
            search: "Фильтр:",

            lengthMenu: "Afficher _MENU_ &eacute;l&eacute;ments",
            info: "Найдено   _END_ из _TOTAL_ элементов",
            infoEmpty: "Не найдено",
            infoFiltered: "(Из _MAX_ всех элементов)",
            infoPostFix: "",

            //customize pagination prev and next buttons: use arrows instead of words
            'paginate': {
                'previous': '<span class="fa fa-chevron-left"></span>',
                'next': '<span class="fa fa-chevron-right"></span>'
            },
            //customize number of elements to be displayed
            "lengthMenu": 'Показывать <select class="form-control input-sm">' +
                '<option value="15">15</option>' +
                '<option value="30">30</option>' +
                '<option value="45">45</option>' +
                '<option value="50">50</option>' +
                '<option value="100">100</option>' +
                '<option value="-1">All</option>' +
                '</select> строк'
        }
    })

    let allStartButton = $('#allStartBtn');
    let allStopButton = $('#allStopBtn');
    let isProcessingGif = $('#isProcessing');
    function run(action) {
        allStartButton.prop("disabled", true);
        allStopButton.prop("disabled", true);
        isProcessingGif.removeAttr("hidden");
        isProcessingGif.show();
        $.ajax({
            url: 'all/stream/' + action,
            type: 'POST',
            success: () => location.reload(),
            error: xhr => alert(xhr.responseJSON?.message || 'Операция прервана. Проверьте состояние потоков.'),
            complete: () => {
                isProcessingGif.hide();
                allStartButton.prop('disabled', false);
                allStopButton.prop('disabled', false);
            }
        });
    }
    allStartButton.click(() => run('start'));
    allStopButton.click(() => run('stop'));
});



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
