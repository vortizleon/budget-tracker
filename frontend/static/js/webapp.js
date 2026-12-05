// ============================================================================
// Browser-only build (web/build.py): the backend runs in a Web Worker (web/worker.js) on
// WebAssembly, so this file stands in for the server. Loaded first in <head>, only in that
// build: it routes fetch('/api/...') to the worker, shows a loading screen while Python
// starts, keeps the app to one tab (two tabs would overwrite each other's saved data),
// and adds backup download / restore, since the data lives only in this browser.
// ============================================================================
(function () {
    'use strict';

    const BASE = window.APP_BASE || '/';
    document.documentElement.classList.add('browser-only');
    // i18n.js loads after this file: look _t up when the text is shown.
    const _t = (s) => (window._t ? window._t(s) : s);
    const realFetch = window.fetch.bind(window);
    const pending = new Map();
    let nextId = 1;
    let worker = null;
    let markReady;
    const ready = new Promise((resolve) => { markReady = resolve; });

    const STEPS = {
        python: 'Downloading the app (first visit only)…',
        data: 'Opening the saved data…',
        packages: 'Preparing the app…',
        app: 'Starting…',
    };
    let overlayText = STEPS.python;

    function call(message, transfer = []) {
        const id = nextId++;
        return new Promise((resolve) => {
            pending.set(id, resolve);
            worker.postMessage({ ...message, id }, transfer);
        });
    }

    function onWorkerMessage({ data }) {
        if (data.type === 'progress') {
            setOverlay(STEPS[data.step] || overlayText);
        } else if (data.type === 'stale') {
            refreshAndReload(data);
        } else if (data.type === 'ready') {
            try { sessionStorage.removeItem(REFRESHED_KEY); } catch (error) { /* ignore */ }
            markReady();
            hideOverlay();
        } else if (data.type === 'fatal') {
            console.error('Browser app failed to start:', data.error);
            setOverlay("Couldn't start the app. Check the internet connection and reload the page.", true);
        } else if (data.type === 'save-error') {
            console.error('Saving to IndexedDB failed:', data.error);
            if (window.showNotification) showNotification(_t("Couldn't save the data in this browser."), 'error');
        } else if (pending.has(data.id)) {
            pending.get(data.id)(data);
            pending.delete(data.id);
        }
    }

    // Right after a deploy the browser may still hold the previous version's files (GitHub
    // Pages lets it keep them 10 minutes): the worker notices its build differs from the
    // deployed manifest. Re-download this page's own files into the cache and reload, once
    // per tab session - if that didn't help, show the error instead of looping.
    const REFRESHED_KEY = 'webapp-refreshed';
    async function refreshAndReload(data) {
        console.warn(`Cached app ${data.build}, deployed ${data.deployed}: refreshing`);
        let tried = false;
        try { tried = sessionStorage.getItem(REFRESHED_KEY) === data.deployed; } catch (error) { /* ignore */ }
        if (tried) {
            setOverlay("Couldn't start the app. Check the internet connection and reload the page.", true);
            return;
        }
        try { sessionStorage.setItem(REFRESHED_KEY, data.deployed); } catch (error) { /* ignore */ }
        setOverlay('Updating to the latest version…');
        if (worker) worker.terminate();
        const own = [location.href, `${BASE}web/worker.js`,
            ...[...document.querySelectorAll('script[src], link[rel="stylesheet"][href]')].map((el) => el.src || el.href)]
            .filter((url) => new URL(url, location.href).origin === location.origin);
        await Promise.all(own.map((url) => realFetch(url, { cache: 'reload' }).catch(() => {})));
        location.reload();
    }

    // The app calls fetch('/api/...') as it would against the local server.
    window.fetch = async function (input, init) {
        const request = new Request(input, init);
        const url = new URL(request.url);
        const isApi = url.origin === location.origin && (url.pathname.startsWith('/api/') || url.pathname === '/health');
        if (!isApi) return realFetch(input, init);
        await ready;
        const body = ['GET', 'HEAD'].includes(request.method) ? null : new Uint8Array(await request.arrayBuffer());
        const reply = await call({
            type: 'request', method: request.method, path: url.pathname,
            query: url.search.slice(1), headers: [...request.headers], body,
        }, body ? [body.buffer] : []);
        const empty = [204, 304].includes(reply.status);
        return new Response(empty ? null : reply.body, { status: reply.status, headers: reply.headers });
    };

    // --- Loading screen ------------------------------------------------------
    let overlay = null;
    function setOverlay(text, isError = false) {
        overlayText = text;
        if (!overlay) return;
        overlay.querySelector('p').textContent = _t(text);
        overlay.classList.toggle('webapp-error', isError);
        overlay.hidden = false;
    }
    function hideOverlay() { if (overlay) overlay.hidden = true; }

    // --- Backup / restore bar ------------------------------------------------
    async function downloadBackup() {
        const { bytes } = await call({ type: 'backup' });
        const link = document.createElement('a');
        link.href = URL.createObjectURL(new Blob([bytes], { type: 'application/vnd.sqlite3' }));
        link.download = `budget-tracker-${new Date().toISOString().slice(0, 10)}.db`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(link.href), 10000);
    }

    async function restoreBackup(file) {
        if (!file) return;
        if (!confirm(_t("Restoring replaces all the data in this browser with the backup's. Continue?"))) return;
        const buffer = await file.arrayBuffer();
        const { ok } = await call({ type: 'restore', bytes: buffer }, [buffer]);
        if (!ok) {
            if (window.showNotification) showNotification(_t("That file isn't a backup of this app."), 'error');
            return;
        }
        location.reload();
    }

    // --- Password gate (only when the build set one) -------------------------
    // Not security: the hash is in this page and the code is public. It keeps casual
    // visitors out while the app is being tested; nobody's data is on the site anyway.
    const PASSWORD_SALT = 'budget-tracker-web:';      // same prefix in web/build.py
    const PASSWORD_KEY = 'webapp-password';

    async function sha256(text) {
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
        return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    }

    function buildGate() {
        const expected = window.APP_PASSWORD_SHA256;
        if (!expected || localStorage.getItem(PASSWORD_KEY) === expected) return;
        const gate = document.createElement('div');
        gate.className = 'webapp-overlay webapp-gate';
        gate.innerHTML = `
            <p></p>
            <form>
                <input type="password" autocomplete="current-password" required>
                <button type="submit" class="btn btn-primary"></button>
            </form>
            <p class="webapp-gate-error" hidden></p>`;
        gate.querySelector('p').textContent = _t('This app is private for now. Enter the password.');
        gate.querySelector('input').placeholder = _t('Password');
        gate.querySelector('button').textContent = _t('Open the app');
        const error = gate.querySelector('.webapp-gate-error');
        error.textContent = _t('Wrong password');
        gate.querySelector('form').addEventListener('submit', async (event) => {
            event.preventDefault();
            const input = gate.querySelector('input');
            if (await sha256(PASSWORD_SALT + input.value) === expected) {
                localStorage.setItem(PASSWORD_KEY, expected);
                gate.remove();
            } else {
                error.hidden = false;
                input.select();
            }
        });
        document.body.appendChild(gate);
        gate.querySelector('input').focus();
    }

    function buildUi() {
        const style = document.createElement('style');
        style.textContent = `
            .webapp-overlay { position: fixed; inset: 0; z-index: 10000; display: flex; flex-direction: column;
                align-items: center; justify-content: center; gap: 1rem; background: var(--bg-primary, #fff);
                color: var(--text-primary, #111); font: 16px system-ui, sans-serif; text-align: center; padding: 1rem; }
            html.browser-only [data-needs-gmail] { display: none !important; }
            .webapp-overlay[hidden] { display: none; }
            .webapp-spinner { width: 36px; height: 36px; border: 4px solid #8884; border-top-color: #2563eb;
                border-radius: 50%; animation: webapp-spin 1s linear infinite; }
            .webapp-error .webapp-spinner { display: none; }
            .webapp-error p { color: #dc2626; }
            .webapp-gate { z-index: 10001; }
            .webapp-gate form { display: flex; gap: .5rem; }
            .webapp-gate input { font: inherit; padding: .45rem .7rem; border: 1px solid #8886; border-radius: 8px;
                background: transparent; color: inherit; }
            .webapp-gate-error { color: #dc2626; }
            @keyframes webapp-spin { to { transform: rotate(360deg); } }
            .webapp-bar { position: fixed; right: 12px; bottom: 12px; z-index: 900; display: flex; gap: .5rem;
                align-items: center; flex-wrap: wrap; justify-content: flex-end; max-width: calc(100vw - 24px);
                padding: .4rem .6rem; border-radius: 10px; font: 12px system-ui, sans-serif;
                background: var(--bg-secondary, #f3f4f6); color: var(--text-secondary, #444);
                box-shadow: 0 2px 8px #0002; }
            .webapp-bar button { font: inherit; cursor: pointer; border: 1px solid #8886; border-radius: 6px;
                padding: .2rem .5rem; background: transparent; color: inherit; }`;
        document.head.appendChild(style);

        overlay = document.createElement('div');
        overlay.className = 'webapp-overlay';
        overlay.innerHTML = '<div class="webapp-spinner"></div><p></p>';
        document.body.appendChild(overlay);
        setOverlay(overlayText, overlay.classList.contains('webapp-error'));

        const bar = document.createElement('div');
        bar.className = 'webapp-bar';
        const note = document.createElement('span');
        note.textContent = _t('Browser version: the data stays in this browser only.');
        const save = document.createElement('button');
        save.textContent = _t('Download backup');
        save.addEventListener('click', () => downloadBackup());
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.db,application/vnd.sqlite3,application/octet-stream';
        input.hidden = true;
        input.addEventListener('change', () => { restoreBackup(input.files[0]); input.value = ''; });
        const load = document.createElement('button');
        load.textContent = _t('Restore backup');
        load.addEventListener('click', () => input.click());
        bar.append(note, save, load, input);
        document.body.appendChild(bar);
        buildGate();
    }

    function start() {
        worker = new Worker(`${BASE}web/worker.js`, { type: 'module' });
        worker.onmessage = onWorkerMessage;
        worker.onerror = () => setOverlay("Couldn't start the app. Check the internet connection and reload the page.", true);
        // Ask the browser not to clear this site's storage when space runs low.
        if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    }

    // One tab at a time: each tab would keep its own copy of the database in memory and the
    // last one to save would erase the other's changes.
    if (navigator.locks) {
        navigator.locks.request('budget-tracker-web', { ifAvailable: true }, (lock) => {
            if (!lock) {
                overlayText = 'The app is already open in another tab. Close it there and reload this one.';
                whenDom(() => setOverlay(overlayText, true));
                return undefined;
            }
            start();
            return new Promise(() => {});      // held until the tab closes
        });
    } else {
        start();
    }

    function whenDom(fn) {
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fn);
        else fn();
    }
    whenDom(buildUi);
    window.addEventListener('pagehide', () => { if (worker) worker.postMessage({ type: 'flush', id: 0 }); });
})();
