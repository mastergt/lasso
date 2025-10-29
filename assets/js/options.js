// Управление событиями на страница options.
$(document).ready(function () {
    console.log(`ready`) //.prop('checked', true);
    let isAutostartStreamEl = $('#isAutostartStream');
    let isFfLogParseCheckbox = $('#isFfmpegLogParse');
    let ffLogParseInput = $('#ffmpegLogInterval');
    let ffLogParseInputButt = $('#ffmpegLogIntButton')
    $.ajax({
        url: 'options/options',

        success: data => {
            console.log(`success!`)
            let isCheck = false;
            console.log(data)
            console.log(data.isAutostartStream)
            if (data.isAutostartStream === true) isCheck = true;
            isAutostartStreamEl.prop('checked', isCheck);
            if (data.isFfmpegLogParse === true) {
                isFfLogParseCheckbox.prop('checked', true);

            } else {
                ffLogParseInput.prop('disabled', true);

            }
            ffLogParseInput.val(data.ffmpegLogParseInterval);
        }
    });
    // Обработчик автостарта стрима (checkbox)
    isAutostartStreamEl.click(function (data) {
        $.ajax({
            url: 'options/isautostartstream',
            type: 'PUT',
            contentType: 'application/json',
            data: JSON.stringify({ val: $(this).prop("checked") }),
            success: function (data) {
            }
        });
    })
    // Обработчик лог парсинга (checkbox)
    isFfLogParseCheckbox.click(function (data) {
        let newVal = $(this).prop("checked");
        if (newVal) {
            ffLogParseInput.prop('disabled', false);
        } else {
            ffLogParseInput.prop('disabled', true);
        }
        $.ajax({
            url: 'options/isffmpeglogparse',
            type: 'PUT',
            contentType: 'application/json',
            data: JSON.stringify({ val: newVal }),
            success: function (data) {
            }
        });
    })

    ffLogParseInput.on('input', function () {
        let el = $('#ffmpegLogIntButton');
        el.removeAttr("hidden");
        el.show();
    })
    // Обработчик кнопки "сохранить" для интервала времени парсинга логов
    ffLogParseInputButt.button().click(function () {
        let val = Number(ffLogParseInput.val())
        if (!val || isNaN(Number(val)) || val < 1 || val > 86400) {
            alert(`Некорректное значение. Нужно ввести натуральное число от 1 до 86400`);
            return;
        }
        $.ajax({
            url: 'options/ffmpeglogparseinterval',
            type: 'PUT',
            contentType: 'application/json',
            data: JSON.stringify({ val: val }),
            success: function (data) {
                console.log(`success`);
                ffLogParseInputButt.hide()
            }
        });

    })
});