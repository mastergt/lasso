// Управление событиями на страница options.
$(document).ready(function () {
    console.log(`ready`) //.prop('checked', true);
    let isAutostartStreamEl = $('#isAutostartStream');
    // блок управления анализом логов ffmpeg
    let isFfLogParseCheckbox = $('#isFfmpegLogParse');
    let ffLogParseInput = $('#ffmpegLogInterval');
    let ffLogParseInputButt = $('#ffmpegLogIntButton')
    // Блок управление временем  и фактом анализа неактивных источников.
    let isFfprobeCheck = $('#isFfprobeCheck');
    let ffprobeInterval = $('#ffprobeCheckInterval');
    let ffprobeSaveButton = $('#ffprobeCheckButton');

    // Чтение всего конфига.
    $.ajax({
        url: 'options/options',
        success: config => {
            console.log(`success!`)
            let isCheck = false;
            console.log(config)
            console.log(config.isAutostartStream)
            if (config.isAutostartStream === true) isCheck = true;
            isAutostartStreamEl.prop('checked', isCheck);
            if (config.isFfmpegLogParse === true) {
                isFfLogParseCheckbox.prop('checked', true);

            } else {
                ffLogParseInput.prop('disabled', true);
            }
            ffLogParseInput.val(config.ffmpegLogParseInterval);
            if (config.refreshStreams) {
                console.log(`refresh_streams`)
                console.log(config.refreshStreams.enabled)
                console.log(config.refreshStreams.interval)
                if (config.refreshStreams.enabled) isFfprobeCheck.prop('checked', true);
                else ffprobeInterval.prop('disabled', true);
                if (config.refreshStreams.interval) ffprobeInterval.val(config.refreshStreams.interval)
            }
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
    // Обработчик ffprobe check
    isFfprobeCheck.click(function (data) {
        let newVal = $(this).prop("checked");
        if (newVal) {
            ffprobeInterval.prop('disabled', false);
        } else {
            ffprobeInterval.prop('disabled', true);
        }
        $.ajax({
            url: 'options/inputrefresh',
            type: 'PUT',
            contentType: 'application/json',
            data: JSON.stringify({ enabled: newVal, interval: Number(ffprobeInterval.val()) }),
            success: function (data) {
            }
        });
    })
    ffprobeInterval.on('input', function () {
        ffprobeSaveButton.removeAttr("hidden");
        ffprobeSaveButton.show();
    })
    // Обработчик кнопки "сохранить" для интервала времени проверки  ffprobe
    ffprobeSaveButton.button().click(function () {
        let val = Number(ffprobeInterval.val())
        if (!val || isNaN(Number(val)) || val < 1 || val > 86400) {
            alert(`Некорректное значение. Нужно ввести натуральное число от 1 до 86400`);
            return;
        }
        $.ajax({
            url: 'options/inputrefresh',
            type: 'PUT',
            contentType: 'application/json',
            data: JSON.stringify({ enabled: true, interval: val }),
            success: function (data) {
                console.log(`success`);
                ffprobeSaveButton.hide()
            }
        });
    })
});




