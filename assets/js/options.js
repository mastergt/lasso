// Управление событиями на страница options.
$(document).ready(function () {
    console.log(`ready`) //.prop('checked', true);
    let isAutostartStreamEl = $('#isAutostartStream');
    // isAutostartStreamEl.prop('checked', true);
    $.ajax({
        url: 'options/isautostartstream',

        success: data => {
            console.log(`success!`)
            let isCheck = false;
            if (data === 'true') isCheck = true;
            isAutostartStreamEl.prop('checked', isCheck);
        }
    });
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
});