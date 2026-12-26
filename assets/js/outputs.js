(() => {
    const el = id => document.getElementById(id);
    document.addEventListener('click', async event => {
        const button = event.target.closest('[data-copy]');
        if (!button) return;
        const address = el(button.dataset.copy).value;
        try {
            await navigator.clipboard.writeText(address);
            button.textContent = 'Скопировано';
            setTimeout(() => { button.textContent = 'Копировать'; }, 1500);
        } catch { window.prompt('Скопируйте адрес канала', address); }
    });

    const form = el('channelFormOutputs');
    if (form) {
        const udp = el('udpEnabled'), http = el('httpEnabled');
        const uri = el('outputId'), path = el('httpPath'), preview = el('httpUri');
        const number = el('numberId'), warning = el('restartOutputs');
        const [base, other] = window.httpBases(preview.dataset);
        el('preview6').hidden = !other;
        const selection = () => JSON.stringify([udp.checked && uri.value, http.checked && path.value]);
        const original = selection();
        function refresh() {
            // readonly сохраняет адрес в POST даже при выключенном выходе.
            uri.readOnly = !udp.checked;
            uri.required = udp.checked;
            path.readOnly = !http.checked;
            const missing = !udp.checked && !http.checked;
            el('noOutput').hidden = !missing;
            udp.setCustomValidity(missing ? 'Выберите хотя бы один выход' : '');
            path.placeholder = `/live/${number.value || 'номер'}`;
            let route = path.value || (number.value ? path.placeholder : '');
            path.setCustomValidity('');
            if (route) {
                try {
                    if (!/^\/(?!\/)/.test(route) || /[?#\\\p{Cc}]/u.test(route) ||
                        route.split('/').map(decodeURIComponent).some(part => part === '.' || part === '..' || /[/\\\p{Cc}]/u.test(part)))
                        throw new URIError();
                    route = new URL(location.origin + route.replaceAll(' ', '%20')).pathname;
                } catch {
                    route = '';
                    path.setCustomValidity('Укажите путь от / без параметров, фрагмента и переходов между каталогами.');
                }
            }
            preview.value = base && route ? base + route : '';
            if (!base) preview.placeholder = 'Укажите публичный адрес сервера';
            if (other) el('httpUri6').value = preview.value ? other + route : '';
            form.querySelectorAll('[data-copy]').forEach(b=>b.disabled = !http.checked || !preview.value || !path.validity.valid);
            if (warning) warning.hidden = original === selection();
        }
        form.addEventListener('input', refresh);
        number.addEventListener('input', refresh);
        refresh();
    }

    const panel = el('channelOutputs');
    if (!panel) return;
    const url = `/streams/${panel.dataset.number}/outputs`;
    const result = el('dnsResult');
    let resolving = false;
    document.addEventListener('click', async event => {
        if (event.target.id !== 'outputDns' || !result || resolving) return;
        const output = el('outputUri').value;
        resolving = true;
        result.hidden = false;
        result.textContent = 'Проверка DNS…';
        try {
            const response = await fetch(`/streams/${panel.dataset.number}/output-dns`, {
                method:'POST', headers:{'X-CSRF-Token':document.querySelector('meta[name=csrf-token]').content},
                signal: AbortSignal.timeout(6000)
            });
            const data = await response.json();
            result.textContent = response.ok
                ? `${data.host}: ${data.addresses.join(', ')} · Ответ сервера на ${window.lassoTime(Date.now(), true)}. Адрес действующего соединения может отличаться.`
                : data.message || 'Ошибка DNS';
        } catch { result.textContent = 'Не удалось проверить DNS.'; }
        finally {
            resolving = false;
            if (el('outputUri')?.value !== output) result.hidden = true;
        }
    });
    let loading = false;
    setInterval(async () => {
        if (document.hidden || loading) return;
        loading = true;
        try {
            const response = await fetch(url, {redirect:'error'});
            if (!response.ok) throw new Error();
            const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
            const next = doc.getElementById('channelOutputs');
            if (!next) throw new Error();
            if (result && next.querySelector('#outputUri')?.value !== el('outputUri')?.value) result.hidden = true;
            if (!next.isEqualNode(el('channelOutputs'))) el('channelOutputs').replaceWith(next);
            el('outputError').hidden = true;
        } catch { el('outputError').hidden = false; }
        finally { loading = false; }
    }, 3000);
})();
