let globalInputsIndex = 0;
$(document).ready(function () {
    let inputs = [];
    try {
        inputs = $.parseJSON($('#inputsRawId').val())
    } catch (error) {

    }
    inputs.forEach(el => {
        addEmptyInput(el)
    })
    addEmptyInput({}, true)
    recalculateInputNumbers();
});

$('button[name="inputDel"]').click(buttonClickInputDel)
function buttonClickInputDel() {
    let motherElCount = $(this).parent().parent().children().length;
    if (motherElCount > 1) {
        $(this).parent().remove()
        recalculateInputNumbers();
    }
}
$('button[name="inputUp"]').click(buttonClickUp)
function buttonClickUp() {
    let beforeEl = $(this).parent().prev();
    let currentEl = $(this).parent()
    currentEl.insertBefore(beforeEl);
    recalculateInputNumbers();
}
$('button[name="inputDown"]').click(buttonClickDown)
function buttonClickDown() {
    let after = $(this).parent().next();
    let currentEl = $(this).parent()
    currentEl.insertAfter(after);
    recalculateInputNumbers();
}
function recalculateInputNumbers() {
    let i = 1;
    $("#inputsId").find('span').each(function () {
        $(this).text(i)
        i++;
    });
    let j = 1;
    $("#inputsId").find('input').each(function () {

        if ($(this).is(":hidden")) {
            $(this).val(j)
            j++
        }

    });
    return j;
}
function switchInputUriStatus() {
    let input = $(this).parent().parent().find("input")
    if ($(this).is(":checked")) {
        $(input[1]).prop('readonly', false)
    } else {
        $(input[1]).prop('readonly', true)
    }
}

function addEmptyInput(inputData, isEmpty = false) {

    let uriInput = $('<input>').attr({ type: 'text', name: `inputs[${globalInputsIndex}][uri]`, placeholder: "Адрес источника", 'aria-label':'Адрес источника' }).addClass("form-control").on('keyup', inputChangeText).val(inputData.uri)
    let checkBoxHtml = $('<input>').attr({ type: 'checkbox', name: `inputs[${globalInputsIndex}][isActive]`, 'aria-label': 'Использовать источник' }).addClass("form-check-input mt-0").change(switchInputUriStatus)
    if (inputData.isActive || isEmpty) checkBoxHtml.prop('checked', true);
    else {
        if (!isEmpty) uriInput.prop('readonly', true);
    }

    let el = $('<div></div>').addClass('input-group')
        .append(
            $('<span></span>').addClass("input-group-text").html(globalInputsIndex),
            $('<input>').attr({ type: 'hidden', name: `inputs[${globalInputsIndex}][priority]` }),
            uriInput,
            $('<div>').addClass('input-group-text').attr('title','Использовать источник').append(
                checkBoxHtml
            ),
            $('<button>').attr({ type: 'button', name: 'inputUp', title:'Повысить приоритет', 'aria-label':'Повысить приоритет' }).addClass("btn btn-outline-secondary").html("&#8593;").click(buttonClickUp),
            $('<button>').attr({ type: 'button', name: 'inputDown', title:'Понизить приоритет', 'aria-label':'Понизить приоритет' }).addClass("btn btn-outline-secondary").html("&#8595;").click(buttonClickDown),
            $('<button>').attr({ type: 'button', name: 'inputDel', title:'Удалить источник', 'aria-label':'Удалить источник' }).addClass("btn btn-outline-danger").html(
                `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor"
                                        class="bi bi-trash" viewBox="0 0 16 16">
                                        <path
                                            d="M5.5 5.5A.5.5 0 0 1 6 6v6a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5m2.5 0a.5.5 0 0 1 .5.5v6a.5.5 0 0 1-1 0V6a.5.5 0 0 1 .5-.5m3 .5a.5.5 0 0 0-1 0v6a.5.5 0 0 0 1 0z" />
                                        <path
                                            d="M14.5 3a1 1 0 0 1-1 1H13v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V4h-.5a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1H6a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1h3.5a1 1 0 0 1 1 1zM4.118 4 4 4.059V13a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1V4.059L11.882 4zM2.5 3h11V2h-11z" />
                                    </svg>`
            ).click(buttonClickInputDel));
    $("#inputsId").append(el)
    globalInputsIndex++
}
$('input[name="input"]').on('input', inputChangeText);

function inputChangeText() {
    let motherEl = $(this).parent();
    let rootEl = $(motherEl).parent();
    let lastRootEl = $(rootEl).children().last();
    if (lastRootEl.is(motherEl)) {
        addEmptyInput({}, true)
        recalculateInputNumbers()
    }
}
