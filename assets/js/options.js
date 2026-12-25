$(document).ready(function () {
    const auto = $('#isAutostartStream');
    const logs = $('#isFfmpegLogParse');
    const probes = $('#isFfprobeCheck');
    const logInterval = $('#ffmpegLogInterval');
    const probeInterval = $('#ffprobeCheckInterval');
    const logSave = $('#ffmpegLogIntButton');
    const probeSave = $('#ffprobeCheckButton');
    const controls = auto.add(logs).add(probes).add(logInterval).add(probeInterval).add(logSave).add(probeSave);

    function unlock() {
        controls.prop('disabled', false);
        logInterval.add(logSave).prop('disabled', !logs.prop('checked'));
        probeInterval.add(probeSave).prop('disabled', !probes.prop('checked'));
    }

    controls.prop('disabled', true);
    $.ajax({
        url: 'options/options',
        dataType: 'json',
        success(config) {
            auto.prop('checked', config.isAutostartStream === true);
            logs.prop('checked', config.isFfmpegLogParse === true);
            probes.prop('checked', config.refreshStreams?.enabled === true);
            logInterval.val(config.ffmpegLogParseInterval || 100);
            probeInterval.val(config.refreshStreams?.interval || 1);
            unlock();
        },
        error() {
            alert('Не удалось получить настройки. Обновите страницу для повторной загрузки.');
        }
    });

    function save(path, data, rollback, success) {
        controls.prop('disabled', true);
        $.ajax({
            url: 'options/' + path, type: 'PUT', contentType: 'application/json',
            data: JSON.stringify(data),
            success,
            error(xhr) {
                if (rollback) rollback();
                alert(xhr.responseJSON?.message || 'Не удалось сохранить настройку');
            },
            complete: unlock
        });
    }
    function toggle(control, path) {
        control.change(function () {
            const enabled = this.checked;
            const rollback = () => control.prop('checked', !enabled);
            if (control !== probes) return save(path, { val: enabled }, rollback);
            const interval = Number(probeInterval.val());
            if (enabled && !valid(interval)) return rollback();
            save(path, { enabled, interval }, rollback, () => probeSave.hide());
        });
    }
    function valid(value) {
        if (Number.isInteger(value) && value >= 1 && value <= 86400) return true;
        alert('Введите целое число от 1 до 86400');
        return false;
    }
    function interval(input, button, path) {
        input.on('input', () => button.removeAttr('hidden').show());
        button.click(() => {
            const val = Number(input.val());
            if (!valid(val)) return;
            save(path, input === probeInterval ? { enabled: true, interval: val } : { val },
                null, () => button.hide());
        });
    }
    toggle(auto, 'isautostartstream');
    toggle(logs, 'isffmpeglogparse');
    toggle(probes, 'inputrefresh');
    interval(logInterval, logSave, 'ffmpeglogparseinterval');
    interval(probeInterval, probeSave, 'inputrefresh');
});
