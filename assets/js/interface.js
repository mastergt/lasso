(() => {
  window.httpBases = ({ mode, host, host6, port, publicUrl, families }) => {
    if (publicUrl) return [publicUrl];
    const hosts = [];
    if (mode !== 'ipv6' && (!families || families.includes('ipv4')) && !(host === '0.0.0.0' && location.hostname.includes(':')))
      hosts.push(host === '0.0.0.0' ? location.hostname : host);
    if (mode !== 'ipv4' && host6 && (!families || families.includes('ipv6')) && !(host6 === '::' && /^[\d.]+$/.test(location.hostname)))
      hosts.push(host6 === '::' ? location.hostname : `[${host6}]`);
    return [...new Set(hosts)].map(address => `http://${address}:${port}`);
  };
  const root = document.documentElement;
  const preference = matchMedia('(prefers-color-scheme: dark)');
  const key = 'lasso.theme';
  let manual;
  try {
    manual = localStorage.getItem(key);
  } catch {
    /* временная тема */
  }
  function apply() {
    const dark = manual ? manual === 'dark' : preference.matches;
    root.dataset.theme = dark ? 'dark' : 'light';
    const button = document.querySelector('.theme-toggle');
    if (button) {
      button.title = dark ? 'Включить светлую тему' : 'Включить тёмную тему';
      button.setAttribute('aria-label', button.title);
    }
  }
  apply();
  preference.addEventListener('change', apply);
  window.addEventListener('storage', (event) => {
    if (event.key === key) {
      manual = event.newValue;
      apply();
    }
  });
  document.addEventListener('DOMContentLoaded', () => {
    apply();
    document.querySelector('.theme-toggle')?.addEventListener('click', () => {
      manual = root.dataset.theme === 'dark' ? 'light' : 'dark';
      try {
        localStorage.setItem(key, manual);
      } catch {
        /* недоступно */
      }
      apply();
    });
    const title = document.querySelector('main h1')?.textContent.trim();
    if (title) document.title = `${title} · Lasso`;
    const section = location.pathname.startsWith('/streams/')
      ? '/'
      : '/' + location.pathname.split('/')[1];
    document.querySelectorAll('.sidebar a').forEach((link) => {
      if (link.pathname === section) link.setAttribute('aria-current', 'page');
    });
    const menu = document.getElementById('sidebarMenu');
    if (menu) {
      const close = () => window.bootstrap?.Collapse.getInstance(menu)?.hide();
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && menu.classList.contains('show')) {
          close();
          document.querySelector('.menu-toggle').focus();
        }
      });
      document.addEventListener('click', (e) => {
        if (!e.target.closest('#sidebarMenu,.menu-toggle')) close();
      });
    }
    // На узких экранах у каждой строки появляются подписи столбцов.
    document.querySelectorAll('table:not(#mainTable)').forEach((table) => {
      const headers = Array.from(table.tHead?.rows[0]?.cells || [], (cell) =>
        cell.textContent.trim(),
      );
      const label = (row) =>
        Array.from(row.cells).forEach((cell, i) => {
          if (headers[i]) cell.dataset.label = headers[i];
        });
      for (const body of table.tBodies) {
        Array.from(body.rows).forEach(label);
        new MutationObserver((records) =>
          records.forEach((record) =>
            record.addedNodes.forEach((node) => {
              if (node.cells) label(node);
            }),
          ),
        ).observe(body, { childList: true });
      }
    });
  });
})();
