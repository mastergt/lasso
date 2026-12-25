(function () {
    'use strict';
    function token() {
        const meta = document.querySelector('meta[name="csrf-token"]');
        return meta ? meta.content : '';
    }
    function unsafe(method) {
        return !['GET', 'HEAD', 'OPTIONS'].includes(String(method).toUpperCase());
    }
    // Покрывает существующие jQuery AJAX-вызовы без передачи токена в URL.
    const open = XMLHttpRequest.prototype.open;
    const send = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url) {
        const target = new URL(url, location.href);
        this.lassoCsrf = target.origin === location.origin && unsafe(method);
        return open.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
        if (this.lassoCsrf) this.setRequestHeader('X-CSRF-Token', token());
        return send.apply(this, arguments);
    };
    document.addEventListener('submit', function (event) {
        const form = event.target;
        if (!(form instanceof HTMLFormElement) || !unsafe(form.method) ||
            new URL(form.action, location.href).origin !== location.origin) return;
        let field = form.querySelector('input[name="_csrf"]');
        if (!field) {
            field = document.createElement('input');
            field.type = 'hidden';
            field.name = '_csrf';
            form.appendChild(field);
        }
        field.value = token();
        // Multipart разбирается после guard, поэтому CSRF передаётся заголовком.
        if (form.id === 'uploadConfigForm') {
            event.preventDefault();
            if (!confirm('Заменить конфигурацию, включая пользователей? Активные потоки из файла будут запущены.')) return;
            const submit = form.querySelector('[type="submit"]');
            if (submit) submit.disabled = true;
            fetch(form.action, {
                method: 'POST', credentials: 'same-origin',
                headers: { 'X-CSRF-Token': token() }, body: new FormData(form)
            }).then(async function (response) {
                const result = await response.json();
                if (!response.ok || !result.isSuccess) throw new Error(result.message || 'Конфигурация не сохранена');
                alert('Конфигурация применена. Резервная копия сохранена на сервере. При смене учётных данных потребуется войти заново.');
                location.assign('/options');
            }).catch(function (error) {
                alert(error.message || 'Ошибка загрузки конфигурации');
            }).finally(function () {
                if (submit) submit.disabled = false;
            });
        }
    });
}());
