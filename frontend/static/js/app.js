// ============================================================================
// Main Application Logic
// ============================================================================

// Global state
let currentView = 'dashboard';
let currentCard = null;
let currentCategory = null;
let currentFilters = {};
let currentPage = 0;
const TRANSACTIONS_PAGE_SIZE = 50;
let allCategories = [];
let allCards = [];

// ============================================================================
// Initialization
// ============================================================================

// ============================================================================
// Line icons (same style as the sidebar's): ICONS.trash etc. are inline SVG strings.
// ============================================================================
const ICONS = (() => {
    const svg = (body) => `<svg class="ui-icon" viewBox="0 0 24 24" aria-hidden="true">${body}</svg>`;
    return {
        trash: svg('<path d="M3 6h18"/><path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/>'),
        edit: svg('<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z"/>'),
        calendar: svg('<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>'),
        plan: svg('<path d="M3 3v18h18"/><path d="M7 8l4 4 3-3 6 6"/><path d="M20 11v4h-4"/>'),
        eye: svg('<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>'),
        eyeOff: svg('<path d="M17.94 17.94A10.07 10.07 0 0 1 12 19c-6.5 0-10-7-10-7a18.4 18.4 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c6.5 0 10 7 10 7a18.5 18.5 0 0 1-2.16 3.19"/><path d="M14.12 14.12a3 3 0 1 1-4.24-4.24"/><path d="M1 1l22 22"/>'),
        close: svg('<path d="M18 6 6 18M6 6l12 12"/>'),
        card: svg('<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20M6 15h4"/>'),
    };
})();

document.addEventListener('DOMContentLoaded', () => {
    initializeApp();
});

// Everything JS builds (views, charts, tooltips) is translated when it is rendered, so a
// language change just re-renders the current view. (Not named "languagechange": browsers
// fire a native event with that name when the preferred languages change.)
// Browser tab title: Spanish "Planeador financiero", English "Budget Tracker".
function updateDocumentTitle() {
    document.title = I18N.lang() === 'es' ? 'Planeador financiero' : 'Budget Tracker';
}
updateDocumentTitle();

window.addEventListener('i18n:change', () => {
    updateDocumentTitle();
    closeModal();   // modal titles/labels are set when a modal opens
    updateThemeToggleIcon(document.documentElement.getAttribute('data-theme') === 'dark');
    setPrivacyMode(document.body.classList.contains('privacy-mode'));
    showView(currentView, { push: false });
});

async function initializeApp() {
    setupNavigation();
    initTheme();
    initPrivacyMode();
    // Views render category/card dropdowns from this data - wait for it, or a direct
    // load of /transactions shows every row as "Uncategorized / No card".
    await loadInitialData();
    showView(viewFromPath(), { push: false });
    startGmailWatch();
}

// ============================================================================
// Gmail token watch - warn as soon as the stored login stops working, instead
// of the user finding out when a sync fails.
// ============================================================================

const GMAIL_CHECK_MS = 30 * 60 * 1000;
let lastGmailCheck = 0;

function startGmailWatch() {
    if (BROWSER_ONLY) return;
    checkGmailStatus();
    setInterval(checkGmailStatus, GMAIL_CHECK_MS);
    // Coming back to the tab after a while is when a dead token matters most.
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden && Date.now() - lastGmailCheck > 5 * 60 * 1000) checkGmailStatus();
    });
}

async function checkGmailStatus() {
    lastGmailCheck = Date.now();
    try {
        const { status } = await API.Sync.getGmailStatus();
        setGmailBanner(status === 'needs_login');
    } catch (error) {
        console.error('Gmail status check failed:', error);   // server down etc. - say nothing
    }
}

function setGmailBanner(show) {
    let banner = document.getElementById('gmail-banner');
    if (!show) {
        if (banner) banner.remove();
        return;
    }
    if (banner) return;
    banner = document.createElement('div');
    banner.id = 'gmail-banner';
    banner.className = 'gmail-banner';
    banner.innerHTML = '<span class="gmail-banner-text"></span><button class="btn btn-primary" id="btn-gmail-banner"></button>';
    banner.querySelector('.gmail-banner-text').textContent = _t('Your Gmail login expired, so new transactions are not syncing.');
    const btn = banner.querySelector('button');
    btn.textContent = _t('Log in to Gmail');
    btn.addEventListener('click', reconnectFromBanner);
    document.querySelector('.main-content').prepend(banner);
}

async function reconnectFromBanner() {
    const btn = document.getElementById('btn-gmail-banner');
    btn.disabled = true;
    setLabel(btn, _t('Waiting for login...'));
    try {
        showNotification(_t('A Google login is opening in your browser...'), 'info');
        const result = await API.Sync.triggerSync();
        reportSyncResult(result);
        setGmailBanner(false);
        await showView(currentView);
    } catch (error) {
        console.error('Gmail login failed:', error);
        showNotification(_t('Sync failed: {error}', { error: _t(error.message) }), 'error');
        btn.disabled = false;
        setLabel(btn, _t('Log in to Gmail'));
    }
}

// ============================================================================
// URL routing - each view lives at its own path (/budgets, /analytics, ...)
// so a reload stays put. Keep VIEWS in sync with SPA_VIEWS in api.py.
// ============================================================================

// Where the app lives: "/" when served by the local server; the browser-only build
// (web/build.py) serves it from a folder, e.g. "/budget-tracker/" on GitHub Pages.
const APP_BASE = window.APP_BASE || '/';
// That build has no Gmail (webapp.js marks <html>; CSS hides [data-needs-gmail] there).
const BROWSER_ONLY = document.documentElement.classList.contains('browser-only');

const VIEWS = ['dashboard', 'budgets', 'transactions', 'analytics', 'forecast', 'advice', 'categories', 'cards', 'debt', 'installments', 'settings'];

function viewFromPath() {
    let path = window.location.pathname;
    if (path.startsWith(APP_BASE)) path = path.slice(APP_BASE.length);
    const name = path.replace(/^\/+|\/+$/g, '');
    // The demo filter hides the Debt section, so its URL lands on the dashboard.
    if (name === 'debt' && document.documentElement.dataset.demo === 'nodebt') return 'dashboard';
    return VIEWS.includes(name) ? name : 'dashboard';
}

function pathForView(viewName) {
    return viewName === 'dashboard' ? APP_BASE : `${APP_BASE}${viewName}`;
}

window.addEventListener('popstate', () => showView(viewFromPath(), { push: false }));

// ============================================================================
// Theme (dark/light mode)
// ============================================================================

function initTheme() {
    // The inline <script> in <head> already applied the right data-theme
    // attribute before first paint (to avoid a flash) - this just syncs the
    // toggle button's icon to match.
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    updateThemeToggleIcon(isDark);
}

function toggleTheme() {
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    const next = !isDark;

    if (next) {
        document.documentElement.setAttribute('data-theme', 'dark');
    } else {
        document.documentElement.removeAttribute('data-theme');
    }
    updateThemeToggleIcon(next);

    try {
        localStorage.setItem('theme', next ? 'dark' : 'light');
    } catch (error) {
        // Ignore - just won't persist across reloads.
    }

    // Charts bake their colors in at render time, so they need a fresh
    // render to pick up the new theme - everything else is pure CSS.
    if (currentView === 'analytics') {
        loadAnalytics(currentAnalyticsFilters);
    }
}

function updateThemeToggleIcon(isDark) {
    document.getElementById('theme-icon-moon').classList.toggle('theme-icon-off', isDark);
    document.getElementById('theme-icon-sun').classList.toggle('theme-icon-off', !isDark);

    const btn = document.getElementById('theme-toggle');
    btn.title = isDark ? _t('Switch to light mode') : _t('Switch to dark mode');
}

// ============================================================================
// Privacy Mode (hide/show money amounts)
// ============================================================================

function initPrivacyMode() {
    let hidden = false;
    try {
        hidden = localStorage.getItem('privacyMode') === 'true';
    } catch (error) {
        // localStorage can be unavailable (private browsing, etc.) - default to shown.
    }
    setPrivacyMode(hidden);
}

function togglePrivacyMode() {
    setPrivacyMode(!document.body.classList.contains('privacy-mode'));
}

function setPrivacyMode(hidden) {
    document.body.classList.toggle('privacy-mode', hidden);

    const btn = document.getElementById('privacy-toggle');
    btn.innerHTML = hidden ? ICONS.eyeOff : ICONS.eye;
    btn.classList.toggle('active', hidden);
    btn.title = hidden ? _t('Show amounts') : _t('Hide amounts');

    try {
        localStorage.setItem('privacyMode', hidden);
    } catch (error) {
        // Ignore - just won't persist across reloads.
    }
}

/**
 * Load initial data needed across the app
 */
// "No category" is the empty option of every dropdown; an old "Uncategorized" category
// (from before) would show it twice.
function withoutFallbackCategory(categories) {
    return categories.filter(c => c.name !== 'Uncategorized');
}

async function loadInitialData() {
    try {
        [allCategories, allCards] = await Promise.all([
            API.Categories.getAll().then(withoutFallbackCategory),
            API.Cards.getAll(),
        ]);
    } catch (error) {
        console.error('Failed to load initial data:', error);
    }
}

// ============================================================================
// Navigation
// ============================================================================

function setupNavigation() {
    const navLinks = document.querySelectorAll('.nav-link');
    navLinks.forEach(link => {
        link.addEventListener('click', (e) => {
            // Let cmd/ctrl/middle-click open the view in a new tab.
            if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
            e.preventDefault();
            const view = link.getAttribute('data-view');
            closeMobileNav();
            showView(view);
        });
    });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && document.body.classList.contains('nav-open')) closeMobileNav();
    });
    // Rotating a phone / widening the window past the drawer breakpoint closes the drawer.
    window.matchMedia('(min-width: 769px)').addEventListener('change', (e) => { if (e.matches) closeMobileNav(); });
    window.addEventListener('i18n:change', updateMobileTopbarTitle);
}

// Phone widths: the sidebar is a drawer opened from the top bar's menu button.
function setMobileNav(open) {
    document.body.classList.toggle('nav-open', open);
    const button = document.getElementById('mobile-menu-btn');
    if (button) {
        button.setAttribute('aria-expanded', String(open));
        button.setAttribute('aria-label', open ? _t('Close menu') : _t('Open menu'));
    }
}

function toggleMobileNav() {
    setMobileNav(!document.body.classList.contains('nav-open'));
}

function closeMobileNav() {
    setMobileNav(false);
}

// The top bar shows the current section's name (the sidebar link's text).
function updateMobileTopbarTitle() {
    const title = document.getElementById('mobile-topbar-title');
    const active = document.querySelector('.nav-link.active .nav-text');
    if (title) title.textContent = active ? active.textContent : '';
}

async function showView(viewName, { push = true } = {}) {
    if (push && window.location.pathname !== pathForView(viewName)) {
        history.pushState({ view: viewName }, '', pathForView(viewName));
    }

    // Hide all views
    document.querySelectorAll('.view').forEach(view => {
        view.classList.remove('active');
    });

    // Show selected view
    const view = document.getElementById(`view-${viewName}`);
    if (view) {
        view.classList.add('active');
    }

    // Update navigation active state
    document.querySelectorAll('.nav-link').forEach(link => {
        link.classList.remove('active');
    });
    // Payments & plan and Tasa Cero are tabs of Cards, so Cards stays lit in the sidebar.
    const navView = ['debt', 'installments'].includes(viewName) ? 'cards' : viewName;
    const activeLink = document.querySelector(`.nav-link[data-view="${navView}"]`);
    if (activeLink) {
        activeLink.classList.add('active');
    }
    updateMobileTopbarTitle();

    currentView = viewName;

    // Load view-specific data
    switch (viewName) {
        case 'dashboard':
            await loadDashboard();
            break;
        case 'budgets':
            await loadBudgets();
            break;
        case 'cards':
            await loadCards();
            break;
        case 'debt':
            await loadDebt();
            break;
        case 'installments':
            await loadInstallmentsView();
            break;
        case 'transactions':
            populateTransactionFilterOptions();
            await setTransactionsTab(transactionsTab);
            break;
        case 'analytics':
            // Default to the current month the first time; afterwards keep whatever range was picked.
            if (analyticsRangeInitialized) await loadAnalytics(currentAnalyticsFilters);
            else await setAnalyticsPreset('30d');
            break;
        case 'forecast':
            await loadMonthForecast();
            break;
        case 'advice':
            await loadAdvice();
            break;
        case 'categories':
            await loadCategories();
            break;
        case 'settings':
            await loadSettings();
            break;
    }
}

// ============================================================================
// Dashboard View
// ============================================================================

async function loadDashboard() {
    const now = new Date();
    const dateLabel = now.toLocaleDateString(I18N.locale(), { weekday: 'long', day: 'numeric', month: 'long' });
    document.getElementById('home-date').textContent = dateLabel.charAt(0).toUpperCase() + dateLabel.slice(1);

    // Each source is optional: a missing budget or forecast just leaves its figure blank.
    const [summary, overview, forecast] = await Promise.all([
        API.Analytics.getDashboardSummary().catch(() => null),
        API.Budgets.getOverview(formatDateForInput(now).slice(0, 7)).catch(() => null),
        API.Analytics.getMonthForecast().catch(() => null),
    ]);
    if (!summary) showNotification(_t('Failed to load dashboard data'), 'error');

    const setText = (id, text) => { document.getElementById(id).textContent = text; };
    const signed = (v) => `${v < 0 ? '-' : ''}${formatCurrency(v, 'CRC')}`;

    // Spent this month
    // No data at all reads as an invitation, not a "₡0.00".
    const spentEl = document.getElementById('home-spent-crc');
    const hasData = !!summary && summary.total_transactions > 0;
    let spentNothing = false;
    if (summary) {
        const crc = parseFloat(summary.this_month_spent_crc) || 0;
        const usd = parseFloat(summary.this_month_spent_usd) || 0;
        // Only an empty app gets text; with history, ₡0 this month is a real (good) number.
        spentNothing = !hasData;
        if (spentNothing) {
            spentEl.textContent = _t('Nothing here yet');
            setText('home-spent-usd', _t('Upload a statement or add a purchase to get started'));
        } else {
            spentEl.textContent = formatCurrency(crc, 'CRC');
            setText('home-spent-usd', usd > 0 ? `+ ${formatCurrency(usd, 'USD')}`
                : crc === 0 ? _t('No purchases so far this month') : '');
        }
    }
    spentEl.classList.toggle('pulse-empty', spentNothing);
    document.getElementById('home-spent-usd').classList.toggle('money-value', !spentNothing);

    // Left to spend - same formula as the Budgets view.
    const leftEl = document.getElementById('home-left');
    let left = null;
    if (overview && parseFloat(overview.income_base) > 0) {
        left = parseFloat(overview.income_base) - parseFloat(overview.total_spent)
            - parseFloat(overview.unbudgeted_spent) - parseFloat(overview.total_debt)
            - (parseFloat(overview.others_to_pay) || 0);
        leftEl.textContent = signed(left);
        const owed = parseFloat(overview.pending_income_crc) || 0;
        setText('home-left-sub', owed > 0
            ? _t('+ {amount} to collect', { amount: formatCurrency(owed, 'CRC') })
            : _t('of {amount} income', { amount: formatCurrency(overview.income_base, 'CRC') }));
    } else {
        leftEl.textContent = '-';
        // Opens the income form right here (same one Budgets uses).
        document.getElementById('home-left-sub').innerHTML =
            `<button type="button" class="link-btn pulse-link" onclick="showIncomeModal()">${escapeHtml(_t('Log a paycheck'))} →</button>`;
    }
    leftEl.classList.toggle('negative', left !== null && left < 0);

    // Month-end projection
    const projEl = document.getElementById('home-projected');
    projEl.classList.toggle('pulse-empty', !!summary && !hasData);
    if (summary && !hasData) {
        // No history at all: a projection would just be ₡0.
        projEl.textContent = _t('Not yet');
        setText('home-projected-sub', _t('Appears once there are purchases'));
    } else if (forecast) {
        projEl.textContent = formatCurrency(forecast.projected_spend, 'CRC');
        const daysLeft = forecast.days_in_month - forecast.days_elapsed;
        setText('home-projected-sub', _t('{n} days left in the month', { n: daysLeft }));
    } else {
        projEl.textContent = '-';
        setText('home-projected-sub', '');
    }

    // Tile hints
    setText('hint-budgets', left !== null
        ? _t('{amount} left this month', { amount: signed(left) }) : _t('Set up your budgets'));
    const projLeft = forecast ? parseFloat(forecast.projected_left) : null;
    setText('hint-forecast', projLeft === null || parseFloat(forecast.income_base) <= 0 ? ''
        : projLeft >= 0 ? _t('On track to save {amount}', { amount: formatCurrency(projLeft, 'CRC') })
        : _t('Heading {amount} over', { amount: formatCurrency(-projLeft, 'CRC') }));
    document.getElementById('hint-forecast').classList.toggle('hint-warn', projLeft !== null && projLeft < 0);
    setText('hint-transactions', summary ? _t('{n} recorded', { n: summary.total_transactions }) : '');
    setText('hint-cards', summary ? _t('{n} active', { n: summary.active_cards }) : '');

    // A to-do line only when something needs attention.
    const todo = document.getElementById('home-todo');
    const pending = summary ? summary.uncategorized_count : 0;
    todo.hidden = !pending;
    if (pending) {
        todo.innerHTML = `<span>${escapeHtml(_t('{n} transactions need a category', { n: pending }))}</span>
            <a href="/transactions" onclick="event.preventDefault(); showUncategorized()">${escapeHtml(_t('Categorize'))} →</a>`;
    }
}

// Home tiles and links navigate like the sidebar (no full page load).
document.addEventListener('click', (e) => {
    const link = e.target.closest('[data-go]');
    if (!link || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    showView(link.dataset.go);
});

// ============================================================================
// Budgets View
// ============================================================================

let currentBudgetOverview = null;

function getBudgetMonth() {
    const input = document.getElementById('budget-month');
    if (!input.value) {
        input.value = formatDateForInput(new Date()).slice(0, 7);
    }
    return input.value;
}

async function loadBudgets() {
    try {
        const overview = await API.Budgets.getOverview(getBudgetMonth());
        currentBudgetOverview = overview;
        renderBudgetSummary(overview);
        renderIncomeEntries(overview);
        renderBudgetLines(overview);
    } catch (error) {
        console.error('Failed to load budgets:', error);
        document.getElementById('budget-lines').innerHTML =
            `<p class="empty-state-text">${_t('Failed to load budgets')}</p>`;
    }
}

// Which dates the budgets count: card cycles (what gets paid next month) or calendar month.
function renderBudgetWindow(o) {
    const byCycle = !!o.settings.cards_by_cycle;
    document.querySelectorAll('#budget-mode [data-mode]').forEach(b =>
        b.classList.toggle('active', (b.dataset.mode === 'cycle') === byCycle));
    const short = (d) => parseDate(d).toLocaleDateString(I18N.locale(), { day: 'numeric', month: 'short' });
    const [y, m] = o.month.split('-').map(Number);
    const monthLabel = new Date(y, m - 1, 1).toLocaleString(I18N.locale(), { month: 'long' });
    const cycles = o.card_cycles || [];
    let text;
    if (byCycle && cycles.length) {
        const ranges = [...new Set(cycles.map(c => `${short(c.start)} – ${short(c.end)}`))].join(', ');
        text = _t('Counting credit cards by billing cycle ({ranges}) - what you pay next month. Debit, cash and cards without a cut day: all of {month}.', { ranges, month: monthLabel });
    } else {
        text = _t('Counting everything by calendar month: all purchases from {start} to {end}.', {
            start: short(`${o.month}-01`), end: short(formatDateForInput(new Date(y, m, 0))) });
    }
    document.getElementById('budget-window').textContent = text;
}

function renderBudgetSummary(o) {
    renderBudgetWindow(o);
    const crc = (v) => `<span class="money-value">${v < 0 ? '-' : ''}${formatCurrency(v, 'CRC')}</span>`;
    const received = parseFloat(o.income_received);
    const base = parseFloat(o.income_base);
    const debt = parseFloat(o.total_debt);
    const spent = parseFloat(o.total_spent) + parseFloat(o.unbudgeted_spent);
    const others = parseFloat(o.others_to_pay) || 0;
    const left = base - spent - debt - others;
    const pendingIn = parseFloat(o.pending_income_crc) || 0;

    // Left to spend: income - spent - card debt.
    const leftEl = document.getElementById('budget-left');
    leftEl.textContent = `${left < 0 ? '-' : ''}${formatCurrency(left, 'CRC')}`;
    leftEl.classList.toggle('budget-over', left < 0);
    document.getElementById('budget-equation').innerHTML = `
        ${budgetIncomeRows(o, crc)}
        ${budgetSpentRows(o, crc, spent)}
        ${others > 0 ? budgetOthersRows(o, crc, others) : ''}
        ${debt > 0 ? budgetDebtRows(o, crc, debt) : ''}
        <div class="budget-eq-row budget-eq-total"><span>= ${_t('Left to spend')}</span>${crc(left)}</div>
        ${pendingIn > 0 ? `<div class="budget-eq-row budget-eq-pending"><span>${_t('+ {amount} to collect, then', { amount: crc(pendingIn) })}</span>${crc(left + pendingIn)}</div>` : ''}
    `;

    // Where income goes: locked + other budgets + debt + savings = income.
    const locked = o.lines.filter(l => l.is_protected).reduce((a, l) => a + parseFloat(l.adjusted_amount), 0);
    const flexible = o.lines.filter(l => !l.is_protected).reduce((a, l) => a + parseFloat(l.adjusted_amount), 0);
    const savings = Math.max(parseFloat(o.unbudgeted), 0);
    const lockedNames = o.lines.filter(l => l.is_protected).map(l => _tc(l.category_name)).join(' & ') || _t('Locked budgets');
    const reduction = parseFloat(o.reduction_percentage);
    const parts = [
        { label: `🔒 ${escapeHtml(lockedNames)}`, value: locked, cls: 'plan-locked' },
        { label: _t('Other budgets'), value: flexible, cls: 'plan-flexible',
          note: reduction > 0 ? _t('cut {pct}% for debt', { pct: reduction.toFixed(1) }) : '' },
        { label: _t('Card debt'), value: parseFloat(o.debt_from_budgets) || 0, cls: 'plan-debt' },
        { label: _t('Savings (not budgeted)'), value: savings, cls: 'plan-savings' },
    ].filter(p => p.value > 0);
    const planBase = parseFloat(o.budget_base) || base;
    const total = Math.max(planBase, parts.reduce((a, p) => a + p.value, 0)) || 1;

    document.getElementById('budget-plan-bar').innerHTML = parts.map(p =>
        `<span class="${p.cls}" style="width: ${p.value / total * 100}%" title="${p.label}"></span>`
    ).join('');
    document.getElementById('budget-plan-legend').innerHTML = parts.map(p => `
        <div class="budget-legend-row">
            <span class="budget-legend-swatch ${p.cls}"></span>
            <span class="budget-legend-label">${p.label}${p.note ? ` <span class="budget-legend-note">(${p.note})</span>` : ''}</span>
            ${crc(p.value)}
            <span class="budget-legend-pct">${planBase > 0 ? Math.round(p.value / planBase * 100) : 0}%</span>
        </div>
    `).join('') + budgetExtraIncomeNote(o, crc);

    const shortfall = parseFloat(o.debt_shortfall);
    const unbudgeted = parseFloat(o.unbudgeted);
    document.getElementById('budget-plan-note').innerHTML = shortfall > 0
        ? `<span class="budget-over">${_t("Card debt is {amount} more than everything that isn't locked - lower the payment or unlock a budget.", { amount: crc(shortfall) })}</span>`
        : (unbudgeted < 0 ? `<span class="budget-over">${_t('Budgets add up to {amount} more than your income.', { amount: crc(-unbudgeted) })}</span>` : '');
}

// What was really paid this month: the part that covered the statement's purchases
// (already counted as spending) and the rest, which went to the old balance.
function paidDebtRowHtml(d, currency, payment, rate) {
    const c = currency.toLowerCase();
    const covered = Math.min(parseFloat(d[`spend_${c}`]) || 0, payment);
    const toDebt = payment - covered;
    const money = (v, cur = currency) => `<span class="money-value">${formatCurrency(v, cur)}</span>`;
    const name = currency === 'CRC' ? _t('Colones') : _t('Dollars');
    let text = _t('You paid {amount} this month', { amount: money(payment) });
    text += toDebt > 0.005
        ? (covered > 0
            ? _t('. {covered} covered purchases already counted as spending, so {amount} went to the old balance', { covered: money(covered), amount: money(toDebt) })
            : _t(' - all of it went to the old balance'))
        : _t(' - it only covered purchases already counted as spending');
    if (currency === 'USD' && toDebt > 0.005) text += ` (${money(toDebt * rate, 'CRC')})`;
    return `<div class="budget-debt-row"><strong>${name}:</strong> ${text}</div>`;
}

// The month's payment plan for one card (from its payoff plan): how the payment splits
// between covering usual purchases/cuotas and paying down the old balance.
function debtPlanRowsHtml(d, rate) {
    return ['CRC', 'USD'].map(currency => {
        const c = currency.toLowerCase();
        const payment = parseFloat(d[`payment_${c}`]);
        if (!(payment > 0)) return '';
        if (d.source === 'paid') return paidDebtRowHtml(d, currency, payment, rate);
        const totalCharges = parseFloat(d[`spend_${c}`]);
        const cuotas = parseFloat(d[`installments_${c}`]);
        const usual = totalCharges - cuotas;
        const charges = Math.min(totalCharges, payment);
        const toDebt = payment - charges;
        const money = (v, cur = currency) => `<span class="money-value">${formatCurrency(v, cur)}</span>`;
        const name = currency === 'CRC' ? _t('Colones') : _t('Dollars');
        const covers = [];
        if (usual > 0) covers.push(currency === 'CRC'
            ? _t('{amount} for your usual colón purchases on this card (monthly average)', { amount: money(usual) })
            : _t('{amount} for your usual dollar purchases on this card (monthly average)', { amount: money(usual) }));
        if (cuotas > 0) covers.push(_t("{amount} for this month's Tasa Cero cuotas", { amount: money(cuotas) }));
        let text = _t('You pay {amount}', { amount: money(payment) });
        if (charges > 0) {
            text += toDebt > 0
                ? _t('. First {covers}, so {amount} is left to pay down the old balance', { covers: covers.join(' + '), amount: money(toDebt) })
                : _t(', but it only covers {covers} - nothing is left to pay down the old balance', { covers: covers.join(' + ') });
        } else {
            text += _t(' - all of it pays down the old balance');
        }
        if (currency === 'USD' && toDebt > 0) text += ` (${money(toDebt * rate, 'CRC')})`;
        return `<div class="budget-debt-row"><strong>${name}:</strong> ${text}</div>`;
    }).join('');
}

// Money owed to the person (not income yet): listed under the month's income with a
// "Received" button that turns it into income from today.
function renderPendingIncome(o) {
    const el = document.getElementById('pending-income-list');
    const list = o.pending_income || [];
    el.hidden = !list.length;
    if (!list.length) return;
    el.innerHTML = `<div class="pending-income-head">${_t('To collect')}
            <span class="money-value">${formatCurrency(o.pending_income_crc, 'CRC')}</span></div>
        ${list.map(e => `
        <div class="plan-item">
            <div class="plan-info">
                <strong>${escapeHtml(e.description || _t('Owed to you'))}</strong>
                <span class="plan-meta">
                    ${_t('since {date}', { date: formatDate(e.date) })} -
                    <span class="money-value">${formatCurrency(e.amount, e.currency)}</span>
                </span>
            </div>
            <button type="button" class="btn btn-secondary btn-sm" onclick="receivePendingIncome(${e.id})">${_t('Received')}</button>
            <button type="button" class="icon-btn" onclick="deleteIncome(${e.id})" title="${_t('Delete')}" aria-label="${_t('Delete')}">${ICONS.trash}</button>
        </div>`).join('')}`;
}

async function receivePendingIncome(incomeId) {
    try {
        await API.Income.receive(incomeId);
        showNotification(_t('Marked as received - it now counts as income this month'), 'success');
        if (currentView === 'transactions') await loadIncomeList();
        else await showView(currentView);
    } catch (error) {
        console.error('Failed to mark income received:', error);
        showNotification(_t('Failed: {error}', { error: _t(error.message) }), 'error');
    }
}

function renderIncomeEntries(o) {
    const [year, month] = o.month.split('-').map(Number);
    document.getElementById('budget-income-caption').textContent =
        `(${new Date(year, month - 1, 1).toLocaleString(I18N.locale(), { month: 'long', year: 'numeric' })})`;

    const expectedInput = document.getElementById('budget-expected-income');
    const rateInput = document.getElementById('budget-usd-rate');
    expectedInput.value = o.settings.expected_monthly_income ? parseFloat(o.settings.expected_monthly_income) : '';
    rateInput.value = parseFloat(o.settings.usd_to_crc_rate);

    renderPendingIncome(o);
    const container = document.getElementById('income-entries-list');
    if (o.income_entries.length === 0) {
        container.innerHTML = `<p class="empty-state-text">${_t('No income logged this month yet - click "+ Add Income" when you get paid.')}</p>`;
        return;
    }

    container.innerHTML = o.income_entries.map(e => `
        <div class="plan-item">
            <div class="plan-info">
                <strong>${escapeHtml(e.description || _t('Payment'))}</strong>${e.is_extra ? ` <span class="badge badge-pending">${_t('Extra')}</span>` : ''}
                <span class="plan-meta">
                    ${formatDate(e.date)} -
                    <span class="money-value">${formatCurrency(e.amount, e.currency)}</span>
                    ${e.currency === 'USD' ? `(<span class="money-value">${formatCurrency(e.amount_crc, 'CRC')}</span>)` : ''}
                </span>
            </div>
            <button type="button" class="icon-btn" onclick="deleteIncome(${e.id})" title="${_t('Delete payment')}" aria-label="${_t('Delete payment')}">${ICONS.trash}</button>
        </div>
    `).join('');
}

function renderBudgetLines(o) {
    const container = document.getElementById('budget-lines');

    const reduced = parseFloat(o.reduction_percentage) > 0;

    if (o.lines.length === 0) {
        container.innerHTML = `<p class="empty-state-text">${_t('No budgets yet - add one below, or click "Reset to Suggested".')}</p>`;
    } else {
        container.innerHTML = `
            <div class="budget-line budget-line-head">
                <span>${_t('Category')}</span>
                <span>${_t('% of Income')}</span>
                <span>${_t('Amount (₡)')}</span>
                <span>${_t('Spent')}</span>
                <span></span>
            </div>
        ` + o.lines.map(l => {
            const amount = parseFloat(l.adjusted_amount);
            const planned = parseFloat(l.amount);
            const spent = parseFloat(l.spent);
            const remaining = parseFloat(l.remaining);
            const ratio = amount > 0 ? spent / amount : (spent > 0 ? 1 : 0);
            const fillClass = ratio > 1 ? 'critical' : (ratio > 0.85 ? 'high' : '');
            const remainingText = remaining >= 0
                ? `<span class="money-value">${formatCurrency(remaining, 'CRC')}</span> ${_t('left')}`
                : `<span class="money-value">${formatCurrency(remaining, 'CRC')}</span> ${_t('over')}`;
            return `
                <div class="budget-line">
                    <span class="budget-category">
                        <button type="button" class="icon-btn budget-lock ${l.is_protected ? 'locked' : ''}"
                            onclick="toggleBudgetProtected(${l.id}, ${!l.is_protected})"
                            title="${l.is_protected ? _t('Protected - never reduced for debt. Click to unlock.') : _t('Reduced to make room for debt payments. Click to protect.')}">${l.is_protected ? '🔒' : '🔓'}</button>
                        <span class="category-icon">${escapeHtml(l.category_icon || '')}</span>
                        ${escapeHtml(_tc(l.category_name))}
                    </span>
                    <span class="budget-input-wrap">
                        <input type="number" class="input budget-input ${l.anchor === 'percentage' ? 'anchored' : ''}"
                            value="${parseFloat(l.percentage)}" min="0" max="100" step="0.5"
                            title="${l.anchor === 'percentage' ? _t('You set this % - the amount follows your income') : _t('Calculated from the fixed amount')}"
                            onchange="updateBudget(${l.category_id}, 'percentage', this.value)">
                        <span class="budget-input-suffix">%</span>
                    </span>
                    <span class="budget-amount-wrap">
                        <input type="text" inputmode="decimal" autocomplete="off" data-money class="input budget-input money-value ${l.anchor === 'amount' ? 'anchored' : ''}"
                            value="${planned}"
                            title="${l.anchor === 'amount' ? _t('Fixed amount - stays the same when income changes') : _t('Calculated from the %')}"
                            onchange="updateBudget(${l.category_id}, 'amount', this.value)">
                        ${reduced && !l.is_protected
                            ? `<span class="budget-after-debt">→ <span class="money-value">${formatCurrency(amount, 'CRC')}</span> ${_t('after debt')}</span>`
                            : ''}
                    </span>
                    <span class="budget-progress">
                        <span class="budget-progress-label">
                            <span class="money-value">${formatCurrency(spent, 'CRC')}</span>
                            <span class="${remaining < 0 ? 'budget-over' : ''}">${remainingText}</span>
                        </span>
                        <span class="budget-bar"><span class="budget-fill ${fillClass}" style="width: ${Math.min(ratio, 1) * 100}%"></span></span>
                    </span>
                    <button type="button" class="icon-btn" onclick="deleteBudget(${l.id})" title="${_t('Remove budget')}" aria-label="${_t('Remove budget')}">${ICONS.trash}</button>
                </div>
            `;
        }).join('');
    }

    const budgeted = new Set(o.lines.map(l => l.category_id));
    const available = allCategories.filter(c => c.category_type !== 'income' && !budgeted.has(c.id));
    const select = document.getElementById('budget-add-category');
    select.innerHTML = available.length
        ? available.map(c => `<option value="${c.id}">${escapeHtml(_tc(c.name))}</option>`).join('')
        : `<option value="">${_t('All categories have a budget')}</option>`;
}

async function updateBudget(categoryId, field, rawValue) {
    const value = parseFloat(rawValue);
    if (isNaN(value) || value < 0 || (field === 'percentage' && value > 100)) {
        showNotification(field === 'percentage' ? _t('Enter a % between 0 and 100') : _t('Enter a positive amount'), 'error');
        await loadBudgets();
        return;
    }

    try {
        await API.Budgets.upsert({ category_id: categoryId, [field]: value });
        await loadBudgets();
    } catch (error) {
        console.error('Failed to update budget:', error);
        showNotification(_t('Failed to update budget: {error}', { error: _t(error.message) }), 'error');
    }
}

async function toggleBudgetProtected(budgetId, isProtected) {
    try {
        await API.Budgets.setProtected(budgetId, isProtected);
        await loadBudgets();
    } catch (error) {
        console.error('Failed to update budget:', error);
        showNotification(_t('Failed to update budget'), 'error');
    }
}

async function addBudgetCategory() {
    const categoryId = parseInt(document.getElementById('budget-add-category').value);
    if (!categoryId) return;

    try {
        await API.Budgets.upsert({ category_id: categoryId, percentage: 0 });
        await loadBudgets();
    } catch (error) {
        console.error('Failed to add budget:', error);
        showNotification(_t('Failed to add budget: {error}', { error: _t(error.message) }), 'error');
    }
}

async function deleteBudget(budgetId) {
    try {
        await API.Budgets.delete(budgetId);
        await loadBudgets();
    } catch (error) {
        console.error('Failed to delete budget:', error);
        showNotification(_t('Failed to delete budget'), 'error');
    }
}

async function resetBudgetsToSuggested() {
    if (!confirm(_t('Replace all your budgets with the suggested percentages?'))) return;

    try {
        await API.Budgets.resetToSuggested();
        showNotification(_t('Budgets reset to suggested'), 'success');
        await loadBudgets();
    } catch (error) {
        console.error('Failed to reset budgets:', error);
        showNotification(_t('Failed to reset budgets'), 'error');
    }
}

// "Spent" in the left-to-spend equation. By billing cycle, card purchases are the
// cycle each card cuts this month (what its next payment will be), one line per card.
function budgetSpentRows(o, crc, spent) {
    const cycles = o.card_cycles || [];
    if (!o.settings.cards_by_cycle || !cycles.length) {
        return `<div class="budget-eq-row"><span>− ${_t('Spent so far')}</span>${crc(spent)}</div>`;
    }
    const short = (d) => parseDate(d).toLocaleDateString(I18N.locale(), { day: 'numeric', month: 'short' });
    const [y, m] = o.month.split('-').map(Number);
    const monthName = (yy, mm) => new Date(yy, mm - 1, 1).toLocaleString(I18N.locale(), { month: 'long' });
    const cardRows = cycles.map(c => {
        const note = c.due_date ? _t('paid {date}', { date: short(c.due_date) }) : (c.is_open ? _t('in progress') : _t('closed'));
        return `<div class="budget-eq-row budget-eq-sub">
            <span>${escapeHtml(c.card_name)} <span class="budget-eq-note">${short(c.start)} – ${short(c.end)} · ${note}</span></span>
            ${crc(parseFloat(c.spent))}</div>`;
    }).join('');
    return `
        <div class="budget-eq-row"><span>− ${_t('Credit cards (what you pay in {month})', { month: monthName(y, m + 1) })}</span>${crc(parseFloat(o.spent_by_cycle))}</div>
        ${cardRows}
        <div class="budget-eq-row"><span>− ${_t('Other spending in {month}', { month: monthName(y, m) })}</span>${crc(parseFloat(o.spent_by_month))}</div>`;
}

// Income at the top of "left to spend": the salary (expected until it all arrives)
// and, separately, the extra money on top of it.
function budgetIncomeRows(o, crc) {
    const regular = parseFloat(o.regular_received) || 0;
    const expected = parseFloat(o.settings.expected_monthly_income) || 0;
    const extra = parseFloat(o.extra_received) || 0;
    const salary = Math.max(regular, expected);
    const missing = Math.max(expected - regular, 0);
    let rows = `<div class="budget-eq-row"><span>${missing > 0
        ? `${_t('Salary')} <span class="budget-eq-note">${regular > 0
            ? _t('{received} received, {missing} still to come', { received: formatCurrency(regular, 'CRC'), missing: formatCurrency(missing, 'CRC') })
            : _t('expected, not received yet')}</span>`
        : _t('Salary received')}</span>${crc(salary)}</div>`;
    if (extra > 0) {
        const names = (o.income_entries || []).filter(e => e.is_extra).map(e => escapeHtml(e.description || _t('Extra'))).join(', ');
        rows += `<div class="budget-eq-row"><span>+ ${_t('Extra income')} <span class="budget-eq-note">${names}</span></span>${crc(extra)}</div>`;
    }
    return rows;
}

// Charges for someone else (excluded from spending): not budgets, but the card still
// has to be paid - so they come out of what is left.
function budgetOthersRows(o, crc, others) {
    const short = (d) => parseDate(d).toLocaleDateString(I18N.locale(), { day: 'numeric', month: 'short' });
    const rows = (o.card_cycles || []).filter(c => parseFloat(c.others) > 0).map(c => `
        <div class="budget-eq-row budget-eq-sub">
            <span>${escapeHtml(c.card_name)} <span class="budget-eq-note">${c.due_date ? _t('paid {date}', { date: short(c.due_date) }) : ''}</span></span>
            ${crc(parseFloat(c.others))}</div>`).join('');
    return `<div class="budget-eq-row"><span>− ${_t('Charges for someone else (still paid)')}</span>${crc(others)}</div>${rows}`;
}

// Income above the expected one (bonus, stocks): where it went.
function budgetExtraIncomeNote(o, crc) {
    const extra = parseFloat(o.extra_income) || 0;
    if (extra <= 0) return '';
    const toDebt = parseFloat(o.debt_from_extra) || 0;
    return `<p class="field-hint budget-extra-note">${toDebt > 0
        ? _t('Budgets use your regular income ({base}). The extra {extra} this month (bonus, stocks...) paid {debt} of card debt first, so the budgets only shrink for what it did not cover.', { base: crc(parseFloat(o.budget_base)), extra: crc(extra), debt: crc(toDebt) })
        : _t('Budgets use your regular income ({base}). The extra {extra} this month (bonus, stocks...) is not budgeted - it is in what is left to spend.', { base: crc(parseFloat(o.budget_base)), extra: crc(extra) })}</p>`;
}

// Card debt in "Left to spend": one row per card saying where its amount comes from
// (what was really paid toward the old balance, or the payoff plan), and a fold that
// explains the split of each payment.
function budgetDebtRows(o, crc, debt) {
    const rate = parseFloat(o.settings.usd_to_crc_rate) || 0;
    const lines = o.debt_lines || [];
    const rows = lines.map(d => `<div class="budget-eq-row budget-eq-sub">
            <span>${escapeHtml(d.card_name)} <span class="budget-eq-note">${d.source === 'paid'
                ? _t('paid this month toward the old balance') : _t('from its payoff plan')}</span></span>
            ${crc(parseFloat(d.amount))}</div>`).join('');
    return `
        <div class="budget-eq-row"><span>− ${_t('Card debt (old balances)')}</span>${crc(debt)}</div>
        ${rows}
        <details class="budget-debt-why">
            <summary>${_t('Where does this come from?')}</summary>
            <p>${_t('Card purchases already count as spending above, so paying them is not counted twice. This line is only the money that goes to balances from before: what you paid this month beyond the purchases of the statement you paid (old debt, interest, insurance), or the payment in the card\'s payoff plan if that is more. Extra income (bonus, stocks) covers it first; only what is left makes budgets without a 🔒 shrink.')}</p>
            ${lines.map(d => `<div class="budget-debt-card"><div class="budget-debt-card-name">${escapeHtml(d.card_name)}</div>${debtPlanRowsHtml(d, rate)}</div>`).join('')}
            <a href="/debt" data-go="debt" class="budget-debt-link">${_t('See payments & plan')} →</a>
        </details>`;
}

async function saveCardsByCycle(on) {
    try {
        await API.Budgets.updateSettings({ cards_by_cycle: on });
        await loadBudgets();
    } catch (error) {
        console.error('Failed to save budget settings:', error);
        showNotification(_t('Failed to save settings: {error}', { error: _t(error.message) }), 'error');
    }
}

async function saveBudgetSettings() {
    const expected = document.getElementById('budget-expected-income').value;
    const rate = parseFloat(document.getElementById('budget-usd-rate').value);
    if (isNaN(rate) || rate <= 0) {
        showNotification(_t('Enter a valid USD → CRC rate'), 'error');
        return;
    }

    try {
        await API.Budgets.updateSettings({
            expected_monthly_income: expected === '' ? null : parseFloat(expected),
            usd_to_crc_rate: rate,
        });
        showNotification(_t('Budget settings saved'), 'success');
        await loadBudgets();
    } catch (error) {
        console.error('Failed to save budget settings:', error);
        showNotification(_t('Failed to save settings: {error}', { error: _t(error.message) }), 'error');
    }
}

function ordinal(n) {
    // Spanish: "1.er pago", "2.º pago" (masculine, before the noun).
    if (I18N.lang() === 'es') return n === 1 || n === 3 ? `${n}.er` : `${n}.º`;
    const suffix = { 1: 'st', 2: 'nd', 3: 'rd' }[n % 100 >= 11 && n % 100 <= 13 ? 0 : n % 10] || 'th';
    return `${n}${suffix}`;
}

// ---- Income form: net amount, or a gross salary with Costa Rica deductions ----
// The choices (mode, pay period, credits, association %) are remembered for next time.
const SALARY_PREFS_KEY = 'salary-prefs';
let incomeMode = 'net';
let salaryBreakdown = null;      // last result for the current inputs, or null
let salaryTimer = null;
let salaryTicket = 0;

function loadSalaryPrefs() {
    try { return JSON.parse(localStorage.getItem(SALARY_PREFS_KEY)) || {}; } catch (error) { return {}; }
}

function saveSalaryPrefs() {
    try {
        localStorage.setItem(SALARY_PREFS_KEY, JSON.stringify({
            mode: incomeMode,
            period: document.getElementById('income-period').value,
            children: document.getElementById('income-children').value,
            spouse: document.getElementById('income-spouse').checked,
            association: document.getElementById('income-association').value,
        }));
    } catch (error) { /* storage unavailable - nothing to remember */ }
}

function setIncomeMode(mode) {
    incomeMode = mode;
    const gross = mode === 'gross';
    document.querySelectorAll('#income-mode button').forEach(b => b.classList.toggle('active', b.dataset.mode === mode));
    document.getElementById('income-gross-fields').hidden = !gross;
    document.getElementById('income-amount-group').hidden = gross;
    document.getElementById('income-amount').required = !gross;
    document.getElementById('income-gross').required = gross;
    // The rates are in colones.
    const currency = document.getElementById('income-currency');
    if (gross) currency.value = 'CRC';
    currency.disabled = gross;
    if (gross) updateSalaryBreakdown();
}

function salaryInputs() {
    return {
        gross: parseFloat(document.getElementById('income-gross').value) || 0,
        date: document.getElementById('income-date').value,
        period: document.getElementById('income-period').value,
        children: parseInt(document.getElementById('income-children').value, 10) || 0,
        spouse: document.getElementById('income-spouse').checked,
        association_pct: parseFloat(document.getElementById('income-association').value) || 0,
        other: parseFloat(document.getElementById('income-other').value) || 0,
    };
}

function scheduleSalaryBreakdown() {
    clearTimeout(salaryTimer);
    salaryTimer = setTimeout(updateSalaryBreakdown, 150);
}

const SALARY_LINE_LABELS = {
    sem: 'CCSS - health (SEM)',
    ivm: 'CCSS - pension (IVM)',
    banco_popular: 'Banco Popular (LPT)',
    income_tax: 'Income tax',
    association: 'Solidarity association',
    other: 'Other deductions',
};

async function updateSalaryBreakdown() {
    clearTimeout(salaryTimer);
    const box = document.getElementById('income-breakdown');
    const input = salaryInputs();
    const ticket = ++salaryTicket;
    salaryBreakdown = null;
    if (!(input.gross > 0) || !input.date) {
        box.innerHTML = `<p class="field-hint">${_t('Type the gross salary to see the deductions.')}</p>`;
        return null;
    }
    try {
        const result = await API.Income.salaryBreakdown(input);
        if (ticket !== salaryTicket) return null;          // a newer edit is on its way
        salaryBreakdown = { input, result };
        const pct = (rate) => rate === null ? '' : ` <span class="sb-rate">${parseFloat(rate).toLocaleString(I18N.locale(), { maximumFractionDigits: 2 })}%</span>`;
        const negative = parseFloat(result.net) < 0;
        box.innerHTML = `
            <div class="sb-row"><span>${_t('Gross salary')}</span><span class="money-value">${formatCurrency(result.gross, 'CRC')}</span></div>
            ${result.lines.map(l => `
                <div class="sb-row sb-deduction"><span>− ${escapeHtml(_t(SALARY_LINE_LABELS[l.key] || l.key))}${pct(l.rate)}</span>
                    <span class="money-value">${formatCurrency(l.amount, 'CRC')}</span></div>`).join('')}
            <div class="sb-row sb-net${negative ? ' negative' : ''}"><span>${_t('Net (what arrives)')}</span><span class="money-value">${formatCurrency(result.net, 'CRC')}</span></div>
            <p class="field-hint">${result.outdated
                ? _t('Using the {year} rates: check whether they changed this year.', { year: result.rates_year })
                : _t('{year} rates: CCSS 10.83% and Hacienda\'s salary tax brackets. The employer may round or split the tax slightly differently.', { year: result.rates_year })}</p>`;
        return salaryBreakdown;
    } catch (error) {
        if (ticket === salaryTicket) box.innerHTML = `<p class="field-hint negative">${escapeHtml(_t(error.message))}</p>`;
        return null;
    }
}

function showIncomeModal() {
    document.getElementById('income-form').reset();
    document.getElementById('income-breakdown').innerHTML = '';
    salaryBreakdown = null;
    const prefs = loadSalaryPrefs();
    if (prefs.period) document.getElementById('income-period').value = prefs.period;
    if (prefs.children !== undefined) document.getElementById('income-children').value = prefs.children;
    document.getElementById('income-spouse').checked = !!prefs.spouse;
    if (prefs.association) document.getElementById('income-association').value = prefs.association;

    // Default the date into the month being viewed (today if it's the current month).
    const today = formatDateForInput(new Date());
    const month = getBudgetMonth();
    document.getElementById('income-date').value = today.startsWith(month) ? today : `${month}-01`;

    const count = currentBudgetOverview ? currentBudgetOverview.income_entries.length : 0;
    document.getElementById('income-description').value = _t('{ordinal} paycheck', { ordinal: ordinal(count + 1) });

    setIncomeMode(prefs.mode === 'gross' ? 'gross' : 'net');

    document.getElementById('modal-overlay').style.display = 'block';
    document.getElementById('modal-income').style.display = 'block';
}

async function saveIncome(event) {
    event.preventDefault();

    let amount = parseFloat(document.getElementById('income-amount').value);
    let description = document.getElementById('income-description').value || null;
    if (incomeMode === 'gross') {
        // Always from the current inputs (a pending recalculation could still be waiting).
        const done = await updateSalaryBreakdown();
        if (!done) return;
        amount = parseFloat(done.result.net);
        if (!(amount > 0)) {
            showNotification(_t('The deductions are larger than the salary - check the amounts.'), 'error');
            return;
        }
        description = `${description || _t('Salary')} · ${_t('gross {amount}', { amount: formatCurrency(done.result.gross, 'CRC') })}`;
        saveSalaryPrefs();
    } else {
        saveSalaryPrefs();
    }

    const data = {
        date: document.getElementById('income-date').value,
        amount,
        currency: document.getElementById('income-currency').value,
        description,
        pending: document.getElementById('income-pending').checked,
        // Money owed back is never salary.
        is_extra: document.getElementById('income-extra').checked || document.getElementById('income-pending').checked,
    };

    try {
        await API.Income.create(data);
        closeModal();
        showNotification(data.pending ? _t('Added to "to collect"') : _t('Income added'), 'success');
        if (currentView === 'transactions') {
            await loadIncomeList();
            return;
        }
        if (currentView === 'dashboard') {
            await loadDashboard();
            return;
        }
        // Jump to the month the income landed in so it's visible.
        document.getElementById('budget-month').value = data.date.slice(0, 7);
        await loadBudgets();
    } catch (error) {
        console.error('Failed to add income:', error);
        showNotification(_t('Failed to add income: {error}', { error: _t(error.message) }), 'error');
    }
}

async function deleteIncome(incomeId) {
    if (!confirm(_t('Delete this income?'))) return;

    try {
        await API.Income.delete(incomeId);
        if (currentView === 'transactions') await loadIncomeList();
        else await loadBudgets();
    } catch (error) {
        console.error('Failed to delete income:', error);
        showNotification(_t('Failed to delete income'), 'error');
    }
}

// ============================================================================
// Cards View
// ============================================================================

async function loadCards() {
    try {
        const [cards, positions] = await Promise.all([
            API.Cards.getAll(),
            API.Debt.getPositions().catch(() => []),
        ]);
        allCards = cards;
        renderCardsDue(positions, cards);
        renderCards(cards);
    } catch (error) {
        console.error('Failed to load cards:', error);
        showNotification(_t('Failed to load cards'), 'error');
    }
}

// ============================================================================
// Debt view: where each card stands (collapsible), its plan for the month,
// payments (all or per card, colones / dollars), what the debt costs
// ============================================================================

const DEBT_OPEN_KEY = 'debtOpenCards';
const debtState = {
    positions: [], payments: [], lines: {}, plans: {}, rate: 0,
    filter: { card: 'all', currency: 'all', period: 'all' },
};

async function loadDebt() {
    try {
        const [positions, payments, costOfDebt, cards, budgetOverview, statements] = await Promise.all([
            API.Debt.getPositions(),
            API.Debt.getPayments(),
            API.Analytics.getCostOfDebt().catch(() => null),
            API.Cards.getAll(),
            API.Budgets.getOverview().catch(() => null),
            API.Statements.getAll().catch(() => []),
        ]);
        allCards = cards;
        const credit = cards.filter(c => c.card_type !== 'debit');
        const plans = await Promise.all(credit.map(c => API.Cards.getPayoffPlan(c.id).catch(() => null)));

        debtState.positions = positions;
        debtState.payments = payments;
        debtState.plans = Object.fromEntries(credit.map((c, i) => [c.id, plans[i]]));
        debtState.lines = Object.fromEntries((budgetOverview ? budgetOverview.debt_lines : []).map(d => [d.card_id, d]));
        debtState.rate = parseFloat((costOfDebt && costOfDebt.usd_to_crc_rate)
            || (budgetOverview && budgetOverview.settings.usd_to_crc_rate) || 0);
        if (debtState.filter.card !== 'all' && !cards.some(c => c.id === debtState.filter.card)) {
            debtState.filter.card = 'all';
        }

        renderDebtSummary();
        renderPositions();
        renderPaymentForm(cards);
        renderPayments();
        renderCostOfDebt(costOfDebt);
        setupInstallmentSim(costOfDebt);
        renderStatementHistory(statements);
    } catch (error) {
        console.error('Failed to load debt:', error);
        showNotification(_t('Failed to load debt'), 'error');
    }
}

const debtMoney = (v, cur) => `<span class="money-value">${formatCurrency(v, cur)}</span>`;
const debtNum = (v) => parseFloat(v) || 0;

// Both currencies stacked (₡ over $); only the ones that have something.
function debtStack(crc, usd, zero = '—') {
    const parts = [];
    if (Math.abs(debtNum(crc)) >= 0.005) parts.push(`<span>${debtMoney(crc, 'CRC')}</span>`);
    if (Math.abs(debtNum(usd)) >= 0.005) parts.push(`<span>${debtMoney(usd, 'USD')}</span>`);
    return `<span class="dstack">${parts.length ? parts.join('') : `<span class="dmuted">${zero}</span>`}</span>`;
}

function debtDueText(p) {
    if (p.status === 'paid') return `<span class="dok">${_t('Paid in full')}</span>`;
    if (p.days_left == null) return '';
    if (p.days_left < 0) return `<span class="dbad">${_t('Overdue since {date}', { date: formatDate(p.cash_due_date) })}</span>`;
    const when = p.days_left === 0 ? _t('Due today') : _t('Due {date}', { date: formatDate(p.cash_due_date) });
    const text = p.status === 'minimum_paid' ? `${when} · ${_t('minimum covered')}` : when;
    return p.days_left <= 2 ? `<span class="dwarn">${text}</span>` : text;
}

// Totals across cards, at the top of the page.
function renderDebtSummary() {
    const el = document.getElementById('debt-summary');
    const list = debtState.positions;
    el.closest('.dsec').hidden = !list.length;
    if (!list.length) return;
    const rate = debtState.rate;
    const sum = (key) => list.reduce((a, p) => a + Math.max(debtNum(p[key]), 0), 0);
    const goal = list.reduce((a, p) => a + debtNum(p.cash_payment_crc) + debtNum(p.cash_payment_usd) * rate, 0);
    const paid = sum('payments_since_crc') + sum('payments_since_usd') * rate;
    const pct = goal > 0 ? Math.min(100, Math.round(paid / goal * 100)) : 0;
    const owedCrc = sum('balance_now_crc'), owedUsd = sum('balance_now_usd');

    const next = list.filter(p => p.status !== 'paid' && p.days_left != null)
        .sort((a, b) => a.days_left - b.days_left)[0];
    const stat = (label, value, hint = '') => `<div class="dstat">
        <div class="dstat-label">${label}</div><div class="dstat-value">${value}</div>
        ${hint ? `<div class="dstat-hint">${hint}</div>` : ''}</div>`;

    el.innerHTML = [
        stat(_t('Owed now'), debtStack(owedCrc, owedUsd, formatCurrency(0, 'CRC')),
            owedUsd > 0 && rate ? `≈ ${debtMoney(owedCrc + owedUsd * rate, 'CRC')}` : ''),
        stat(_t('Still to pay in full'), debtStack(sum('remaining_cash_crc'), sum('remaining_cash_usd'), _t('Nothing')),
            goal > 0 ? _t('{pct}% of this cycle already paid', { pct }) : ''),
        stat(_t('Paid since the statements'), debtStack(sum('payments_since_crc'), sum('payments_since_usd'), formatCurrency(0, 'CRC'))),
        stat(_t('Next due'), next ? `<span class="dstat-text">${escapeHtml(next.card_name)}</span>` : `<span class="dstat-text">—</span>`,
            next ? debtDueText(next) : _t('All cards paid in full')),
    ].join('');
}

function debtOpenSet() {
    try {
        return new Set(JSON.parse(localStorage.getItem(DEBT_OPEN_KEY) || '[]'));
    } catch (error) {
        return new Set();
    }
}

function rememberDebtCard(el) {
    const open = debtOpenSet();
    const id = Number(el.dataset.card);
    if (el.open) open.add(id); else open.delete(id);
    try { localStorage.setItem(DEBT_OPEN_KEY, JSON.stringify([...open])); } catch (error) { /* private mode */ }
}

function toggleAllDebtCards(open) {
    document.querySelectorAll('#debt-positions details.drow').forEach(el => {
        el.open = open;
        rememberDebtCard(el);
    });
}

function debtPlanBlock(cardId) {
    const data = debtState.plans[cardId];
    const line = debtState.lines[cardId];
    if (!data) return '';
    const plan = data.plan;
    if (!plan) {
        return `<div class="dplan dplan-empty">
            <span class="dmuted">${_t('No payoff plan for this card yet.')}</span>
            <button type="button" class="link-btn" onclick="showPayoffPlan(${cardId})">${_t('Create plan')}</button>
        </div>`;
    }
    const canAuto = !!data.statement;
    const rows = line ? debtPlanRowsHtml(line, debtState.rate)
        : `<div class="budget-debt-row dmuted">${_t('This month the plan has nothing left over for the old balance.')}</div>`;
    return `<div class="dplan">
        <div class="dplan-head">
            <div>
                <div class="dplan-title">${_t('Plan this month')}</div>
                ${line ? `<div class="dmuted">${debtMoney(line.amount, 'CRC')} ${_t('toward old debt')}</div>` : ''}
            </div>
            <button type="button" class="link-btn" onclick="showPayoffPlan(${cardId})">${_t('Edit plan')}</button>
        </div>
        ${rows}
        <label class="switch-row switch-inline" title="${canAuto ? '' : _t('Upload a statement for this card to turn this on.')}">
            <input type="checkbox" ${plan.auto_update ? 'checked' : ''} ${canAuto ? '' : 'disabled'} onchange="toggleAutoPlan(${cardId}, this.checked)">
            <span class="switch" aria-hidden="true"></span>
            <span>${_t('Update automatically')} <span class="dmuted">· ${plan.auto_update
                ? _t('balance as of {date}', { date: formatDate(plan.balance_as_of) })
                : _t('balance entered by hand on {date}', { date: formatDate(plan.balance_as_of) })}</span></span>
        </label>
    </div>`;
}

function renderPositions() {
    const el = document.getElementById('debt-positions');
    const list = debtState.positions;
    // cards with a plan but no statement still get a row
    const extra = Object.values(debtState.lines).filter(l => !list.some(p => p.card_id === l.card_id));
    if (!list.length && !extra.length) {
        el.innerHTML = `<div class="dempty"><strong>${_t('Nothing to show yet')}</strong>
            <span class="dmuted">${_t('Upload your credit card statements from the Dashboard to see what you owe on each card.')}</span>
            <a href="/" data-go="dashboard">${_t('Go to the Dashboard')}</a></div>`;
        return;
    }
    const open = debtOpenSet();
    const count = (cardId) => debtState.payments.filter(p => p.card_id === cardId).length;
    const row = (label, crc, usd, cls = '') => {
        if (debtNum(crc) === 0 && debtNum(usd) === 0 && !cls) return '';
        return `<tr class="${cls}"><td>${label}</td><td>${debtMoney(crc, 'CRC')}</td><td>${debtMoney(usd, 'USD')}</td></tr>`;
    };
    const summary = (id, name, sub, owedHtml) => `
        <summary>
            <span class="drow-title"><strong>${escapeHtml(name)}</strong><span class="drow-sub">${sub}</span></span>
            <span class="drow-amount">${owedHtml}</span>
            <span class="dchev" aria-hidden="true"></span>
        </summary>`;

    el.innerHTML = list.map(p => {
        const n = count(p.card_id);
        const togo = p.status === 'paid' ? '' : `
            ${row(_t('Still to pay in full'), p.remaining_cash_crc, p.remaining_cash_usd, 'strong')}
            ${p.status === 'unpaid' ? row(_t('Of that, the minimum'), p.remaining_min_crc, p.remaining_min_usd) : ''}`;
        const due = debtDueText(p);
        return `
        <details class="drow" data-card="${p.card_id}" ${open.has(p.card_id) ? 'open' : ''} ontoggle="rememberDebtCard(this)">
            ${summary(p.card_id, p.card_name, `${due}${due ? ' · ' : ''}${_t('{period} statement', { period: p.period })}`,
                debtStack(Math.max(debtNum(p.balance_now_crc), 0), Math.max(debtNum(p.balance_now_usd), 0), formatCurrency(0, 'CRC')))}
            <div class="drow-body">
                <div class="table-scroll"><table class="dtable">
                    <thead><tr><th></th><th>CRC</th><th>USD</th></tr></thead>
                    <tbody>
                    ${row(_t('Statement balance'), p.statement_balance_crc, p.statement_balance_usd)}
                    ${row(_t('Paid since'), p.payments_since_crc, p.payments_since_usd)}
                    ${row(_t('New purchases since'), p.purchases_since_crc, p.purchases_since_usd)}
                    ${row(_t('Points redeemed (credited on the next statement)'), p.rewards_since_crc, p.rewards_since_usd)}
                    ${row(_t('Owed now (estimate)'), p.balance_now_crc, p.balance_now_usd, 'strong')}
                    ${togo}
                    </tbody>
                </table></div>
                ${debtPlanBlock(p.card_id)}
                <div class="drow-actions">
                    <button type="button" class="link-btn" onclick="showCardPayments(${p.card_id})">${_tp(n, 'See {n} payment', 'See {n} payments')}</button>
                    <button type="button" class="link-btn" onclick="openPaymentFormFor(${p.card_id})">${_t('Report a payment')}</button>
                </div>
            </div>
        </details>`;
    }).join('') + extra.map(l => `
        <details class="drow" data-card="${l.card_id}" ${open.has(l.card_id) ? 'open' : ''} ontoggle="rememberDebtCard(this)">
            ${summary(l.card_id, l.card_name, _t('No statement yet'), debtStack(l.amount, 0))}
            <div class="drow-body">${debtPlanBlock(l.card_id)}</div>
        </details>`).join('');
}

async function toggleAutoPlan(cardId, on) {
    const data = debtState.plans[cardId];
    if (!data || !data.plan) return;
    try {
        await API.Cards.savePayoffPlan(cardId, { ...data.plan, auto_update: on });
        showNotification(on ? _t('The plan now updates itself with every payment') : _t('Automatic updates off'), 'success');
    } catch (error) {
        console.error('Toggle auto plan failed:', error);
        showNotification(_t('Failed: {error}', { error: _t(error.message) }), 'error');
    }
    await loadDebt();
}

function renderPaymentForm(cards) {
    const select = document.getElementById('payment-card');
    const previous = select.value;
    select.innerHTML = cards.filter(c => c.card_type !== 'debit')
        .map(c => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('');
    if (previous) select.value = previous;
    const date = document.getElementById('payment-date');
    if (!date.value) date.value = formatDateForInput(new Date());
}

function togglePaymentForm(force) {
    const wrap = document.getElementById('payment-form-wrap');
    const show = force !== undefined ? force : wrap.hidden;
    wrap.hidden = !show;
    const btn = document.getElementById('payment-form-toggle');
    btn.textContent = show ? _t('Cancel') : _t('+ Report a payment');
    btn.classList.toggle('btn-primary', !show);
    btn.classList.toggle('btn-secondary', show);
    if (show) {
        if (debtState.filter.card !== 'all') document.getElementById('payment-card').value = String(debtState.filter.card);
        document.getElementById('payment-amount').focus({ preventScroll: true });
    }
}

function openPaymentFormFor(cardId) {
    togglePaymentForm(true);
    document.getElementById('payment-card').value = String(cardId);
    document.getElementById('debt-payments-section').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function showCardPayments(cardId) {
    setPaymentFilter({ card: cardId });
    document.getElementById('debt-payments-section').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function setPaymentFilter(change) {
    Object.assign(debtState.filter, change);
    renderPayments();
}

function paymentInPeriod(p, period) {
    if (period === 'all') return true;
    const d = parseDate(p.date);
    const now = new Date();
    if (period === 'month') return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth();
    if (period === 'year') return d.getFullYear() === now.getFullYear();
    return (now - d) / 86400000 <= Number(period);
}

function renderPayments() {
    const f = debtState.filter;
    const all = debtState.payments;
    const rate = debtState.rate;

    const ids = [...new Set([
        ...allCards.filter(c => c.card_type !== 'debit').map(c => c.id),
        ...all.map(p => p.card_id),
    ])].filter(id => id != null);
    const nameOf = (id) => (allCards.find(c => c.id === id) || {}).name
        || (all.find(p => p.card_id === id) || {}).card_name || '';
    const cardSelect = document.getElementById('pay-card-filter');
    cardSelect.innerHTML = `<option value="all">${_t('All cards')}</option>` +
        ids.map(id => `<option value="${id}">${escapeHtml(nameOf(id))}</option>`).join('');
    cardSelect.value = String(f.card);
    document.querySelectorAll('#pay-currency-filter button').forEach(b => b.classList.toggle('active', b.dataset.cur === f.currency));
    document.getElementById('pay-period-filter').value = f.period;

    // Totals ignore the currency filter so both stay visible; the selected one is emphasised.
    const scoped = all.filter(p => (f.card === 'all' || p.card_id === f.card) && paymentInPeriod(p, f.period));
    const tot = { CRC: 0, USD: 0 }, cnt = { CRC: 0, USD: 0 };
    scoped.forEach(p => { tot[p.currency] += debtNum(p.amount); cnt[p.currency] += 1; });
    const shown = scoped.filter(p => f.currency === 'all' || p.currency === f.currency);

    let totalValue = debtMoney(tot.CRC + tot.USD * rate, 'CRC');
    let totalHint = tot.USD > 0 ? _t('dollars at ₡{rate}', { rate: rate.toLocaleString(I18N.locale()) }) : '';
    if (f.currency === 'CRC') { totalValue = debtMoney(tot.CRC, 'CRC'); totalHint = _t('colones only'); }
    if (f.currency === 'USD') { totalValue = debtMoney(tot.USD, 'USD'); totalHint = rate ? `≈ ${debtMoney(tot.USD * rate, 'CRC')}` : ''; }
    const stat = (label, value, hint, cur) => `<div class="dstat ${cur && f.currency !== 'all' && f.currency !== cur ? 'is-dim' : ''}">
        <div class="dstat-label">${label}</div><div class="dstat-value">${value}</div><div class="dstat-hint">${hint}</div></div>`;

    let byCard = '';
    if (f.card === 'all' && scoped.length) {
        const per = {};
        scoped.forEach(p => {
            per[p.card_id] = per[p.card_id] || { CRC: 0, USD: 0 };
            per[p.card_id][p.currency] += debtNum(p.amount);
        });
        byCard = `<div class="table-scroll"><table class="dtable dbycard">
            <thead><tr><th>${_t('By card')}</th><th>CRC</th><th>USD</th></tr></thead>
            <tbody>${Object.entries(per)
                .sort((a, b) => (b[1].CRC + b[1].USD * rate) - (a[1].CRC + a[1].USD * rate))
                .map(([id, v]) => `<tr>
                    <td><button type="button" class="link-btn link-plain" onclick="setPaymentFilter({ card: ${id} })">${escapeHtml(nameOf(Number(id)))}</button></td>
                    <td class="${f.currency === 'USD' ? 'is-dim' : ''}">${v.CRC ? debtMoney(v.CRC, 'CRC') : '<span class="dmuted">—</span>'}</td>
                    <td class="${f.currency === 'CRC' ? 'is-dim' : ''}">${v.USD ? debtMoney(v.USD, 'USD') : '<span class="dmuted">—</span>'}</td>
                </tr>`).join('')}</tbody></table></div>`;
    }

    document.getElementById('payments-summary').innerHTML = `
        <div class="dstats">
            ${stat(f.card === 'all' ? _t('Total paid') : _t('Paid to {card}', { card: escapeHtml(nameOf(f.card)) }), totalValue, totalHint)}
            ${stat(_t('In colones'), debtMoney(tot.CRC, 'CRC'), _tp(cnt.CRC, '{n} payment', '{n} payments'), 'CRC')}
            ${stat(_t('In dollars'), debtMoney(tot.USD, 'USD'), _tp(cnt.USD, '{n} payment', '{n} payments'), 'USD')}
        </div>
        ${byCard}`;

    const el = document.getElementById('payments-list');
    if (!shown.length) {
        el.innerHTML = `<p class="dempty-line">${all.length ? _t('No payments match these filters.') : _t('No payments yet.')}</p>`;
        return;
    }
    const groups = [];
    shown.forEach(p => {
        const key = p.date.slice(0, 7);
        let g = groups[groups.length - 1];
        if (!g || g.key !== key) groups.push(g = { key, items: [], CRC: 0, USD: 0 });
        g.items.push(p);
        g[p.currency] += debtNum(p.amount);
    });
    const monthLabel = (key) => {
        const [y, m] = key.split('-').map(Number);
        const label = new Date(y, m - 1, 1).toLocaleString(I18N.locale(), { month: 'long', year: 'numeric' });
        return label.charAt(0).toUpperCase() + label.slice(1);
    };
    const both = (crc, usd) => [crc ? debtMoney(crc, 'CRC') : '', usd ? debtMoney(usd, 'USD') : ''].filter(Boolean).join(' · ');
    el.innerHTML = groups.map(g => `
        <div class="dmonth">
            <div class="dmonth-head"><span>${escapeHtml(monthLabel(g.key))}</span><span>${both(g.CRC, g.USD)}</span></div>
            ${g.items.map(p => `
                <div class="dpay">
                    <span class="dpay-date">${formatDate(p.date)}</span>
                    <span class="dpay-main">
                        <span>${escapeHtml(p.card_name || '')}</span>
                        <span class="dmuted">${[p.notes ? escapeHtml(p.notes) : '', p.logged_by_hand ? '' : _t('from bank email')].filter(Boolean).join(' · ')}</span>
                    </span>
                    <span class="dpay-amt">${debtMoney(p.amount, p.currency)}</span>
                    ${p.logged_by_hand
                        ? `<button class="icon-btn dpay-del" onclick="removePayment(${p.id})" title="${_t('Delete')}" aria-label="${_t('Delete')}">${ICONS.close}</button>`
                        : '<span></span>'}
                </div>`).join('')}
        </div>`).join('');
}

// One row per imported statement: what it showed and what it cost. Warnings stay visible
// here, since a statement flagged on import is the one whose numbers to double-check.
function renderStatementHistory(list) {
    const section = document.getElementById('statement-history-section');
    section.style.display = list.length ? '' : 'none';
    if (!list.length) return;
    const both = (crc, usd) => {
        const parts = [];
        if (parseFloat(crc) > 0) parts.push(formatCurrency(crc, 'CRC'));
        if (parseFloat(usd) > 0) parts.push(formatCurrency(usd, 'USD'));
        return parts.length ? `<span class="money-value">${parts.join('<br>')}</span>` : '-';
    };
    const monthLabel = (period) => {
        const [y, m] = period.split('-').map(Number);
        return new Date(y, m - 1, 1).toLocaleString(I18N.locale(), { month: 'short', year: 'numeric' });
    };
    document.getElementById('statement-history').innerHTML = `<div class="table-scroll"><table class="dtable statement-history-table">
        <tr><th>${_t('Month')}</th><th>${_t('Card')}</th><th>${_t('Balance at cut')}</th><th>${_t('Interest charged')}</th>
            <th>${_t('Insurance')}</th><th>${_t('Paid this cycle')}</th><th></th></tr>
        ${list.map(st => `<tr>
            <td>${escapeHtml(monthLabel(st.period))}</td>
            <td>${escapeHtml(st.card_name || '••••' + st.account_last4)}
                ${st.status !== 'ok' ? `<br><span class="statement-badge review">${_t('Needs review')}</span>` : ''}</td>
            <td>${both(st.closing_balance_crc, st.closing_balance_usd)}</td>
            <td>${both(st.interest_crc, st.interest_usd)}</td>
            <td>${both(st.insurance_crc, st.insurance_usd)}</td>
            <td>${both(st.payments_crc, st.payments_usd)}</td>
            <td><button class="icon-btn" onclick="removeStatement(${st.id})" title="${_t('Delete')}" aria-label="${_t('Delete')}">${ICONS.trash}</button></td>
        </tr>${st.status !== 'ok' ? `<tr><td colspan="7"><ul class="statement-warnings">${(st.warnings || []).map(w => `<li>${escapeHtml(_t(w))}</li>`).join('')}</ul></td></tr>` : ''}`).join('')}
    </table></div>`;
}

async function removeStatement(id) {
    if (!confirm(_t('Delete this statement? You can upload the PDF again from Settings.'))) return;
    try {
        await API.Statements.remove(id);
        await loadDebt();
    } catch (error) {
        console.error('Delete statement failed:', error);
        showNotification(_t('Failed: {error}', { error: _t(error.message) }), 'error');
    }
}

// ============================================================================
// Advice: a financial check-up and the snapshot export for an AI assistant
// ============================================================================

const ADVICE_STORAGE_KEY = 'adviceOptions';
let adviceFocus = [];   // focus keys in the order they were picked = priority

function adviceFocusOptions() {
    return [
        { key: 'debt', title: _t('Get out of debt'), desc: _t('Payoff order, interest, card insurance and Tasa Cero.') },
        { key: 'spending', title: _t('Spend less and organize my month'), desc: _t('Fixed vs flexible costs, leaks, budgets and yearly costs like the marchamo.') },
        { key: 'emergency', title: _t('Build an emergency fund'), desc: _t('How much, where to keep it and by when.') },
        { key: 'invest', title: _t('Save and invest'), desc: _t('Pensions (ROP, FCL, voluntary), CDPs, funds and bonds, once the basics are covered.') },
        { key: 'goal', title: _t('Save for a big goal'), desc: _t('A home, a car, studies or a trip: how much per month and by when.') },
    ];
}

function loadAdviceOptions() {
    try {
        const saved = JSON.parse(localStorage.getItem(ADVICE_STORAGE_KEY) || '{}');
        const known = adviceFocusOptions().map(o => o.key);
        adviceFocus = (saved.focus || []).filter(k => known.includes(k));
        document.getElementById('advice-savings').value = saved.savings || '';
        document.getElementById('advice-debts').value = saved.debts || '';
        document.getElementById('advice-notes').value = saved.notes || '';
        document.getElementById('export-transactions').checked = !!saved.merchants;
    } catch (error) {
        console.error('Could not read saved advice options:', error);
    }
}

function saveAdviceOptions() {
    localStorage.setItem(ADVICE_STORAGE_KEY, JSON.stringify({
        focus: adviceFocus,
        savings: document.getElementById('advice-savings').value,
        debts: document.getElementById('advice-debts').value,
        notes: document.getElementById('advice-notes').value,
        merchants: document.getElementById('export-transactions').checked,
    }));
}

function renderAdviceFocus() {
    document.getElementById('advice-focus').innerHTML = adviceFocusOptions().map(o => {
        const rank = adviceFocus.indexOf(o.key) + 1;
        return `<button type="button" class="advice-option${rank ? ' selected' : ''}" aria-pressed="${rank ? 'true' : 'false'}"
                        onclick="toggleAdviceFocus('${o.key}')">
                    <span class="advice-rank" aria-hidden="true">${rank || ''}</span>
                    <span class="advice-option-text">
                        <span class="advice-option-title">${escapeHtml(o.title)}</span>
                        <span class="advice-option-desc">${escapeHtml(o.desc)}</span>
                    </span>
                </button>`;
    }).join('');
}

function toggleAdviceFocus(key) {
    adviceFocus = adviceFocus.includes(key) ? adviceFocus.filter(k => k !== key) : [...adviceFocus, key];
    saveAdviceOptions();
    renderAdviceFocus();
}

function loadAdvice() {
    loadAdviceOptions();
    renderAdviceFocus();
}

function adviceQuery(format, withMerchants) {
    const params = new URLSearchParams({
        format,
        include_transactions: String(withMerchants),
        focus: adviceFocus.join(','),
        lang: I18N.lang(),
    });
    const savings = document.getElementById('advice-savings').value.trim();
    const debts = document.getElementById('advice-debts').value.trim();
    const notes = document.getElementById('advice-notes').value.trim();
    if (savings) params.set('savings_crc', savings);
    if (debts) params.set('other_debts', debts);
    if (notes) params.set('notes', notes);
    return params.toString();
}

// The snapshot is a file download from the API (Content-Disposition: attachment). Fetched,
// not navigated to, so it also works in the browser-only build, whose API isn't a server.
async function downloadSnapshot(format) {
    const withTransactions = document.getElementById('export-transactions').checked;
    try {
        const response = await fetch(`/api/export/snapshot?${adviceQuery(format, withTransactions)}`);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const disposition = response.headers.get('Content-Disposition') || '';
        const name = (disposition.match(/filename="?([^";]+)"?/) || [])[1] || `snapshot.${format}`;
        const link = document.createElement('a');
        link.href = URL.createObjectURL(await response.blob());
        link.download = name;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(link.href), 10000);
    } catch (error) {
        console.error('Download snapshot failed:', error);
        showNotification(_t('Could not download the snapshot'), 'error');
    }
}

// Copy the snapshot as text, ready to paste into a conversation (no file involved).
async function copySnapshot() {
    const withTransactions = document.getElementById('export-transactions').checked;
    try {
        const response = await fetch(`/api/export/snapshot?${adviceQuery('md', withTransactions)}`);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        await navigator.clipboard.writeText(await response.text());
        showNotification(_t('Copied - paste it into the conversation'), 'success');
    } catch (error) {
        console.error('Copy snapshot failed:', error);
        showNotification(_t('Could not copy - use Download instead'), 'error');
    }
}

async function submitPayment(event) {
    event.preventDefault();
    const btn = document.getElementById('payment-submit');
    btn.disabled = true;
    try {
        await API.Debt.logPayment({
            card_id: parseInt(document.getElementById('payment-card').value),
            amount: document.getElementById('payment-amount').value,
            currency: document.getElementById('payment-currency').value,
            date: document.getElementById('payment-date').value,
            notes: document.getElementById('payment-notes').value || null,
        });
        document.getElementById('payment-amount').value = '';
        document.getElementById('payment-notes').value = '';
        togglePaymentForm(false);
        showNotification(_t('Payment logged'), 'success');
        await loadDebt();
    } catch (error) {
        console.error('Log payment failed:', error);
        showNotification(_t('Failed: {error}', { error: _t(error.message) }), 'error');
    } finally {
        btn.disabled = false;
    }
}

async function removePayment(id) {
    try {
        await API.Debt.deletePayment(id);
        await loadDebt();
    } catch (error) {
        console.error('Delete payment failed:', error);
        showNotification(_t('Failed: {error}', { error: _t(error.message) }), 'error');
    }
}

// What card debt costs. The headline looks forward: interest only on statement amounts
// still unpaid (a card paid in full costs nothing) plus insurance. The statement's own
// figure is history and stays as a hint; the trend chart compares statements.
function renderCostOfDebt(d) {
    const el = document.getElementById('debt-cost');
    document.getElementById('debt-cost-section').hidden = !d;
    if (!d) {
        el.innerHTML = '';
        return;
    }
    if (!d.has_data) {
        el.innerHTML = `<div class="dempty"><strong>${_t('What does your debt cost?')}</strong>
            <span class="dmuted">${_t('Upload your credit card statements from the Dashboard to see how much interest and insurance you pay each month.')}</span>
            <a href="/settings" onclick="event.preventDefault(); showView('settings')">${_t('Go to Settings')}</a></div>`;
        return;
    }
    const num = (v) => parseFloat(v) || 0;
    const money = (v, cur = 'CRC') => `<span class="money-value">${formatCurrency(v, cur)}</span>`;
    const pct = (v, digits = 1) => `${num(v).toFixed(digits)}%`;
    const interest = num(d.projected_interest_crc);
    const insurance = num(d.insurance_crc);
    const forward = num(d.forward_cost_crc);
    const atRisk = num(d.interest_at_risk_crc);
    const income = num(d.monthly_income_crc);

    const headline = interest > 0.5
        ? _t('Right now your card debt costs {amount} a month', { amount: money(forward) })
        : (insurance > 0
            ? _t('No interest right now - only {amount} a month of insurance', { amount: money(insurance) })
            : _t('Your cards cost nothing right now'));
    const parts = [];
    if (interest > 0.5) parts.push(_t('interest on what is still unpaid from the statements {amount}', { amount: money(interest) }));
    if (insurance > 0) parts.push(_t('insurance {amount}', { amount: money(insurance) }));

    const stat = (label, value, hint = '') => `<div class="dstat"><div class="dstat-label">${label}</div>
        <div class="dstat-value">${value}</div>${hint ? `<div class="dstat-hint">${hint}</div>` : ''}</div>`;
    const stats = [
        stat(_t('Total debt'), money(d.total_debt_crc), `${formatCurrency(d.debt_crc, 'CRC')} + ${formatCurrency(d.debt_usd, 'USD')}`),
        stat(_t('Cost per year'), money(forward * 12), _t('if nothing changes')),
    ];
    if (income > 0) stats.push(stat(_t('Share of your income'), pct(forward / income * 100), _t('goes to interest and insurance')));
    if (atRisk > 0.5) stats.push(stat(_t('If the next statements are not paid in full'), `${money(atRisk + insurance)}<span class="dmuted"> /${_t('month')}</span>`,
        _t('interest on everything owed today')));

    const rates = (c) => {
        const r = [];
        if (c.apr_crc != null) r.push(`₡ ${pct(c.apr_crc, 2)}`);
        if (c.apr_usd != null) r.push(`$ ${pct(c.apr_usd, 2)}`);
        return r.length ? r.join('<br>') : `<span class="dmuted">${_t('unknown')}</span>`;
    };
    const unpaid = (c) => {
        if (c.status === 'paid') return `<span class="dok">${_t('Paid in full')}</span>`;
        const parts = [];
        if (num(c.unpaid_crc) > 0) parts.push(money(c.unpaid_crc));
        if (num(c.unpaid_usd) > 0) parts.push(money(c.unpaid_usd, 'USD'));
        const due = c.cash_due_date ? `<br><span class="dmuted">${_t('due {date}', { date: formatDate(c.cash_due_date) })}</span>` : '';
        return (parts.join('<br>') || '—') + due;
    };
    const verified = (c) => c.terms_verified_on
        ? `<br><span class="dmuted" title="${escapeHtml(c.terms_source || '')}">${_t('rates verified {date}', { date: formatDate(c.terms_verified_on) })}</span>`
        : `<br><span class="dmuted">${_t('rates not verified')}</span>`;
    const cardRows = d.cards.map(c => `<tr>
        <td>${escapeHtml(c.name)}${verified(c)}</td>
        <td>${unpaid(c)}</td>
        <td>${rates(c)}</td>
        <td>${num(c.interest_now_crc) > 0.5 ? money(c.interest_now_crc) : '<span class="dmuted">₡0</span>'}
            ${num(c.insurance_crc) > 0 ? `<br><span class="dmuted">+ ${formatCurrency(c.insurance_crc, 'CRC')} ${_t('insurance')}</span>` : ''}</td>
        <td>${num(c.interest_if_not_paid_crc) > 0.5 ? money(c.interest_if_not_paid_crc) : '<span class="dmuted">—</span>'}</td>
    </tr>`).join('');

    const advice = [];
    if (d.highest_rate_currency && d.apr_crc != null && d.apr_usd != null && num(d.apr_crc) !== num(d.apr_usd)) {
        const hi = d.highest_rate_currency;
        advice.push(_t('{hi} debt costs {hiRate} a year against {loRate} on {lo} - put extra money toward the {hi} balance first.', {
            hi, lo: hi === 'CRC' ? 'USD' : 'CRC',
            hiRate: pct(hi === 'CRC' ? d.apr_crc : d.apr_usd, 2), loRate: pct(hi === 'CRC' ? d.apr_usd : d.apr_crc, 2),
        }));
    }
    if (insurance > 0) {
        advice.push(_t('{amount} a month is optional insurance and services billed to the card - cancel what you did not choose on purpose.', { amount: money(insurance) }));
    }
    if (d.statements_needing_review > 0) {
        advice.push(_t('{n} statement(s) were flagged when imported - these numbers may be incomplete. Upload the PDF again after fixing the card, or send it to be checked.', { n: d.statements_needing_review }));
    }

    el.innerHTML = `
        <div class="dcost">
            <p class="dcost-headline">${headline}</p>
            <p class="dmuted dcost-sub">${parts.length ? (([first, ...rest]) => first.toUpperCase() + rest.join(''))(parts.join(' + ')) + '. ' : ''}${_t('Your {period} statements charged {amount} (interest + insurance). Dollars at ₡{rate}.', {
                period: d.period, amount: money(d.monthly_cost_crc), rate: num(d.usd_to_crc_rate),
            })}</p>
            <div class="dstats dcost-stats">${stats.join('')}</div>
            <div class="table-scroll"><table class="dtable dcost-table">
                <thead><tr><th>${_t('Card')}</th><th>${_t('Unpaid from the statement')}</th><th>${_t('Annual rate')}</th>
                    <th>${_t('Interest per month now')}</th><th>${_t('If the next one is not paid in full')}</th></tr></thead>
                <tbody>${cardRows}</tbody>
            </table></div>
            ${advice.length ? `<ul class="debt-advice">${advice.map(a => `<li>${a}</li>`).join('')}</ul>` : ''}
            <div id="debt-cost-chart"></div>
        </div>`;

    if (d.history.length >= 2) {
        renderChart('#debt-cost-chart', {
            series: [
                { name: _t('Interest'), data: d.history.map(h => Math.round(num(h.interest_crc))) },
                { name: _t('Insurance'), data: d.history.map(h => Math.round(num(h.insurance_crc))) },
            ],
            chart: { type: 'bar', stacked: true, height: 220, toolbar: { show: false } },
            xaxis: { categories: d.history.map(h => h.period) },
            yaxis: { labels: { formatter: (v) => v.toLocaleString(I18N.locale()) } },
            dataLabels: { enabled: false },
            colors: ['#4F46E5', '#C7D2FE'],
        });
    } else {
        document.getElementById('debt-cost-chart').innerHTML =
            `<p class="dmuted">${_t('Upload more months of statements to see the trend - the goal is for this bar to shrink.')}</p>`;
    }
}

// Top of the Cards view: what is left to pay on each credit card (from its latest
// statement, minus payments since) and the new charges that go on the next one.
function renderCardsDue(positions, cards) {
    const el = document.getElementById('cards-due');
    if (!positions.length) {
        el.hidden = true;
        return;
    }
    el.hidden = false;
    const byId = Object.fromEntries(cards.map(c => [c.id, c]));
    const order = { unpaid: 0, minimum_paid: 1, paid: 2 };
    const sorted = [...positions].sort((a, b) =>
        (order[a.status] ?? 0) - (order[b.status] ?? 0) || (a.days_left ?? 999) - (b.days_left ?? 999));

    const rows = sorted.map(p => {
        const card = byId[p.card_id] || {};
        const paid = p.status === 'paid';
        const toPay = paid
            ? `<span class="due-done">✓ ${_t('Nothing left to pay')}</span>`
            : debtStack(p.remaining_cash_crc, p.remaining_cash_usd);
        // The minimum still due, only while it isn't covered yet.
        const minimum = p.status !== 'unpaid' ? '' : [['CRC', p.remaining_min_crc], ['USD', p.remaining_min_usd]]
            .filter(([, v]) => debtNum(v) > 0).map(([c, v]) => debtMoney(v, c)).join(' + ');
        const hasNew = debtNum(p.purchases_since_crc) > 0 || debtNum(p.purchases_since_usd) > 0;
        return `<div class="due-row${paid ? ' is-paid' : ''}">
            <div class="due-card">
                <span class="due-swatch" style="background:${escapeHtml(card.color || '#4F46E5')}"></span>
                <div>
                    <div class="due-name">${escapeHtml(p.card_name)}</div>
                    <div class="due-when">${debtDueText(p) || '&nbsp;'}</div>
                </div>
            </div>
            <div class="due-cell">
                <div class="due-label">${_t('To pay')}</div>
                <div class="due-value">${toPay}</div>
                ${minimum ? `<div class="due-sub">${_t('Minimum')}: ${minimum}</div>` : ''}
            </div>
            <div class="due-cell">
                <div class="due-label">${_t('New charges since the cut')}</div>
                <div class="due-value due-value-soft">${hasNew ? debtStack(p.purchases_since_crc, p.purchases_since_usd) : `<span class="dmuted">—</span>`}</div>
                <div class="due-sub">${_t('Go on the next statement')}</div>
            </div>
            <div class="due-actions">
                ${paid ? '' : `<button class="btn btn-secondary btn-sm" onclick="logPaymentFromCards(${p.card_id})">${_t('Log payment')}</button>`}
            </div>
        </div>`;
    }).join('');

    el.innerHTML = `<header class="due-head">
            <div>
                <h3>${_t('Payments and charges')}</h3>
                <p>${_t("From each card's latest statement, minus what you have paid since.")}</p>
            </div>
            <a href="/debt" data-go="debt" class="due-more">${_t('Payments & plan')} →</a>
        </header>
        <div class="due-list">${rows}</div>`;
}

async function logPaymentFromCards(cardId) {
    await showView('debt');
    openPaymentFormFor(cardId);
}

function renderCards(cards) {
    const container = document.getElementById('cards-grid');

    if (cards.length === 0) {
        container.innerHTML = `
            <div class="cards-empty">
                <div class="cards-empty-icon">${ICONS.card}</div>
                <div class="cards-empty-text">${_t('No cards yet')}</div>
                <button class="btn btn-primary" onclick="showAddCardModal()">${_t('Add Your First Card')}</button>
            </div>
        `;
        return;
    }

    container.innerHTML = cards.map(card => {
        const cardGradient = getCardGradient(card.color);
        const currencies = [];
        if (card.supports_crc) currencies.push('CRC');
        if (card.supports_usd) currencies.push('USD');

        return `
            <div class="credit-card" style="background: ${cardGradient};" onclick="editCard(${card.id})">
                <div class="card-actions">
                    ${card.card_type !== 'debit' ? `<button class="card-action-btn payoff-btn" onclick="event.stopPropagation(); showPayoffPlan(${card.id})" title="${_t('Payoff Plan')}" aria-label="${_t('Payoff Plan')}">${ICONS.plan}</button>` : ''}
                    ${card.cutoff_day ? `<button class="card-action-btn" onclick="event.stopPropagation(); showBillingCycles(${card.id})" title="${_t('Billing Cycles')}" aria-label="${_t('Billing Cycles')}">${ICONS.calendar}</button>` : ''}
                    <button class="card-action-btn" onclick="event.stopPropagation(); editCard(${card.id})" title="${_t('Edit')}" aria-label="${_t('Edit')}">${ICONS.edit}</button>
                    <button class="card-action-btn" onclick="event.stopPropagation(); deleteCard(${card.id})" title="${_t('Delete')}" aria-label="${_t('Delete')}">${ICONS.trash}</button>
                </div>
                <div class="card-header">
                    <div class="card-type">${escapeHtml(card.card_type || 'credit')}</div>
                    <div class="card-bank">${escapeHtml(card.bank || '')}</div>
                </div>
                <div class="card-number-section">
                    <div class="card-number">${maskCardNumber(card.last_four)}</div>
                </div>
                <div class="card-footer">
                    <div class="card-name">${escapeHtml(card.name)}</div>
                    <div class="card-meta">
                        ${card.cutoff_day ? `<div class="card-due">${_t('Cuts on the {day}', { day: dayOrdinal(card.cutoff_day) })}</div>` : ''}
                        <div class="card-currencies">
                            ${currencies.map(c => `<span class="currency-badge">${c}</span>`).join('')}
                        </div>
                    </div>
                </div>
            </div>
        `;
    }).join('');
}

// ============================================================================
// Card Payoff Plan
// ============================================================================

const PAYOFF_MAX_MONTHS = 600;
let currentPayoffCardId = null;
let currentPayoffAvgSpend = { CRC: 0, USD: 0 };
let currentPayoffInstallments = { CRC: [], USD: [] };

let currentPayoffStatement = null;
let currentPayoffAvgDays = 0;

function payoffSpendHintHtml(currency, asOf) {
    return _t('Recent average: {amount}/month (last {days} days, not counting Tasa Cero). Leave blank to use it.', {
        amount: `<span class="money-value">${formatCurrency(currentPayoffAvgSpend[currency], currency)}</span>`,
        days: currentPayoffAvgDays,
    }) + installmentsHint(currentPayoffInstallments[currency], asOf, currency);
}

async function showPayoffPlan(cardId) {
    try {
        const card = allCards.find(c => c.id === cardId) || await API.Cards.getById(cardId);
        let data = await API.Cards.getPayoffPlan(cardId);
        currentPayoffCardId = cardId;
        currentPayoffStatement = data.statement;

        // No plan yet but there is a statement: start from the bank's own numbers
        // (balance, interest rate, minimum payment) instead of a blank form.
        let plan = data.plan || {};
        let hint = '';
        if (!data.plan && data.statement) {
            plan = planFromStatement(data.statement, {});
            data = await API.Cards.getPayoffPlan(cardId, plan.balance_as_of);
            hint = _t('Filled in from your {period} statement: balance, interest rate and minimum payment. Change the payment to see what paying more does.', { period: data.statement.period });
        } else if (data.plan && !data.plan.auto_update && data.statement && (data.statement.as_of || data.statement.cut_date) > data.plan.balance_as_of) {
            hint = `${_t('Your {period} statement is newer than this plan.', { period: data.statement.period })}
                <button type="button" class="btn btn-secondary" onclick="applyStatementToPayoff()">${_t('Update balance and rates from the statement')}</button>`;
        }
        document.getElementById('payoff-statement-hint').innerHTML = hint ? `<p class="field-hint">${hint}</p>` : '';

        currentPayoffAvgSpend = {
            CRC: parseFloat(data.avg_monthly_spend_crc),
            USD: parseFloat(data.avg_monthly_spend_usd),
        };
        currentPayoffInstallments = {
            CRC: data.scheduled_installments_crc.map(parseFloat),
            USD: data.scheduled_installments_usd.map(parseFloat),
        };
        currentPayoffAvgDays = data.avg_based_on_days;

        document.getElementById('payoff-modal-title').textContent = `${card.name} - ${_t('Payoff Plan')}`;
        document.getElementById('payoff-delete-btn').style.display = data.plan ? '' : 'none';

        document.getElementById('payoff-as-of').value = plan.balance_as_of || formatDateForInput(new Date());

        const auto = document.getElementById('payoff-auto');
        auto.checked = !!plan.auto_update;
        auto.disabled = !data.statement;
        document.getElementById('payoff-auto-row').title = data.statement ? '' : _t('Upload a statement for this card to turn this on.');

        for (const currency of ['CRC', 'USD']) {
            const c = currency.toLowerCase();
            const num = (v) => (v === null || v === undefined) ? '' : parseFloat(v);
            document.getElementById(`payoff-balance-${c}`).value = num(plan[`balance_${c}`]) || 0;
            document.getElementById(`payoff-rate-${c}`).value = num(plan[`annual_rate_${c}`]) || 0;
            document.getElementById(`payoff-payment-${c}`).value = num(plan[`monthly_payment_${c}`]) || 0;

            const spendInput = document.getElementById(`payoff-spend-${c}`);
            spendInput.value = num(plan[`monthly_spend_${c}`]);
            spendInput.placeholder = currentPayoffAvgSpend[currency].toFixed(2);
            document.getElementById(`payoff-spend-hint-${c}`).innerHTML = payoffSpendHintHtml(currency, plan.balance_as_of);
        }

        setPayoffAutoLock(auto.checked);
        renderPayoffProjection();

        document.getElementById('modal-overlay').style.display = 'block';
        document.getElementById('modal-payoff').style.display = 'block';
    } catch (error) {
        console.error('Failed to load payoff plan:', error);
        showNotification(_t('Failed to load payoff plan'), 'error');
    }
}

// A payoff-plan form state taken from a statement. `keep` supplies the payments/spend to
// preserve; with nothing to keep, the monthly payment starts at the statement's minimum.
function planFromStatement(st, keep) {
    const plan = {
        balance_as_of: st.as_of || st.cut_date,
        balance_crc: st.balance_crc, balance_usd: st.balance_usd,
        annual_rate_crc: st.annual_rate_crc, annual_rate_usd: st.annual_rate_usd,
        monthly_payment_crc: st.min_payment_crc, monthly_payment_usd: st.min_payment_usd,
        monthly_spend_crc: null, monthly_spend_usd: null,
    };
    return { ...plan, ...keep };
}

// "Update from statement" in an existing plan: take the new balance, rates and date,
// keep the payment and spending the user chose.
async function applyStatementToPayoff() {
    const st = currentPayoffStatement;
    if (!st) return;
    const keep = {};
    for (const c of ['crc', 'usd']) {
        keep[`monthly_payment_${c}`] = parseFloat(document.getElementById(`payoff-payment-${c}`).value) || 0;
        const spend = document.getElementById(`payoff-spend-${c}`).value;
        keep[`monthly_spend_${c}`] = spend === '' ? null : parseFloat(spend);
    }
    const plan = planFromStatement(st, keep);
    try {
        const data = await API.Cards.getPayoffPlan(currentPayoffCardId, plan.balance_as_of);
        currentPayoffInstallments = {
            CRC: data.scheduled_installments_crc.map(parseFloat),
            USD: data.scheduled_installments_usd.map(parseFloat),
        };
        document.getElementById('payoff-as-of').value = plan.balance_as_of;
        for (const currency of ['CRC', 'USD']) {
            const c = currency.toLowerCase();
            document.getElementById(`payoff-balance-${c}`).value = parseFloat(plan[`balance_${c}`]) || 0;
            document.getElementById(`payoff-rate-${c}`).value = parseFloat(plan[`annual_rate_${c}`]) || 0;
            document.getElementById(`payoff-spend-hint-${c}`).innerHTML = payoffSpendHintHtml(currency, plan.balance_as_of);
        }
        document.getElementById('payoff-statement-hint').innerHTML =
            `<p class="field-hint">${_t('Updated from your {period} statement. Save the plan to keep it.', { period: st.period })}</p>`;
        renderPayoffProjection();
    } catch (error) {
        console.error('Failed to apply statement:', error);
        showNotification(_t('Failed: {error}', { error: _t(error.message) }), 'error');
    }
}

// With automatic updates on, balance, rate and date come from the statement and payments,
// so those fields are read-only; payment and spending stay editable.
function setPayoffAutoLock(on) {
    const ids = ['payoff-as-of', 'payoff-balance-crc', 'payoff-balance-usd', 'payoff-rate-crc', 'payoff-rate-usd'];
    ids.forEach(id => {
        const input = document.getElementById(id);
        input.readOnly = on;
        input.classList.toggle('input-locked', on);
    });
}

async function onPayoffAutoChange() {
    const on = document.getElementById('payoff-auto').checked;
    if (on) await applyStatementToPayoff();
    setPayoffAutoLock(on);
    if (on) {
        document.getElementById('payoff-statement-hint').innerHTML =
            `<p class="field-hint">${_t('Taken from your {period} statement less the payments since. Save the plan to keep it updating.', { period: currentPayoffStatement.period })}</p>`;
    }
}

function readPayoffInputs(currency) {
    const c = currency.toLowerCase();
    const val = (id) => parseFloat(document.getElementById(id).value);
    const spendRaw = document.getElementById(`payoff-spend-${c}`).value;
    return {
        balance: val(`payoff-balance-${c}`) || 0,
        annualRate: val(`payoff-rate-${c}`) || 0,
        payment: val(`payoff-payment-${c}`) || 0,
        spend: spendRaw === '' ? currentPayoffAvgSpend[currency] : (parseFloat(spendRaw) || 0),
        spendIsAverage: spendRaw === '',
        installments: currentPayoffInstallments[currency],
    };
}

function installmentsHint(installments, asOf, currency) {
    const total = installments.reduce((a, b) => a + b, 0);
    if (total <= 0) return '';
    const first = installments.findIndex(v => v > 0);
    const money = (v) => `<span class="money-value">${formatCurrency(v, currency)}</span>`;
    return '<br>' + _t('Plus {total} of remaining Tasa Cero cuotas ({first} in {firstMonth}, last one in {lastMonth}).', {
        total: money(total),
        first: money(installments[first]),
        firstMonth: payoffMonthLabel(asOf || formatDateForInput(new Date()), first + 1),
        lastMonth: payoffMonthLabel(asOf || formatDateForInput(new Date()), installments.length),
    });
}

/**
 * Month-by-month projection: each month the balance accrues interest, new
 * spending is added, then the payment comes off. Month 1 is the month of
 * the "as of" date (keep in sync with project_payments() in payoff.py).
 * installments[i] = Tasa Cero charges in month i+1, on top of `spend`.
 * "Paid off" = the interest-bearing balance reaches zero; any cuotas after
 * that are 0% and just get paid as they come (payoff.py keeps simulating
 * them, which nets to zero debt for budgets).
 * @returns {{months: number|null, totalInterest: number, schedule: Array}}
 *          months=null if the balance never reaches zero.
 */
function simulatePayoff({ balance, annualRate, payment, spend, installments = [] }) {
    const r = annualRate / 100 / 12;
    const schedule = [];
    let totalInterest = 0;

    for (let month = 1; month <= PAYOFF_MAX_MONTHS; month++) {
        const interest = balance * r;
        totalInterest += interest;
        const charges = spend + (installments[month - 1] || 0);
        const owed = balance + interest + charges;
        const paid = Math.min(payment, owed);
        const prevBalance = balance;
        balance = owed - paid;
        schedule.push({ month, interest, charges, paid, balance });

        const cuotasDone = month >= installments.length;
        if (balance <= 0.005) {
            return { months: month, totalInterest, schedule };
        }
        // Not shrinking with no cuotas left to end - it never will at this payment.
        if (balance >= prevBalance && cuotasDone && month > installments.length) {
            return { months: null, totalInterest, schedule };
        }
    }
    return { months: null, totalInterest, schedule };
}

/** Fixed monthly payment that clears the balance in `n` months, covering
 *  new spending and Tasa Cero cuotas along the way (binary search, since
 *  uneven cuotas rule out a closed-form formula). */
function paymentToClearIn(n, inputs) {
    const cleared = (payment) => {
        const result = simulatePayoff({ ...inputs, payment });
        return result.months !== null && result.months <= n;
    };
    let low = 0;
    let high = inputs.balance + (inputs.spend + Math.max(0, ...(inputs.installments || [0]))) * n * 2 + 1;
    for (let i = 0; i < 60; i++) {
        const mid = (low + high) / 2;
        if (cleared(mid)) high = mid; else low = mid;
    }
    return high;
}

function payoffMonthLabel(asOf, monthsAhead) {
    const d = parseDate(asOf);
    return new Date(d.getFullYear(), d.getMonth() + monthsAhead - 1, 1)
        .toLocaleString(I18N.locale(), { month: 'long', year: 'numeric' });
}

function renderPayoffProjection() {
    const asOf = document.getElementById('payoff-as-of').value || formatDateForInput(new Date());

    for (const currency of ['CRC', 'USD']) {
        const c = currency.toLowerCase();
        const container = document.getElementById(`payoff-result-${c}`);
        const inputs = readPayoffInputs(currency);
        const money = (v) => `<span class="money-value">${formatCurrency(v, currency)}</span>`;

        const cuotasLeft = inputs.installments.reduce((a, b) => a + b, 0);
        if (inputs.balance <= 0 && cuotasLeft <= 0) {
            container.innerHTML = `<p class="field-hint">${_t('Nothing owed in this currency.')}</p>`;
            continue;
        }

        const firstInterest = inputs.balance * inputs.annualRate / 100 / 12;
        const result = simulatePayoff(inputs);
        let headline;

        if (result.months === null) {
            headline = `
                <div class="payoff-headline payoff-bad">${_t('Never paid off at this rate')}</div>
                <p class="payoff-detail">${_t('Each month adds {interest} interest + {spend} new spending{cuotas}, so you need to pay more than {needed}{plusCuotas} just for the balance to start going down.', {
                    interest: money(firstInterest),
                    spend: money(inputs.spend),
                    cuotas: cuotasLeft > 0 ? _t(' + Tasa Cero cuotas ({amount} this month)', { amount: money(inputs.installments[0] || 0) }) : '',
                    needed: money(firstInterest + inputs.spend),
                    plusCuotas: cuotasLeft > 0 ? _t(' plus cuotas') : '',
                })}</p>
            `;
        } else {
            const months = result.months;
            const laterCuotas = inputs.installments.slice(months).reduce((a, b) => a + b, 0);
            headline = `
                <div class="payoff-headline payoff-good">${_t('Paid off by {month}', { month: payoffMonthLabel(asOf, months) })}</div>
                ${laterCuotas > 0 ? `<p class="payoff-detail">${_t('After that, only 0% Tasa Cero cuotas are left ({amount} until {month}) - no more interest.', {
                    amount: money(laterCuotas),
                    month: payoffMonthLabel(asOf, inputs.installments.length),
                })}</p>` : ''}
                <p class="payoff-detail">${_tp(months, '{n} payment', '{n} payments')} -
                ${_t('{amount} total interest', { amount: money(result.totalInterest) })}
                ${inputs.payment > 0 ? _t('({pct}% of what you pay toward the debt)', { pct: Math.round(result.totalInterest / (inputs.balance + result.totalInterest) * 100) }) : ''}.</p>
            `;
        }

        const targets = [6, 12, 24].map(n => `
            <li>${_t('{n} months: {amount}/month', { n, amount: money(paymentToClearIn(n, inputs)) })}</li>
        `).join('');

        const rows = result.schedule.slice(0, 60).map(s => `
            <tr>
                <td>${payoffMonthLabel(asOf, s.month)}</td>
                <td class="money-value">${formatCurrency(s.charges, currency)}</td>
                <td class="money-value">${formatCurrency(s.interest, currency)}</td>
                <td class="money-value">${formatCurrency(s.paid, currency)}</td>
                <td class="money-value">${formatCurrency(Math.max(s.balance, 0), currency)}</td>
            </tr>
        `).join('');

        const keeping = inputs.spendIsAverage
            ? (cuotasLeft > 0 ? _t('To be debt-free in (keeping your average spending, cuotas included):') : _t('To be debt-free in (keeping your average spending):'))
            : (cuotasLeft > 0 ? _t('To be debt-free in (keeping this spending, cuotas included):') : _t('To be debt-free in (keeping this spending):'));

        container.innerHTML = `
            ${headline}
            <p class="payoff-detail">${keeping}</p>
            <ul class="payoff-targets">${targets}</ul>
            <details class="payoff-schedule">
                <summary>${_t('Month-by-month')}</summary>
                <table>
                    <thead><tr><th>${_t('Month')}</th><th>${_t('New Charges')}</th><th>${_t('Interest')}</th><th>${_t('Payment')}</th><th>${_t('Owed After')}</th></tr></thead>
                    <tbody>${rows}</tbody>
                </table>
            </details>
        `;
    }
}

async function savePayoffPlan(event) {
    event.preventDefault();

    const planData = {
        balance_as_of: document.getElementById('payoff-as-of').value,
        auto_update: document.getElementById('payoff-auto').checked,
    };
    for (const currency of ['CRC', 'USD']) {
        const c = currency.toLowerCase();
        const inputs = readPayoffInputs(currency);
        planData[`balance_${c}`] = inputs.balance;
        planData[`annual_rate_${c}`] = inputs.annualRate;
        planData[`monthly_payment_${c}`] = inputs.payment;
        planData[`monthly_spend_${c}`] = inputs.spendIsAverage ? null : inputs.spend;
    }

    try {
        await API.Cards.savePayoffPlan(currentPayoffCardId, planData);
        closeModal();
        showNotification(_t('Payoff plan saved'), 'success');
        if (currentView === 'budgets') await loadBudgets();
        if (currentView === 'debt') await loadDebt();
    } catch (error) {
        console.error('Failed to save payoff plan:', error);
        showNotification(_t('Failed to save payoff plan: {error}', { error: _t(error.message) }), 'error');
    }
}

async function deletePayoffPlan() {
    if (!confirm(_t('Delete this payoff plan?'))) return;

    try {
        await API.Cards.deletePayoffPlan(currentPayoffCardId);
        closeModal();
        showNotification(_t('Payoff plan deleted'), 'success');
        if (currentView === 'budgets') await loadBudgets();
        if (currentView === 'debt') await loadDebt();
    } catch (error) {
        console.error('Failed to delete payoff plan:', error);
        showNotification(_t('Failed to delete payoff plan'), 'error');
    }
}

// ============================================================================
// Transactions View
// ============================================================================

// "Until today" (default) hides future-dated rows like upcoming Tasa Cero
// cuotas; "All" shows them too.
let showUpcomingTransactions = false;

function setTransactionsScope(showUpcoming) {
    showUpcomingTransactions = showUpcoming;
    document.getElementById('tx-include-upcoming').checked = showUpcoming;
    loadTransactions(currentFilters, 0);
}

// Tabs split card movements by what they mean for the money:
//   spending - purchases (categorized; what budgets/analytics count)
//   payments - card payments + point redemptions (lower debt, no category)
//   income   - paychecks/bonuses (IncomeEntry rows, logged by hand)
//   all      - every card movement
const TX_TAB_TYPE = { spending: 'purchase', payments: 'payment', all: null };
let transactionsTab = localStorage.getItem('txTab') || 'spending';

async function setTransactionsTab(tab) {
    if (!['spending', 'payments', 'income', 'recurring', 'all'].includes(tab)) tab = 'spending';
    transactionsTab = tab;
    try { localStorage.setItem('txTab', tab); } catch (e) { /* private mode */ }

    const view = document.getElementById('view-transactions');
    view.dataset.tab = tab;
    view.querySelectorAll('[data-tx-tab]').forEach(b => {
        const on = b.dataset.txTab === tab;
        b.classList.toggle('active', on);
        b.setAttribute('aria-selected', on);
    });
    view.querySelectorAll('[data-tx-only]').forEach(el => { el.hidden = el.dataset.txOnly !== tab; });
    view.querySelectorAll('[data-tx-hide]').forEach(el => { el.hidden = el.dataset.txHide.split(' ').includes(tab); });

    await loadTransactions(tab === 'income' ? {} : currentFilters, 0);
}

function addForCurrentTab() {
    if (transactionsTab === 'income') return showIncomeModal();
    if (transactionsTab === 'recurring') return showSubscriptionModal();
    showAddTransactionModal(transactionsTab === 'payments' ? 'payment' : 'purchase');
}

// Purchase, card payment or points redemption (a credit the bank applies to the card).
function transactionKind(t) {
    if (t.transaction_type === 'purchase') return 'purchase';
    return /^redenci[oó]n/i.test(t.commerce_name || '') ? 'redemption' : 'card_payment';
}

const KIND_LABELS = { purchase: 'Purchase', card_payment: 'Card payment', redemption: 'Points redemption' };

function kindBadge(t) {
    const kind = transactionKind(t);
    return `<span class="kind-badge kind-${kind}">${escapeHtml(_t(KIND_LABELS[kind]))}</span>`;
}

// Card payments come in nameless (bank email) or as the hand-logged placeholder.
function transactionTitle(t) {
    const kind = transactionKind(t);
    if (kind === 'card_payment') {
        const manual = t.commerce_name === 'Card payment (logged by hand)';
        return `${escapeHtml(_t('Card payment'))}<span class="tx-sub">${escapeHtml(
            manual ? _t('Logged by hand') : (t.commerce_name || _t('From the bank'))
        )}</span>`;
    }
    if (kind === 'redemption') {
        const plan = (t.commerce_name.match(/\((.+)\)/) || [])[1];
        return `${escapeHtml(_t('Points redemption'))}${plan ? `<span class="tx-sub">${escapeHtml(plan)}</span>` : ''}`;
    }
    return escapeHtml(t.commerce_name || _t('Unknown'));
}

async function loadTransactions(filters = {}, page = 0) {
    if (transactionsTab === 'income') return loadIncomeList();
    if (transactionsTab === 'recurring') return loadRecurringList();
    loadTransactionReview();
    try {
        currentFilters = filters;
        currentPage = page;
        const query = { ...filters };
        const type = TX_TAB_TYPE[transactionsTab];
        if (type) query.transaction_type = type;
        if (transactionsTab === 'payments') delete query.category_ids;
        const today = formatDateForInput(new Date());
        // A period chosen entirely in the future (e.g. next month's cuotas) shows its rows.
        if (!showUpcomingTransactions && !(query.start_date && query.start_date > today)) {
            if (!query.end_date || query.end_date > today) query.end_date = today;
        }
        const response = await API.Transactions.getAll({
            ...query,
            skip: page * TRANSACTIONS_PAGE_SIZE,
            limit: TRANSACTIONS_PAGE_SIZE,
        });
        renderTransactionsTable(response.transactions || []);
        renderTransactionPagination(response.total || 0, page);
        renderTransactionTotals(response.totals_by_currency || {});
    } catch (error) {
        console.error('Failed to load transactions:', error);
        showNotification(_t('Failed to load transactions'), 'error');
    }
}

function renderTransactionTotals(totalsByCurrency) {
    const container = document.getElementById('transaction-totals');
    const currencies = Object.keys(totalsByCurrency);

    if (currencies.length === 0) {
        container.innerHTML = '';
        return;
    }

    container.innerHTML = currencies.map(currency => {
        const { total, count } = totalsByCurrency[currency];
        return `<span class="transaction-totals-item"><strong class="money-value">${formatCurrency(total, currency)}</strong> ${_tp(count, 'across {n} transaction', 'across {n} transactions', { n: count })} (${currency})</span>`;
    }).join('');
}

function renderTransactionPagination(total, page) {
    const container = document.getElementById('transaction-pagination');
    const pageCount = Math.max(1, Math.ceil(total / TRANSACTIONS_PAGE_SIZE));
    const start = total === 0 ? 0 : page * TRANSACTIONS_PAGE_SIZE + 1;
    const end = Math.min(total, (page + 1) * TRANSACTIONS_PAGE_SIZE);

    container.innerHTML = `
        <span class="page-info">${_t('Showing {start}-{end} of {total}', { start, end, total })}</span>
        <button ${page <= 0 ? 'disabled' : ''} onclick="loadTransactions(currentFilters, ${page - 1})">${_t('Previous')}</button>
        <span class="page-info">${_t('Page {page} of {pages}', { page: page + 1, pages: pageCount })}</span>
        <button ${page >= pageCount - 1 ? 'disabled' : ''} onclick="loadTransactions(currentFilters, ${page + 1})">${_t('Next')}</button>
    `;
}

function renderTransactionsTable(transactions) {
    const container = document.getElementById('transactions-table');
    const tab = transactionsTab;
    container.className = `transactions-table tx-layout-${tab}`;

    if (transactions.length === 0) {
        const empty = {
            spending: 'No purchases found',
            payments: 'No card payments or redemptions found',
            all: 'No transactions found',
        }[tab];
        container.innerHTML = `<p class="empty-state-text">${_t(empty)}</p>`;
        return;
    }

    const today = formatDateForInput(new Date());
    const headers = {
        spending: ['Date', 'Merchant', 'Category', 'Card', 'Amount', 'Actions'],
        payments: ['Date', 'Detail', 'Kind', 'Card', 'Amount', 'Actions'],
        all: ['Date', 'Detail', 'Category', 'Card', 'Amount', 'Kind', 'Actions'],
    }[tab];

    const categoryCell = (t) => t.transaction_type !== 'purchase'
        ? `<span class="tx-na" title="${_t('Card payments and redemptions are not spending, so they have no category')}">—</span>`
        : `<select class="transaction-category-select" data-merchant="${escapeHtml((t.commerce_name || '').trim())}"
                   onchange="updateTransactionCategory(${t.id}, this.value, this.dataset.merchant)">
               <option value="" ${!t.category_id ? 'selected' : ''}>${_t('Uncategorized')}</option>
               ${allCategories.map(c =>
                   `<option value="${c.id}" ${c.id === t.category_id ? 'selected' : ''}>${escapeHtml(_tc(c.name))}</option>`
               ).join('')}
           </select>`;
    const cardCell = (t) => `
        <select class="transaction-card-select" onchange="updateTransactionCard(${t.id}, this.value)">
            <option value="" ${!t.card_id ? 'selected' : ''}>${_t('No card')}</option>
            ${allCards.map(c =>
                `<option value="${c.id}" ${c.id === t.card_id ? 'selected' : ''}>${escapeHtml(c.name)}</option>`
            ).join('')}
        </select>`;
    const amountCell = (t) => t.transaction_type === 'purchase'
        ? `<div class="money-value tx-amount">${formatCurrency(t.amount, t.currency)}</div>`
        : `<div class="money-value tx-amount positive">+${formatCurrency(t.amount, t.currency)}</div>`;
    const actionsCell = (t) => `
        <div class="transaction-actions">
            ${t.transaction_type === 'purchase' ? `
                <button class="icon-btn${t.excluded ? ' is-active' : ''}" onclick="toggleTransactionExcluded(${t.id}, ${!t.excluded})"
                        title="${_t(t.excluded ? 'Count this in my spending again' : "Exclude from my spending (e.g. a charge for someone else)")}">
                    ${t.excluded ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 14 4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10h-3"/></svg>' : '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><line x1="5.6" y1="5.6" x2="18.4" y2="18.4"/></svg>'}
                </button>` : ''}
            ${t.transaction_type === 'purchase' && !t.installment_plan_id ? `
                <button class="icon-btn" onclick="splitTransactionIntoInstallments(${t.id})" title="${_t('Split into installments (Tasa Cero)')}" aria-label="${_t('Split into installments (Tasa Cero)')}"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="17" rx="2"/><line x1="3" y1="9" x2="21" y2="9"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="16" y1="2" x2="16" y2="6"/></svg></button>` : ''}
            <button class="icon-btn tx-delete" onclick="deleteTransaction(${t.id})" title="${_t('Delete')}" aria-label="${_t('Delete')}"><svg viewBox="0 0 24 24" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg></button>
        </div>`;
    const dateCell = (t) => `<div class="transaction-date">${formatDate(t.date)}${
        t.date > today ? `<span class="badge badge-primary upcoming-badge">${_t('Upcoming')}</span>` : ''}</div>`;
    const titleCell = (t) => `<div class="tx-title">${transactionTitle(t)}${
        t.excluded ? ` <span class="badge" title="${_t('Not counted in your spending totals')}">${_t('Excluded')}</span>` : ''}</div>`;

    const row = (t) => {
        const cells = {
            spending: [dateCell(t), titleCell(t), `<div>${categoryCell(t)}</div>`, `<div>${cardCell(t)}</div>`, amountCell(t), actionsCell(t)],
            payments: [dateCell(t), titleCell(t), `<div>${kindBadge(t)}</div>`, `<div>${cardCell(t)}</div>`, amountCell(t), actionsCell(t)],
            all: [dateCell(t), titleCell(t), `<div>${categoryCell(t)}</div>`, `<div>${cardCell(t)}</div>`, amountCell(t), `<div>${kindBadge(t)}</div>`, actionsCell(t)],
        }[tab];
        return `<div class="transaction-table-row kind-row-${transactionKind(t)}${t.excluded ? ' is-excluded' : ''}">${cells.join('')}</div>`;
    };

    container.innerHTML = `
        <div class="transaction-table-row header">${headers.map(h => `<div>${_t(h)}</div>`).join('')}</div>
        ${transactions.map(row).join('')}
    `;
}

// ---- Income tab (paychecks, bonuses - the same entries Budgets uses) ----

async function loadIncomeList() {
    const container = document.getElementById('transactions-table');
    container.className = 'transactions-table tx-layout-income';
    document.getElementById('transaction-pagination').innerHTML = '';
    try {
        const entries = await API.Income.list();
        renderTransactionTotals(entries.filter(e => !e.pending).reduce((acc, e) => {
            const cur = acc[e.currency] || (acc[e.currency] = { total: 0, count: 0 });
            cur.total += parseFloat(e.amount);
            cur.count += 1;
            return acc;
        }, {}));
        if (entries.length === 0) {
            container.innerHTML = `<p class="empty-state-text">${_t('No income logged yet - click "+ Add Income" when you get paid.')}</p>`;
            return;
        }
        container.innerHTML = `
            <div class="transaction-table-row header">
                <div>${_t('Date')}</div><div>${_t('Description')}</div><div>${_t('Amount')}</div><div>${_t('Actions')}</div>
            </div>
            ${entries.map(e => `
                <div class="transaction-table-row kind-row-income">
                    <div class="transaction-date">${formatDate(e.date)}</div>
                    <div class="tx-title">${escapeHtml(e.description || _t('Income'))}${e.pending ? ` <span class="badge badge-pending">${_t('To collect')}</span>` : ''}</div>
                    <div class="money-value tx-amount ${e.pending ? '' : 'positive'}">+${formatCurrency(e.amount, e.currency)}</div>
                    <div class="transaction-actions">
                        ${e.pending ? `<button class="btn btn-secondary btn-sm" onclick="receivePendingIncome(${e.id})">${_t('Received')}</button>` : ''}
                        <button class="icon-btn tx-delete" onclick="deleteIncome(${e.id})" title="${_t('Delete')}" aria-label="${_t('Delete')}"><svg viewBox="0 0 24 24" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg></button>
                    </div>
                </div>`).join('')}
        `;
    } catch (error) {
        console.error('Failed to load income:', error);
        container.innerHTML = `<p class="empty-state-text">${_t('Failed to load income')}</p>`;
    }
}

// ============================================================================
// To review (Transactions): charges that look like a card hold later charged for real,
// and deleted transactions a sync found again. The app asks; it never decides alone.
// ============================================================================

async function loadTransactionReview() {
    const el = document.getElementById('tx-review');
    if (!el) return;
    let review;
    try {
        review = await API.Transactions.getReview();
    } catch (e) {
        el.hidden = true;
        return;
    }
    const txLine = (t) => `${escapeHtml(t.commerce_name || '')} · <span class="money-value">${formatCurrency(t.amount, t.currency)}</span> · ${escapeHtml(formatDate(t.date))}${t.card_name ? ` · ${escapeHtml(t.card_name)}` : ''}`;
    const holds = review.suspected_holds.map(h => `
        <div class="tx-review-item">
            <div class="tx-review-text">
                <strong>${_t('Is this a card hold?')}</strong> ${txLine(h.hold)}
                <div class="tx-review-sub">${_t('Then charged:')} ${h.charges.map(c =>
                    `<span class="money-value">${formatCurrency(c.amount, c.currency)}</span> (${escapeHtml(formatDate(c.date))})`).join(' + ')}.
                    ${_t('If the hold was replaced by these, remove it so it isn\'t counted twice.')}</div>
            </div>
            <div class="tx-review-actions">
                <button class="btn btn-primary btn-sm" onclick="reviewRemoveHold(${h.hold.id})">${_t('Remove the hold')}</button>
                <button class="btn btn-secondary btn-sm" onclick="reviewNotAHold(${h.hold.id})">${_t('It is a separate charge')}</button>
            </div>
        </div>`);
    const back = review.resurfaced.map(r => `
        <div class="tx-review-item">
            <div class="tx-review-text">
                <strong>${_t('Found again by the sync:')}</strong> ${txLine(r)}
                <div class="tx-review-sub">${_t('You deleted it. Bring it back?')}</div>
            </div>
            <div class="tx-review-actions">
                <button class="btn btn-secondary btn-sm" onclick="reviewKeepDeleted(${r.id})">${_t('Keep it deleted')}</button>
                ${r.can_restore ? `<button class="btn btn-secondary btn-sm" onclick="reviewRestore(${r.id})">${_t('Bring it back')}</button>` : ''}
            </div>
        </div>`);
    const reversals = (review.reversals || []).map(r => `
        <div class="tx-review-item">
            <div class="tx-review-text">
                <strong>${_t('The bank reversed a charge:')}</strong> ${txLine(r)}
                <div class="tx-review-sub">${r.candidate
                    ? `${_t('It looks like this charge - remove it?')} ${txLine(r.candidate)}`
                    : _t('No matching charge in the app (e.g. a card check whose charge sent no email) - nothing to remove.')}</div>
            </div>
            <div class="tx-review-actions">
                ${r.candidate ? `<button class="btn btn-primary btn-sm" onclick="reviewApplyReversal(${r.id}, ${r.candidate.id})">${_t('Remove that charge')}</button>` : ''}
                <button class="btn btn-secondary btn-sm" onclick="reviewDismissReversal(${r.id})">${r.candidate ? _t('Leave it') : _t('Got it')}</button>
            </div>
        </div>`);
    const items = [...reversals, ...holds, ...back];
    el.hidden = !items.length || ['payments', 'income', 'recurring'].includes(transactionsTab);
    el.innerHTML = items.length ? `<h4 class="tx-review-title">${_t('To review')}</h4>${items.join('')}` : '';
}

async function reviewAction(fn, message) {
    try {
        await fn();
        showNotification(message, 'success');
        await loadTransactions(currentFilters, currentPage);
    } catch (error) {
        showNotification(_t('Failed: {error}', { error: _t(error.message) }), 'error');
    }
}
const reviewRemoveHold = (id) => reviewAction(() => API.Transactions.delete(id), _t('Hold removed - it won\'t come back on the next sync'));
const reviewNotAHold = (id) => reviewAction(() => API.Transactions.notAHold(id), _t('Kept as a separate charge'));
const reviewApplyReversal = (id, txnId) => reviewAction(() => API.Transactions.applyReversal(id, txnId), _t('Charge removed'));
const reviewDismissReversal = (id) => reviewAction(() => API.Transactions.dismissReversal(id), _t('Done'));
const reviewKeepDeleted = (id) => reviewAction(() => API.Transactions.keepDeleted(id), _t('Kept deleted'));
const reviewRestore = (id) => reviewAction(() => API.Transactions.restoreDeleted(id), _t('Brought back'));

// Saved for this transaction right away; then the choice to keep it for the merchant:
// a rule for its future transactions, applied now to its earlier ones too.
async function updateTransactionCategory(transactionId, categoryId, merchant = '') {
    try {
        await API.Transactions.update(transactionId, {
            category_id: categoryId || null
        });
    } catch (error) {
        console.error('Failed to update category:', error);
        showNotification(_t('Failed to update category'), 'error');
        return;
    }
    if (!categoryId || !merchant) {
        showNotification(_t('Category updated'), 'success');
        return;
    }
    const category = allCategories.find(c => c.id === parseInt(categoryId, 10));
    const shortName = merchant.length > 28 ? merchant.slice(0, 27) + '…' : merchant;
    showActionToast(
        _t('Category updated. Use {category} for {merchant} from now on?',
           { category: category ? _tc(category.name) : '', merchant }),
        [
            { label: _t('Just this one') },
            { label: _t('Always for {merchant}', { merchant: shortName }), primary: true,
              onClick: () => rememberMerchantCategory(transactionId, parseInt(categoryId, 10)) },
        ]);
}

async function rememberMerchantCategory(transactionId, categoryId) {
    try {
        const r = await API.Transactions.rememberCategory(transactionId, categoryId);
        const others = r.updated;    // the one just changed was already saved, so not counted
        showNotification(others
            ? _tp(others, 'Saved for {merchant} - {n} earlier one updated too', 'Saved for {merchant} - {n} earlier ones updated too', { merchant: r.merchant, n: others })
            : _t('Saved for {merchant} - new ones will get it', { merchant: r.merchant }), 'success');
        if (others && currentView === 'transactions') await loadTransactions(currentFilters, currentPage);
    } catch (error) {
        console.error('Failed to save the rule:', error);
        showNotification(_t('Failed: {error}', { error: _t(error.message) }), 'error');
    }
}

async function updateTransactionCard(transactionId, cardId) {
    try {
        await API.Transactions.update(transactionId, {
            card_id: cardId || null
        });
        showNotification(_t('Card updated'), 'success');
    } catch (error) {
        console.error('Failed to update card:', error);
        showNotification(_t('Failed to update card'), 'error');
    }
}

async function toggleTransactionExcluded(id, excluded) {
    try {
        await API.Transactions.update(id, { excluded });
        showNotification(excluded ? _t('Excluded from your spending') : _t('Counted in your spending again'), 'success');
        await loadTransactions(currentFilters, currentPage);
    } catch (error) {
        console.error('Failed to update transaction:', error);
        showNotification(_t('Failed to update transaction'), 'error');
    }
}

async function deleteTransaction(id) {
    if (!confirm(_t('Are you sure you want to delete this transaction?'))) return;

    try {
        await API.Transactions.delete(id);
        showNotification(_t('Transaction deleted'), 'success');
        await loadTransactions(currentFilters, currentPage);
    } catch (error) {
        console.error('Failed to delete transaction:', error);
        showNotification(_t('Failed to delete transaction'), 'error');
    }
}

// ---- Add a transaction by hand ----

function showAddTransactionModal(type = 'purchase') {
    document.getElementById('transaction-form').reset();
    document.getElementById('tx-date').value = formatDateForInput(new Date());
    document.getElementById('tx-type').value = type;
    onTransactionTypeChange();

    document.getElementById('tx-card').innerHTML = `<option value="">${_t('No card')}</option>` +
        allCards.map(c => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('');
    document.getElementById('tx-category').innerHTML = `<option value="">${_t('Automatic (by rules or card default)')}</option>` +
        allCategories.map(c => `<option value="${c.id}">${escapeHtml(_tc(c.name))}</option>`).join('');

    document.getElementById('modal-overlay').style.display = 'block';
    document.getElementById('modal-transaction').style.display = 'block';
    document.getElementById('tx-merchant').focus();
}

// Card payments aren't spending: no category, and the merchant defaults to the bank's wording.
function onTransactionTypeChange() {
    const isPayment = document.getElementById('tx-type').value === 'payment';
    document.getElementById('tx-category-group').hidden = isPayment;
    // A payment needs no merchant name - it's saved with the standard hand-logged name.
    document.getElementById('tx-merchant').required = !isPayment;
    document.getElementById('tx-merchant-group').hidden = isPayment;
}

// A card that only handles one currency picks it, so the pair can't be mismatched.
function onTransactionCardChange() {
    const card = allCards.find(c => c.id === parseInt(document.getElementById('tx-card').value));
    if (!card) return;
    if (card.supports_crc && !card.supports_usd) document.getElementById('tx-currency').value = 'CRC';
    if (card.supports_usd && !card.supports_crc) document.getElementById('tx-currency').value = 'USD';
}

async function saveTransaction(event) {
    event.preventDefault();

    const amount = parseFloat(document.getElementById('tx-amount').value);
    if (isNaN(amount) || amount <= 0) {
        showNotification(_t('Enter an amount greater than 0'), 'error');
        return;
    }

    const cardId = document.getElementById('tx-card').value;
    const categoryId = document.getElementById('tx-category').value;
    const data = {
        date: document.getElementById('tx-date').value,
        amount,
        currency: document.getElementById('tx-currency').value,
        commerce_name: document.getElementById('tx-type').value === 'payment'
            ? 'Card payment (logged by hand)'
            : document.getElementById('tx-merchant').value.trim(),
        transaction_type: document.getElementById('tx-type').value,
        card_id: cardId ? parseInt(cardId) : null,
        category_id: categoryId ? parseInt(categoryId) : null,
        notes: document.getElementById('tx-notes').value.trim() || null,
    };

    try {
        await API.Transactions.create(data);
        closeModal();
        showNotification(_t('Transaction added'), 'success');
        // A future-dated one is hidden by the default "Until Today" scope - show everything so it isn't "lost".
        if (data.date > formatDateForInput(new Date()) && !showUpcomingTransactions) {
            setTransactionsScope(true);
        } else {
            await loadTransactions(currentFilters, 0);
        }
    } catch (error) {
        console.error('Failed to add transaction:', error);
        showNotification(_t('Failed to add transaction: {error}', { error: _t(error.message) }), 'error');
    }
}

// Search as you type, without a request per keystroke.
let txSearchTimer = null;
function onTransactionSearchInput() {
    clearTimeout(txSearchTimer);
    txSearchTimer = setTimeout(applyFilters, 250);
}

function populateTransactionFilterOptions() {
    const categorySelect = document.getElementById('filter-category');
    const previousCategory = categorySelect.value;
    categorySelect.innerHTML = `<option value="">${_t('All categories')}</option>` +
        `<option value="none">${_t('Uncategorized')}</option>` +
        allCategories.map(c => `<option value="${c.id}">${escapeHtml(_tc(c.name))}</option>`).join('');
    categorySelect.value = previousCategory;

    const cardSelect = document.getElementById('filter-card');
    const previousCard = cardSelect.value;
    cardSelect.innerHTML = `<option value="">${_t('All cards')}</option>` +
        allCards.map(c => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('');
    cardSelect.value = previousCard;
}

function applyFilters() {
    const filters = {
        start_date: document.getElementById('filter-start-date').value,
        end_date: document.getElementById('filter-end-date').value,
        search: document.getElementById('filter-search').value,
        currency: document.getElementById('filter-currency').value,
        category_ids: document.getElementById('filter-category').value,
        card_ids: document.getElementById('filter-card').value,
    };
    document.getElementById('tx-clear-filters').hidden = !Object.values(filters).some(Boolean);

    loadTransactions(filters, 0);
}

// "N need a category" counts every date, so the list it opens must too: Spending tab,
// all dates, only uncategorized - otherwise older ones (an imported statement) stay hidden.
async function showUncategorized() {
    transactionsTab = 'spending';
    await showView('transactions');
    setTxPeriod({ mode: 'all' }, { apply: false });
    document.getElementById('filter-category').value = 'none';
    applyFilters();
}

function clearFilters() {
    setTxPeriod({ mode: 'all' }, { apply: false });
    document.getElementById('filter-search').value = '';
    document.getElementById('filter-currency').value = '';
    document.getElementById('filter-category').value = '';
    document.getElementById('filter-card').value = '';
    document.getElementById('tx-clear-filters').hidden = true;
    loadTransactions({}, 0);
}

// ============================================================================
// Analytics View
// ============================================================================

let currentAnalyticsFilters = {};
let analyticsRangeInitialized = false;
let cachedOldestTransactionDate = null;

// ApexCharts ships only English UI strings in the main bundle (toolbar menu, tooltips),
// so the Spanish ones are supplied here.
const APEX_ES_LOCALE = {
    name: 'es',
    options: {
        toolbar: {
            exportToSVG: 'Descargar SVG',
            exportToPNG: 'Descargar PNG',
            exportToCSV: 'Descargar CSV',
            menu: 'Menú',
            selection: 'Selección',
            selectionZoom: 'Selección y zoom',
            zoomIn: 'Acercar',
            zoomOut: 'Alejar',
            pan: 'Desplazar',
            reset: 'Restablecer zoom',
        },
    },
};

// ApexCharts loads with `async` (index.html), so the app doesn't wait for it to start.
// Resolves once it's there; a chart asked for earlier just waits.
let chartsLibrary = null;
function whenChartsReady() {
    if (window.ApexCharts) return Promise.resolve();
    if (!chartsLibrary) {
        chartsLibrary = new Promise((resolve, reject) => {
            const script = document.getElementById('apexcharts-script');
            script.addEventListener('load', resolve, { once: true });
            script.addEventListener('error', reject, { once: true });
        });
    }
    return chartsLibrary;
}

let chartRenderCount = 0;

function renderChart(containerId, options) {
    // Charts don't replace themselves on repeat renders by default, so
    // without clearing the container first, switching tabs/filters stacks
    // a new chart on top of the old one every time.
    const el = document.querySelector(containerId);
    el.innerHTML = '';
    // Only the latest request for this container draws (two quick renders while the
    // library is still loading would otherwise stack two charts).
    const ticket = String(++chartRenderCount);
    el.dataset.chartTicket = ticket;
    if (!window.ApexCharts) {
        whenChartsReady().then(
            () => { if (el.dataset.chartTicket === ticket) drawChart(el, options); },
            () => console.error('Charts library failed to load'));
        return;
    }
    drawChart(el, options);
}

function drawChart(el, options) {

    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    // English is ApexCharts' built-in locale; passing a `locales` list replaces the built-ins,
    // so the custom list is only supplied when it is actually needed.
    const localeOptions = I18N.lang() === 'es' ? { locales: [APEX_ES_LOCALE], defaultLocale: 'es' } : {};
    const themedOptions = {
        ...options,
        theme: { mode: isDark ? 'dark' : 'light', ...(options.theme || {}) },
        chart: { background: 'transparent', ...localeOptions, ...(options.chart || {}) },
    };

    const chart = new ApexCharts(el, themedOptions);
    chart.render();
}

// ============================================================================
// Forecast view: where the month is headed, what's committed, what can still
// be steered, what's coming and the months after. Estimates are whole colones.
// ============================================================================
let lastForecast = null;
let forecastCompare = 'typical';
let forecastFilter = 'attention';

async function loadMonthForecast() {
    try {
        renderMonthForecast(await API.Analytics.getMonthForecast());
    } catch (error) {
        console.error('Failed to load forecast:', error);
        document.getElementById('forecast-lines').innerHTML =
            `<p class="empty-state-text">${_t('Failed to load the forecast')}</p>`;
    }
}

const fcNum = (v) => (v === null || v === undefined ? null : parseFloat(v));
const fcPlain = (v) => `${v < 0 ? '−' : ''}₡${Math.round(Math.abs(v)).toLocaleString(I18N.locale())}`;
const fcMoney = (v) => `<span class="money-value">${fcPlain(v)}</span>`;

function fcMonthLabel(ym, opts = { month: 'long' }) {
    const [y, m] = ym.split('-').map(Number);
    return new Date(y, m - 1, 1).toLocaleString(I18N.locale(), opts);
}

function fcDateLabel(iso) {
    const [y, m, d] = iso.split('-').map(Number);
    return new Date(y, m - 1, d).toLocaleDateString(I18N.locale(), { day: 'numeric', month: 'short' });
}

function fcDaysFrom(fromIso, toIso) {
    const parse = (s) => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d); };
    return Math.round((parse(toIso) - parse(fromIso)) / 86400000);
}

// "your usual month (Sep–Nov average)"
function fcUsualLabel(f) {
    if (!f.history_months) return _t('your usual month');
    const [y, m] = f.month.split('-').map(Number);
    const prev = new Date(y, m - 2, 1);
    const last = `${prev.getFullYear()}-${String(prev.getMonth() + 1).padStart(2, '0')}`;
    const short = { month: 'short' };
    return f.history_months === 1
        ? _t('your usual month ({month})', { month: fcMonthLabel(f.history_start, short) })
        : _t('your usual month ({from}–{to} average)', { from: fcMonthLabel(f.history_start, short), to: fcMonthLabel(last, short) });
}

// High / medium / low, from how wide the likely range is (and whether there's history at all).
function fcConfidence(f) {
    const projected = fcNum(f.projected_spend);
    const halfRange = (fcNum(f.projected_high) - fcNum(f.projected_low)) / 2;
    const rel = projected > 0 ? halfRange / projected : 1;
    if (!f.history_months || rel > 0.12) return { level: 'low', label: _t('Low confidence') };
    if (rel > 0.05) return { level: 'medium', label: _t('Medium confidence') };
    return { level: 'high', label: _t('High confidence') };
}

function renderMonthForecast(f) {
    lastForecast = f;
    const monthName = fcMonthLabel(f.month);
    const left = fcNum(f.projected_left);
    const conf = fcConfidence(f);

    document.getElementById('forecast-caption').textContent = `(${monthName})`;
    document.getElementById('fc-chips').innerHTML = `
        <span class="fc-chip">${_t('Day {day} of {days}', { day: f.days_elapsed, days: f.days_in_month })}</span>
        <span class="fc-chip fc-conf-${conf.level}" title="${_t('Based on how wide the likely range is')}">${conf.label}</span>
    `;

    renderForecastHero(f, monthName, left);
    renderForecastKpis(f);
    renderForecastChart(f);
    renderForecastUpcoming(f);
    resetForecastWhatIf();
    renderForecastLines();
    renderForecastOutlook(f);
    renderForecastAbout(f, monthName);
}

function renderForecastHero(f, monthName, left) {
    const valueEl = document.getElementById('forecast-left');
    valueEl.innerHTML = left < 0 ? _t('{amount} short', { amount: fcMoney(-left) }) : _t('{amount} left', { amount: fcMoney(left) });
    valueEl.classList.toggle('is-bad', left < 0);
    document.getElementById('fc-eyebrow').textContent = _t('At the end of {month}', { month: monthName });
    document.getElementById('fc-range').innerHTML = _t('Likely between {low} and {high}', {
        low: fcMoney(fcNum(f.left_low)), high: fcMoney(fcNum(f.left_high)),
    });

    const everydayRest = fcNum(f.everyday_rest);
    let sentence = left < 0
        ? _t("If the rest of {month} goes like {usual}, spending and card payments will come to <strong>{amount} more than your income</strong>.", { month: monthName, usual: fcUsualLabel(f), amount: fcMoney(-left) })
        : _t("If the rest of {month} goes like {usual}, you'll end with <strong>{amount} to spare</strong>.", { month: monthName, usual: fcUsualLabel(f), amount: fcMoney(left) });
    if (left < 0 && everydayRest > 0) {
        const needed = Math.ceil(-left / everydayRest * 100);
        sentence += ' ' + (needed <= 100
            ? _t('Cutting everyday spending by <strong>{pct}%</strong> from today would close the gap.', { pct: needed })
            : _t("Everyday spending alone can't close it - the gap comes from bills, cuotas and card payments."));
    }
    document.getElementById('forecast-sentence').innerHTML = sentence;

    const received = fcNum(f.income_received);
    const base = fcNum(f.income_base);
    const debt = fcNum(f.total_debt);
    const row = (label, value, cls = '') => `<div class="budget-eq-row ${cls}"><span>${label}</span>${fcMoney(value)}</div>`;
    document.getElementById('forecast-equation').innerHTML = `
        ${row(_t('Expected income'), base)}
        ${received < base ? `<div class="fc-eq-note">${_t('{amount} logged so far', { amount: fcMoney(received) })}</div>` : ''}
        ${row('− ' + _t('Already spent'), fcNum(f.spent_so_far))}
        ${fcNum(f.scheduled_total) > 0 ? row('− ' + _t('Tasa Cero cuotas still to come'), fcNum(f.scheduled_total)) : ''}
        ${row('− ' + _t('Bills & big buys still expected'), fcNum(f.planned_rest))}
        ${row('− ' + _t('Everyday spending at your usual pace'), everydayRest)}
        ${debt > 0 ? row('− ' + _t('Card debt payment'), debt) : ''}
        ${row(left < 0 ? _t('= Short at month end') : _t('= Left at month end'), left, 'budget-eq-total')}
    `;
}

function renderForecastKpis(f) {
    const safeDay = fcNum(f.safe_per_day);
    const soFar = fcNum(f.everyday_per_day_so_far);
    const projected = fcNum(f.projected_spend);
    const typical = fcNum(f.typical_total);
    const oneOff = fcNum(f.one_off_total);
    const committed = fcNum(f.scheduled_total) + fcNum(f.planned_rest);
    const stat = (label, value, hint, cls = '') => `
        <div class="dstat ${cls}">
            <div class="dstat-label">${label}</div>
            <div class="dstat-value">${value}</div>
            <div class="dstat-hint">${hint}</div>
        </div>`;

    let safe;
    if (safeDay === null) {
        safe = stat(_t('Safe to spend per day'), '—', _t('The month ends today.'));
    } else if (safeDay <= 0) {
        safe = stat(_t('Safe to spend per day'), `<span class="dbad">${fcMoney(0)}</span>`,
            _t('Bills, cuotas and card payments already use up the month.'));
    } else {
        const cls = soFar > safeDay ? 'dbad' : 'dok';
        safe = stat(_t('Safe to spend per day'), fcMoney(safeDay),
            _t('On everyday spending, to finish the month at ₡0. So far: <span class="{cls}">{amount}/day</span>.', { cls, amount: fcMoney(soFar) }));
    }

    let vsUsual = _t('No past month to compare with yet.');
    if (typical) {
        const pct = Math.round((projected - typical) / typical * 100);
        vsUsual = Math.abs(pct) < 3
            ? _t('About the same as a usual month.')
            : pct > 0 ? _t('{pct}% more than a usual month ({amount}).', { pct, amount: fcMoney(typical) })
                      : _t('{pct}% less than a usual month ({amount}).', { pct: -pct, amount: fcMoney(typical) });
    }

    document.getElementById('fc-kpis').innerHTML =
        safe +
        stat(_t('Likely spending this month'), fcMoney(projected), vsUsual) +
        stat(_t('Already committed'), fcMoney(committed), _t('Bills, big buys and cuotas still to come this month.')) +
        stat(_t('Spent so far'), fcMoney(fcNum(f.spent_so_far)), oneOff > 0
            ? _t('Includes {amount} in one-off purchases, not projected forward.', { amount: fcMoney(oneOff) })
            : _t('Day {day} of {days}', { day: f.days_elapsed, days: f.days_in_month }));
}

function setForecastCompare(mode) {
    forecastCompare = mode;
    document.querySelectorAll('#fc-compare button').forEach(b => b.classList.toggle('active', b.dataset.compare === mode));
    if (lastForecast) renderForecastChart(lastForecast);
}

function renderForecastChart(f) {
    const colors = vizColors();
    const today = f.days_elapsed;
    const daily = f.daily || [];
    const ceiling = fcNum(f.income_base) - fcNum(f.total_debt);
    const point = (d, key) => ({ x: d.day, y: Math.round(fcNum(d[key])) });
    const future = daily.filter(d => d.day >= today);

    const series = [
        { name: _t('Likely range'), type: 'rangeArea', data: future.map(d => ({ x: d.day, y: [Math.round(fcNum(d.low)), Math.round(fcNum(d.high))] })) },
        { name: _t('Spent'), type: 'line', data: daily.filter(d => d.actual !== null).map(d => point(d, 'actual')) },
        { name: _t('Forecast'), type: 'line', data: future.map(d => point(d, 'projected')) },
    ];
    const compareName = forecastCompare === 'typical' ? _t('Usual month') : _t('Last month');
    const hasCompare = forecastCompare !== 'none' && daily.length && daily[0][forecastCompare] !== null;
    if (hasCompare) series.push({ name: compareName, type: 'line', data: daily.map(d => point(d, forecastCompare)) });

    const label = (text) => ({ text, borderColor: 'transparent', style: { background: 'transparent', color: colors.muted, fontSize: '11px' } });
    renderChart('#fc-chart', {
        chart: { type: 'rangeArea', height: 320, toolbar: { show: false }, zoom: { enabled: false }, animations: { enabled: false } },
        series,
        colors: [colors.spend, colors.spend, colors.spend, colors.muted],
        fill: { opacity: [0.16, 1, 1, 1] },
        stroke: { curve: 'straight', width: [0, 2.5, 2, 2], dashArray: [0, 0, 6, 3] },
        markers: { size: 0, hover: { size: 5 } },
        dataLabels: { enabled: false },
        legend: { position: 'top', horizontalAlign: 'left', fontSize: '12px', markers: { size: 5 } },
        grid: { borderColor: colors.grid, strokeDashArray: 3, xaxis: { lines: { show: false } } },
        xaxis: {
            type: 'numeric', min: 1, max: f.days_in_month, tickAmount: Math.min(f.days_in_month - 1, 10),
            labels: { formatter: (v) => Math.round(v) }, title: { text: _t('Day of the month'), style: { color: colors.muted, fontWeight: 400 } },
            tooltip: { enabled: false },
        },
        yaxis: {
            min: 0,
            max: (max) => Math.max(max, ceiling > 0 ? ceiling * 1.05 : max),
            labels: { formatter: (v) => `₡${Math.round(v / 1000).toLocaleString(I18N.locale())}k` },
        },
        tooltip: {
            shared: true, intersect: false,
            x: { formatter: (v) => _t('Day {day}', { day: Math.round(v) }) },
            y: { formatter: (v) => (v === undefined || v === null ? '' : fcPlain(v)) },
        },
        annotations: {
            xaxis: [{ x: today, borderColor: colors.muted, strokeDashArray: 0, label: { ...label(_t('Today')), orientation: 'horizontal', position: 'top' } }],
            yaxis: ceiling > 0 ? [{ y: ceiling, borderColor: colors.income, strokeDashArray: 4, label: { ...label(_t('Income minus card debt')), position: 'left', textAnchor: 'start', offsetX: 8 } }] : [],
        },
    });

    document.getElementById('fc-chart-note').innerHTML = ceiling > 0
        ? _t('Solid line: what you\'ve spent. Dashed: where it\'s heading, with the likely range shaded. The green line is your income minus card debt payments - ending above it means finishing the month short.')
        : _t('Solid line: what you\'ve spent. Dashed: where it\'s heading, with the likely range shaded. Log your income in Budgets to see where the month would run out.');
}

const FC_KIND_ICONS = { cuota: '🗓️', subscription: '🔁', recurring: '🔁', card_payment: '💳' };

function renderForecastUpcoming(f) {
    const el = document.getElementById('fc-upcoming');
    const items = f.upcoming || [];
    if (!items.length) {
        el.innerHTML = `<p class="dmuted">${_t('Nothing scheduled in the next 30 days. Tasa Cero cuotas, subscriptions, charges that repeat every month and card due dates show up here.')}</p>`;
        return;
    }
    const describe = (i) => {
        switch (i.kind) {
            case 'cuota': return _t('Tasa Cero cuota {detail}', { detail: i.detail || '' }).trim();
            case 'subscription': return _t('Subscription');
            case 'card_payment': return _t('Card payment due · minimum {amount}', { amount: fcMoney(fcNum(i.minimum)) });
            default: return i.late ? _t('Repeats monthly · not seen yet this month') : _t('Repeats monthly');
        }
    };
    const when = (i) => {
        const days = fcDaysFrom(f.today, i.date);
        if (days < 0 || i.late) return _t('overdue');
        if (days === 0) return _t('today');
        if (days === 1) return _t('tomorrow');
        return _tp(days, 'in {n} day', 'in {n} days', { n: days });
    };
    const row = (i) => `
        <div class="fc-up-row fc-up-${i.kind}">
            <div class="fc-up-date"><strong>${fcDateLabel(i.date)}</strong><span>${when(i)}</span></div>
            <div class="fc-up-what">
                <span class="fc-up-name">${FC_KIND_ICONS[i.kind] || ''} ${escapeHtml(i.name)}</span>
                <span class="fc-up-kind">${describe(i)}</span>
            </div>
            <div class="fc-up-amount">${fcMoney(fcNum(i.amount))}</div>
        </div>`;
    const charges = items.filter(i => i.kind !== 'card_payment').reduce((s, i) => s + fcNum(i.amount), 0);
    const cards = items.filter(i => i.kind === 'card_payment').reduce((s, i) => s + fcNum(i.amount), 0);
    const shown = items.slice(0, 7);
    const rest = items.slice(7);
    el.innerHTML = `
        ${shown.map(row).join('')}
        ${rest.length ? `<details class="fc-up-more"><summary>${_tp(rest.length, 'Show {n} more', 'Show {n} more', { n: rest.length })}</summary>${rest.map(row).join('')}</details>` : ''}
        <div class="fc-up-foot">
            ${charges > 0 ? `<div>${_t('{amount} in charges - already part of the forecast.', { amount: fcMoney(charges) })}</div>` : ''}
            ${cards > 0 ? `<div>${_t("{amount} in card payments - not new spending, but the money has to be there on the day.", { amount: fcMoney(cards) })}</div>` : ''}
        </div>`;
}

function resetForecastWhatIf() {
    document.getElementById('fc-cut').value = 0;
    document.getElementById('fc-purchase').value = '';
    updateForecastWhatIf();
}

function updateForecastWhatIf() {
    const f = lastForecast;
    if (!f) return;
    const cut = parseInt(document.getElementById('fc-cut').value, 10) || 0;
    const purchase = parseFloat(document.getElementById('fc-purchase').value) || 0;
    document.getElementById('fc-cut-out').textContent = `${cut}%`;

    const left = fcNum(f.projected_left);
    const everydayRest = fcNum(f.everyday_rest);
    const daysLeft = f.days_in_month - f.days_elapsed;
    const saved = everydayRest * cut / 100;
    const newLeft = left + saved - purchase;
    const safe = fcNum(f.safe_to_spend);
    const safeDay = daysLeft > 0 ? Math.max(safe - purchase, 0) / daysLeft : null;
    const oldSafeDay = fcNum(f.safe_per_day);
    const changed = cut > 0 || purchase > 0;
    const cls = (v) => (v < 0 ? 'dbad' : 'dok');

    let lines = `
        <div class="fc-wi-row"><span>${_t('Month end')}</span>
            <span>${changed ? `<span class="fc-wi-old">${fcMoney(left)}</span> → ` : ''}<strong class="${cls(newLeft)}">${fcMoney(newLeft)}</strong></span></div>`;
    if (purchase > 0 && safeDay !== null) {
        lines += `<div class="fc-wi-row"><span>${_t('Safe to spend per day')}</span>
            <span><span class="fc-wi-old">${fcMoney(Math.max(oldSafeDay, 0))}</span> → <strong>${fcMoney(safeDay)}</strong></span></div>`;
    }
    let advice = '';
    if (cut > 0) advice += `<p>${_t('Spending {pct}% less on everyday purchases saves about {amount} by month end.', { pct: cut, amount: fcMoney(saved) })}</p>`;
    if (purchase > 0) {
        const perDay = oldSafeDay > 0 ? Math.ceil(purchase / oldSafeDay) : null;
        advice += `<p>${newLeft >= 0
            ? _t('It fits: you would still end the month {amount} ahead.', { amount: fcMoney(newLeft) })
            : perDay !== null && perDay <= daysLeft
                ? _t("It doesn't fit this month as things stand - it equals {days} days of your safe daily amount. Consider waiting until next month or paying it in Tasa Cero cuotas.", { days: perDay })
                : _t("It doesn't fit this month as things stand. Consider waiting until next month or paying it in Tasa Cero cuotas.")}</p>`;
    }
    if (!changed) {
        advice = `<p class="dmuted">${left < 0 && everydayRest > 0
            ? _t('Move the slider to see how much a smaller everyday budget closes the gap, or enter a purchase to see whether it fits this month.')
            : _t('Enter a purchase to see whether it fits this month, or move the slider to see how much you could save.')}</p>`;
    }
    document.getElementById('fc-whatif-result').innerHTML = lines + advice;
}

function setForecastFilter(filter) {
    forecastFilter = filter;
    document.querySelectorAll('#fc-filter button').forEach(b => b.classList.toggle('active', b.dataset.filter === filter));
    renderForecastLines();
}

function renderForecastLines() {
    const f = lastForecast;
    if (!f) return;
    const attention = (l) => l.status === 'over' || l.status === 'at_risk';
    const filters = {
        attention: { test: attention, hint: _t('Categories already over budget or likely to go over at the current pace. Click one to see how it was calculated.') },
        everyday: { test: l => l.kind === 'everyday', hint: _t("Day-to-day purchases: groceries, eating out, transport... This is the part you can steer - the daily amount is what still fits in each budget.") },
        planned: { test: l => l.kind === 'planned', hint: _t("Bills and big occasional purchases. Projected from your usual month, not your daily pace, so one rent payment doesn't become thirty.") },
        all: { test: () => true, hint: _t('Every category with spending or a budget this month.') },
    };
    const current = filters[forecastFilter];
    const lines = f.lines.filter(current.test);
    document.getElementById('fc-filter-hint').textContent = current.hint;

    const el = document.getElementById('forecast-lines');
    if (!lines.length) {
        el.innerHTML = `<p class="fc-empty">${forecastFilter === 'attention'
            ? _t('✓ Nothing needs attention - every budget is on track.')
            : _t('Nothing here this month.')}</p>`;
        return;
    }
    el.innerHTML = lines.map(l => forecastLineRow(l, f)).join('');
}

function forecastStatus(l) {
    const projected = fcNum(l.projected);
    const budget = fcNum(l.budget);
    switch (l.status) {
        case 'over': return `<span class="fc-pill fc-pill-over">${_t('{amount} over', { amount: fcMoney(fcNum(l.spent_so_far) - budget) })}</span>`;
        case 'at_risk': return `<span class="fc-pill fc-pill-risk">${_t('May go {amount} over', { amount: fcMoney(projected - budget) })}</span>`;
        case 'on_track': return `<span class="fc-pill fc-pill-ok">${_t('On track')}</span>`;
        default: return `<span class="fc-pill">${_t('No budget')}</span>`;
    }
}

function forecastLineRow(l, f) {
    const spent = fcNum(l.spent_so_far);
    const projected = fcNum(l.projected);
    const scheduled = fcNum(l.scheduled);
    const rest = Math.max(projected - spent - scheduled, 0);
    const budget = fcNum(l.budget);
    const typical = fcNum(l.typical_month);
    const scale = Math.max(projected, budget || 0) * 1.08 || 1;
    const segments = [
        { cls: 'forecast-spent', value: spent, title: _t('Spent so far: {amount}', { amount: fcPlain(spent) }) },
        { cls: 'forecast-rest', value: rest, title: _t('Expected rest of month: {amount}', { amount: fcPlain(rest) }) },
        { cls: 'forecast-cuotas', value: scheduled, title: _t('Tasa Cero cuotas still to be charged: {amount}', { amount: fcPlain(scheduled) }) },
    ].filter(seg => seg.value > 0);

    let sub = l.kind === 'planned' ? _t('Bills & big buys') : _t('Everyday');
    if (typical) {
        const pct = Math.round((projected - typical) / typical * 100);
        if (Math.abs(pct) >= 10) sub += ' · ' + (pct > 0 ? _t('{pct}% above usual', { pct }) : _t('{pct}% below usual', { pct: -pct }));
    }

    let steer = '';
    if (l.kind === 'everyday' && budget !== null && f.days_in_month > f.days_elapsed) {
        steer = fcNum(l.room_per_day) !== null
            ? _t('Up to {amount}/day to stay on budget', { amount: fcMoney(fcNum(l.room_per_day)) })
            : _t('No room left in the budget this month');
    }

    return `
        <details class="fc-line">
            <summary>
                <span class="fc-line-name">
                    <span class="category-icon">${escapeHtml(l.category_icon || '')}</span>
                    <span><span class="fc-line-title">${escapeHtml(_tc(l.category_name))}</span><span class="fc-line-sub">${sub}</span></span>
                </span>
                <span class="forecast-bar">
                    ${segments.map(seg => `<span class="${seg.cls}" style="width: ${seg.value / scale * 100}%" title="${seg.title}"></span>`).join('')}
                    ${budget !== null ? `<span class="forecast-tick" style="left: ${budget / scale * 100}%" title="${_t('Budget: {amount}', { amount: fcPlain(budget) })}"></span>` : ''}
                </span>
                <span class="fc-line-numbers">
                    <span class="fc-line-amount">${fcMoney(projected)}${budget !== null ? ` <span class="dmuted">/ ${fcMoney(budget)}</span>` : ''}</span>
                    ${forecastStatus(l)}
                    ${steer ? `<span class="fc-line-steer">${steer}</span>` : ''}
                </span>
            </summary>
            ${forecastExplain(l)}
        </details>`;
}

function forecastExplain(l) {
    const spent = fcNum(l.spent_so_far);
    const rest = fcNum(l.rest);
    const scheduled = fcNum(l.scheduled);
    const oneOff = fcNum(l.one_off);
    const budget = fcNum(l.budget);
    const typical = fcNum(l.typical_month);
    const w = Math.round(fcNum(l.pace_weight) * 100);

    let restHow;
    if (l.basis === 'history') {
        restHow = _t("You usually spend {typical} here in a month and few, larger purchases (like bills) make the daily pace meaningless, so it's your usual month minus what you've already spent.", { typical: fcMoney(typical || 0) });
    } else if (l.basis === 'pace') {
        restHow = _t("No past month to compare with, so it's this month's pace: {pace} a month at the rate you're going.", { pace: fcMoney(fcNum(l.pace_month)) });
    } else {
        restHow = `${_t('A mix of two guesses:')}
            <ul>
                <li>${_t('<strong>Your usual month:</strong> you typically spend {typical} → {rest} still to go <span class="forecast-weight">(counts {pct}%)</span>', { typical: fcMoney(typical), rest: fcMoney(fcNum(l.rest_from_typical)), pct: 100 - w })}</li>
                <li>${_t(`<strong>This month's pace:</strong> at your current rate it'd be {pace} for the month → {rest} still to go <span class="forecast-weight">(counts {pct}%)</span>`, { pace: fcMoney(fcNum(l.pace_month)), rest: fcMoney(fcNum(l.rest_from_pace)), pct: w })}</li>
            </ul>`;
    }
    return `
        <div class="forecast-explain">
            <div class="budget-eq-row"><span>${_t('Spent so far')}</span>${fcMoney(spent)}</div>
            ${oneOff > 0 ? `<div class="forecast-explain-how">${_t('Includes {amount} in one-off purchases (much bigger than usual here), counted but not projected forward.', { amount: fcMoney(oneOff) })}</div>` : ''}
            <div class="budget-eq-row"><span>+ ${_t('Expected rest of month')}</span>${fcMoney(rest)}</div>
            <div class="forecast-explain-how">${restHow}</div>
            ${scheduled > 0 ? `<div class="budget-eq-row"><span>+ ${_t('Tasa Cero cuotas still to be charged')}</span>${fcMoney(scheduled)}</div>` : ''}
            <div class="budget-eq-row budget-eq-total"><span>= ${_t('Likely total')}</span>${fcMoney(fcNum(l.projected))}</div>
            ${budget !== null ? `<div class="budget-eq-row"><span>${_t('Budget (after card debt)')}</span>${fcMoney(budget)}</div>` : ''}
        </div>`;
}

function renderForecastOutlook(f) {
    const el = document.getElementById('fc-outlook');
    const months = f.outlook || [];
    if (!months.length) { el.innerHTML = ''; return; }
    const maxAbs = Math.max(...months.map(m => Math.abs(fcNum(m.left))), 1);
    const rows = months.map(m => {
        const left = fcNum(m.left);
        const width = Math.abs(left) / maxAbs * 50;
        const ending = m.cuotas_ending.length
            ? `<div class="fc-ol-note">${_t('Last cuota: {names}', { names: m.cuotas_ending.map(escapeHtml).join(', ') })}</div>` : '';
        return `
            <tr>
                <td><strong>${fcMonthLabel(m.month, { month: 'short', year: 'numeric' })}</strong>${ending}</td>
                <td class="num">${fcMoney(fcNum(m.income))}</td>
                <td class="num">${fcMoney(fcNum(m.typical_spend))}</td>
                <td class="num">${fcNum(m.cuotas) > 0 ? fcMoney(fcNum(m.cuotas)) : '—'}</td>
                <td class="num">${fcNum(m.debt) > 0 ? fcMoney(fcNum(m.debt)) : '—'}</td>
                <td class="num"><strong class="${left < 0 ? 'dbad' : 'dok'}">${fcMoney(left)}</strong></td>
                <td class="fc-ol-bar-cell"><span class="fc-ol-bar"><span class="${left < 0 ? 'neg' : 'pos'}" style="width: ${width}%"></span></span></td>
            </tr>`;
    }).join('');
    const firstLeft = fcNum(months[0].left);
    const lastLeft = fcNum(months[months.length - 1].left);
    let note = '';
    if (lastLeft - firstLeft > 1000) {
        note = _t('As card debt and cuotas wind down, the monthly balance improves by {amount}.', { amount: fcMoney(lastLeft - firstLeft) });
    }
    if (months.every(m => fcNum(m.left) < 0)) {
        note += ' ' + _t('At your usual spending every month ends short - lowering everyday spending or the card payment plan in Debt is what changes this.');
    }
    el.innerHTML = `
        <div class="fc-table-wrap">
        <table class="dtable fc-ol-table">
            <thead><tr>
                <th>${_t('Month')}</th><th class="num">${_t('Income')}</th><th class="num">${_t('Usual spending')}</th>
                <th class="num">${_t('Cuotas')}</th><th class="num">${_t('Card debt')}</th><th class="num">${_t('Left')}</th><th></th>
            </tr></thead>
            <tbody>${rows}</tbody>
        </table>
        </div>
        ${note ? `<p class="fc-ol-summary">${note.trim()}</p>` : ''}`;
}

function renderForecastAbout(f, monthName) {
    const pacePct = Math.round(fcNum(f.pace_weight) * 100);
    const usual = fcUsualLabel(f);
    const hasUncategorized = f.lines.some(l => l.category_id === null && fcNum(l.projected) > 0);
    const received = fcNum(f.income_received);

    let accuracy = `<p>${_t('Once there is a full past month, this section shows how close the forecast came on the same day last month.')}</p>`;
    const a = f.accuracy;
    if (a) {
        const err = Math.abs(fcNum(a.error_pct));
        const inRange = fcNum(a.actual) >= fcNum(a.low) && fcNum(a.actual) <= fcNum(a.high);
        accuracy = `<p>${_t('On day {day} of {month}, this forecast said {said} (likely {low}–{high}). The month ended at {actual}: <strong>{pct}% {direction}</strong>.', {
            day: a.day, month: fcMonthLabel(a.month), said: fcMoney(fcNum(a.said)), low: fcMoney(fcNum(a.low)), high: fcMoney(fcNum(a.high)),
            actual: fcMoney(fcNum(a.actual)), pct: err.toFixed(0),
            direction: fcNum(a.error_pct) < 0 ? _t('below what happened') : _t('above what happened'),
        })} ${inRange ? _t('That was inside the likely range.') : _t('That was outside the likely range - treat the range as a guide, not a promise.')}</p>`;
    }

    const actions = [
        _t('<strong>Everyday spending</strong> is the lever: use the daily amounts in "By category" and the "Safe to spend per day" figure.'),
        _t('<strong>Big purchases</strong> can wait for next month or go into Tasa Cero cuotas - try them in "What if…?" first.'),
        _t('<strong>Card debt payments</strong> are what you paid toward old balances this month, or your payoff plans in Cards › Payments & plan if that is more; a smaller monthly payment frees money now but costs interest.'),
    ];
    if (received < fcNum(f.income_base)) actions.push(_t('<strong>Log your paychecks</strong> in Budgets as they arrive - until then the forecast uses your expected income.'));
    if (hasUncategorized) actions.push(_t('<strong>Categorize</strong> the uncategorized transactions so each category\'s forecast is right.'));

    document.getElementById('fc-about').innerHTML = `
        <h4>${_t('What it is')}</h4>
        <p>${_t('A projection of how {month} ends: what you have already spent, plus the Tasa Cero cuotas already scheduled, plus an estimate of the rest. It is not a budget - it is what happens if nothing changes.', { month: monthName })}</p>
        <h4>${_t('How the rest is estimated')}</h4>
        <p>${f.history_months
            ? _t("Two guesses, blended: {usual}, and this month's pace. Today it is <strong>{usualPct}% usual month, {pacePct}% this month's pace</strong> - early in the month the usual month matters more, by the end your real spending does.", { usual, usualPct: 100 - pacePct, pacePct })
            : _t("There's no full past month to compare with yet, so this is based only on how you've spent so far in {month}.", { month: monthName })}</p>
        <div class="forecast-confidence-bar" title="${_t('{usualPct}% usual month, {pacePct}% this month\'s pace', { usualPct: 100 - pacePct, pacePct })}">
            <span class="forecast-conf-usual" style="width: ${100 - pacePct}%"></span>
            <span class="forecast-conf-pace" style="width: ${pacePct}%"></span>
        </div>
        <ul class="fc-about-list">
            <li>${_t('<strong>Everyday</strong> categories (many small purchases) follow the blend above. <strong>Bills & big buys</strong> (fewer than 3 purchases a month) use the usual month only.')}</li>
            <li>${_t('<strong>One-off purchases</strong> - several times bigger than usual for their category - count as spent but are not multiplied by the pace.')}</li>
            <li>${_t('The <strong>likely range</strong> comes from how much the rest of the month varied in past months. It narrows as the month goes on.')}</li>
            <li>${_t('<strong>Safe to spend per day</strong> is income, minus card debt payments, what you already spent, cuotas and expected bills - divided by the days left.')}</li>
        </ul>
        <h4>${_t('How accurate has it been?')}</h4>
        ${accuracy}
        <h4>${_t('What you can do about it')}</h4>
        <ul class="fc-about-list">${actions.map(x => `<li>${x}</li>`).join('')}</ul>
    `;
}

// Spending habits & the path from saving to investing. Amounts are CRC-equivalent
// (USD converted at the Budgets rate) so one number answers "how much".
let lastInsights = null;
let lastCostOfDebt = null;
let currentAnalyticsPreset = '30d';

// Chart series colors (validated pair, light/dark steps): spending blue, income green.
function vizColors() {
    const dark = document.documentElement.getAttribute('data-theme') === 'dark';
    return dark
        ? { spend: '#338ced', income: '#0aac23', usd: '#e76624', grid: '#374151', muted: '#9CA3AF' }
        : { spend: '#257de0', income: '#008a17', usd: '#f47230', grid: '#E5E7EB', muted: '#6B7280' };
}

// Whole colones - analytics are about patterns, not cents.
const crcRound = (v) => `₡${Math.round(Math.abs(parseFloat(v) || 0)).toLocaleString(I18N.locale())}`;
const crcShort = (v) => {
    const n = Math.abs(parseFloat(v) || 0);
    if (n >= 1e6) return `₡${(n / 1e6).toLocaleString(I18N.locale(), { maximumFractionDigits: 1 })}M`;
    if (n >= 1e3) return `₡${Math.round(n / 1e3).toLocaleString(I18N.locale())}k`;
    return `₡${Math.round(n)}`;
};
// Bank names arrive in CAPS ("PRICE SMART") - show them as "Price Smart".
// Known acronyms (ICE, CR, BV...) stay upper-case.
const niceName = (name) => {
    if (!name || name !== name.toUpperCase()) return name || '';
    return name.toLowerCase().replace(/(^|[\s(\-*/,])([a-záéíóúñ])/g, (m, p, c) => p + c.toUpperCase())
        .replace(/\b([a-z]\.){2,}/gi, (m) => m.toUpperCase())          // I.C.E.
        .replace(/([A-Z]\.)([a-z])/g, (m, a, c) => a + c.toUpperCase())   // C.N.F.L.Paguelo
        .replace(/\b(cr|bv|usd|ice|aya|bac|llc|pbc|sa|sjo|dlc)\b/gi, (m) => m.toUpperCase());
};
// Long lists show the first few, with a "show all" toggle that survives re-renders.
const expandedLists = new Set();
const LIST_LIMIT = 6;
function listToggle(key, total) {
    if (total <= LIST_LIMIT) return '';
    return `<button type="button" class="an-more" onclick="toggleList('${key}')">${
        expandedLists.has(key) ? _t('Show less') : _t('Show all ({n})', { n: total })}</button>`;
}
function toggleList(key) {
    expandedLists.has(key) ? expandedLists.delete(key) : expandedLists.add(key);
    if (lastInsights) { renderCategoryBars(lastInsights); renderRecurring(lastInsights); renderHabitLists(lastInsights); }
}

const money = (v) => `<span class="money-value">${crcRound(v)}</span>`;
const pct = (v) => `${Math.round(v * 100)}%`;
// Change vs before: "18%" for normal moves, "×19" when it multiplied.
const changeLabel = (ch) => Math.abs(ch) >= 2 ? `×${(1 + ch).toLocaleString(I18N.locale(), { maximumFractionDigits: 1 })}` : pct(Math.abs(ch));

// ---- Personalization: thresholds (localStorage) and hidden recurring charges
const ANALYTICS_PREF_DEFAULTS = { small: 5000, frequent: 3, recMonths: 3, recVariation: 25 };

function loadJSON(key, fallback) {
    try { return { ...fallback, ...JSON.parse(localStorage.getItem(key) || '{}') }; } catch (e) { return { ...fallback }; }
}
function analyticsPrefs() { return loadJSON('analyticsPrefs', ANALYTICS_PREF_DEFAULTS); }
function hiddenRecurring() {
    try { return JSON.parse(localStorage.getItem('hiddenRecurring') || '[]'); } catch (e) { return []; }
}
function saveHiddenRecurring(list) {
    try { localStorage.setItem('hiddenRecurring', JSON.stringify(list)); } catch (e) { /* private mode */ }
}

function toggleAnalyticsSettings(force) {
    const panel = document.getElementById('an-settings');
    panel.hidden = force === undefined ? !panel.hidden : !force;
    document.getElementById('an-settings-btn').setAttribute('aria-expanded', String(!panel.hidden));
}

function fillAnalyticsSettings() {
    const p = analyticsPrefs();
    document.getElementById('pref-small').value = p.small;
    document.getElementById('pref-frequent').value = p.frequent;
    document.getElementById('pref-rec-months').value = p.recMonths;
    document.getElementById('pref-rec-variation').value = p.recVariation;
}

function applyAnalyticsPrefs() {
    const n = (id, min, max) => Math.min(max, Math.max(min, parseFloat(document.getElementById(id).value) || min));
    const prefs = {
        small: n('pref-small', 500, 1e7),
        frequent: Math.round(n('pref-frequent', 2, 50)),
        recMonths: Math.round(n('pref-rec-months', 2, 6)),
        recVariation: n('pref-rec-variation', 5, 100),
    };
    try { localStorage.setItem('analyticsPrefs', JSON.stringify(prefs)); } catch (e) { /* private mode */ }
    loadAnalytics(currentAnalyticsFilters);
}

function resetAnalyticsPrefs() {
    try { localStorage.removeItem('analyticsPrefs'); } catch (e) { /* private mode */ }
    saveHiddenRecurring([]);
    fillAnalyticsSettings();
    loadAnalytics(currentAnalyticsFilters);
}

async function saveAnalyticsRate() {
    const rate = parseFloat(document.getElementById('an-usd-rate').value);
    if (!(rate > 0)) {
        showNotification(_t('Enter a rate greater than 0'), 'error');
        return;
    }
    try {
        await API.Budgets.updateSettings({ usd_to_crc_rate: rate });
        lastCostOfDebt = null;   // its CRC totals use the rate too
        showNotification(_t('Dollar rate updated'), 'success');
        await loadAnalytics(currentAnalyticsFilters);
    } catch (error) {
        console.error('Failed to save rate:', error);
        showNotification(_t('Failed: {error}', { error: _t(error.message) }), 'error');
    }
}

// "?" next to each section title: a short in-place explanation of what it shows
// and how to use it. Keys match data-help on the card titles.
const ANALYTICS_HELP = {
    cashflow: "Income logged (or the expected income from Budgets when a month has none) against purchases. The gap is what could be saved. Log every paycheck and bonus in Transactions → Income to make it real. Use it once a month: if spending passes income, the difference is going on the card.",
    categories: "Spending per category in the range, with the change against the previous period of the same length (▲ up, ▼ down, ×N multiplied). The category that keeps going up is the one to give a limit in Budgets. If a lot lands in \"Uncategorized\", add rules in Categories.",
    recurring: "Charges from the same place with a similar amount in several of the last 6 months: subscriptions, insurance, services. Review them monthly - cancelling one you don't use is a permanent saving. Hide the ones you know are fixed (like rent) so they don't inflate the total. Tune what counts as recurring in Adjust.",
    small: "Purchases under the threshold (Adjust to change it). Each one is small, together they're a real monthly amount - the easiest lever because cutting them doesn't take big sacrifices.",
    frequent: "Places visited several times in the range (Adjust sets how many). The \"≈ per month\" estimate shows what the habit costs. Good candidates for a weekly limit.",
    weekday: "Average spent on each day of the week in the range. A peak on a day tells when to be careful (or which day a big fixed payment lands).",
    largest: "The 3 biggest purchases in the range, to tell an expensive month caused by one-off purchases from one caused by habits.",
    monthly: "Spending per month in each currency, each with its own scale. Watch whether dollar spending grows - with a moving exchange rate, it's a risk.",
    cards: "How much goes on each card. Concentrate spending on the card with the best benefits and avoid carrying a balance on the one with the highest interest.",
    plan: "The usual order to go from saving to investing: spend less than you earn, pay off expensive debt (its interest beats almost any investment), build an emergency fund, then invest automatically every month. Steps turn green when your data shows they're done.",
};

function initAnalyticsHelp() {
    document.querySelectorAll('#view-analytics [data-help]').forEach(h => {
        if (h.querySelector('.an-help')) return;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'an-help';
        btn.textContent = '?';
        btn.setAttribute('aria-label', _t('What is this?'));
        btn.setAttribute('aria-expanded', 'false');
        btn.onclick = () => {
            const card = h.closest('.an-card');
            let box = card.querySelector('.an-help-text');
            if (box) { box.remove(); btn.setAttribute('aria-expanded', 'false'); return; }
            box = document.createElement('p');
            box.className = 'an-help-text';
            box.textContent = _t(ANALYTICS_HELP[h.dataset.help]);
            h.insertAdjacentElement('afterend', box);
            btn.setAttribute('aria-expanded', 'true');
        };
        h.appendChild(btn);
    });
}

async function loadAnalytics(filters = {}) {
    try {
        currentAnalyticsFilters = filters;
        initAnalyticsHelp();
        const p = analyticsPrefs();
        const [ins, debt] = await Promise.all([
            API.Analytics.getInsights({
                ...filters,
                small_threshold: p.small,
                frequent_min_visits: p.frequent,
                recurring_min_months: p.recMonths,
                recurring_max_variation: p.recVariation / 100,
            }),
            lastCostOfDebt ? Promise.resolve(lastCostOfDebt) : API.Analytics.getCostOfDebt().catch(() => null),
        ]);
        lastInsights = ins;
        lastCostOfDebt = debt;
        renderInsights(ins, debt);
        await loadCurrencyCharts(filters);
    } catch (error) {
        console.error('Failed to load analytics:', error);
        showNotification(_t('Failed to load analytics'), 'error');
    }
}

function renderInsights(ins, debt) {
    const num = parseFloat;
    document.querySelectorAll('#view-analytics [data-preset]').forEach(b =>
        b.classList.toggle('active', b.dataset.preset === currentAnalyticsPreset));
    document.getElementById('an-range-label').textContent =
        `${formatDate(ins.start_date)} – ${formatDate(ins.end_date)} · ${_tp(ins.days, '{n} day', '{n} days', { n: ins.days })}`;

    // ---- KPIs
    const total = num(ins.total);
    const prev = num(ins.previous_total);
    const change = prev > 0 ? (total - prev) / prev : null;
    const delta = change === null ? '' : `<span class="an-delta ${change > 0 ? 'up' : 'down'}">${change > 0 ? '▲' : '▼'} ${changeLabel(change)}</span>`;
    document.getElementById('an-kpis').innerHTML = `
        <div class="an-kpi an-kpi-main">
            <div class="an-kpi-label">${_t('Spent')}</div>
            <div class="an-kpi-value">${money(total)}</div>
            <div class="an-kpi-sub">${delta} ${change === null ? '' : _t('vs the previous {n} days', { n: ins.days })}</div>
        </div>
        <div class="an-kpi">
            <div class="an-kpi-label">${_t('Per day')}</div>
            <div class="an-kpi-value">${money(ins.daily_average)}</div>
            <div class="an-kpi-sub">${_t('≈ {amount} a month at this pace', { amount: money(num(ins.daily_average) * 30) })}</div>
        </div>
        <div class="an-kpi">
            <div class="an-kpi-label">${_t('Average purchase')}</div>
            <div class="an-kpi-value">${money(ins.average_ticket)}</div>
            <div class="an-kpi-sub">${_tp(ins.count, '{n} purchase', '{n} purchases', { n: ins.count })}</div>
        </div>
        <div class="an-kpi">
            <div class="an-kpi-label">${_t('On weekends')}</div>
            <div class="an-kpi-value">${pct(num(ins.weekend_share))}</div>
            <div class="an-kpi-sub">${_t('of spending (2 of 7 days = 29%)')}</div>
        </div>
    `;

    const rate = parseFloat(ins.usd_to_crc_rate);
    document.getElementById('an-rate-chip').textContent = `US$1 = ₡${rate.toLocaleString(I18N.locale(), { maximumFractionDigits: 2 })}`;
    document.getElementById('an-usd-rate').value = rate;
    fillAnalyticsSettings();

    renderCashflow(ins);
    renderWeekdays(ins);
    renderHabitLists(ins);
    renderCategoryBars(ins);
    renderRecurring(ins);
    renderSavingSteps(ins, debt);

    const monthly = document.getElementById('calc-monthly');
    if (!monthly.dataset.touched) {
        // Start from 10% of expected income - a common first target.
        const income = num(ins.expected_monthly_income) || 0;
        monthly.value = income > 0 ? Math.round(income * 0.1 / 5000) * 5000 : 50000;
    }
    monthly.oninput = () => { monthly.dataset.touched = '1'; renderInvestCalc(); };
    renderInvestCalc();
    prefillCalculators(ins, debt);
    setCalculator(localStorage.getItem('analyticsCalc') || 'cdp');
}

function monthName(ym, style = 'short') {
    const [y, m] = ym.split('-').map(Number);
    return new Date(y, m - 1, 1).toLocaleString(I18N.locale(), { month: style });
}

function renderCashflow(ins) {
    const num = parseFloat;
    const months = ins.months;
    const c = vizColors();
    const lede = document.getElementById('an-cashflow-lede');
    const note = document.getElementById('an-cashflow-note');
    if (months.length === 0) {
        lede.textContent = '';
        document.getElementById('chart-cashflow').innerHTML = `<p class="empty-state-text">${_t('No data yet')}</p>`;
        return;
    }

    // Full months only for the average (the current month is still running).
    const full = months.slice(0, -1).length ? months.slice(0, -1) : months;
    const avgSpent = full.reduce((a, m) => a + num(m.spent), 0) / full.length;
    const avgIncome = full.reduce((a, m) => a + num(m.income), 0) / full.length;
    const gap = avgIncome - avgSpent;
    lede.innerHTML = avgIncome <= 0
        ? _t('Log income in Budgets to see how much is left each month.')
        : gap >= 0
            ? _t('On average <strong>{spent}</strong> goes out of <strong>{income}</strong> coming in: about <strong>{gap} a month ({rate})</strong> could be saved.', {
                spent: money(avgSpent), income: money(avgIncome), gap: money(gap), rate: pct(gap / avgIncome) })
            : _t('On average <strong>{spent}</strong> goes out of <strong>{income}</strong> coming in: <strong>{gap} a month more than what comes in</strong>, which usually ends up as card debt.', {
                spent: money(avgSpent), income: money(avgIncome), gap: money(-gap) });
    note.textContent = months.some(m => m.income_estimated)
        ? _t('Months without logged income use the expected income from Budgets. The current month is still running and is left out of the average.')
        : _t('The current month is still running and is left out of the average.');

    renderChart('#chart-cashflow', {
        chart: { type: 'bar', height: 280, toolbar: { show: false }, fontFamily: 'inherit' },
        series: [
            { name: _t('Income'), data: months.map(m => Math.round(num(m.income))) },
            { name: _t('Spending'), data: months.map(m => Math.round(num(m.spent))) },
        ],
        colors: [c.income, c.spend],
        plotOptions: { bar: { columnWidth: '58%', borderRadius: 4, borderRadiusApplication: 'end' } },
        stroke: { show: true, width: 2, colors: ['transparent'] },
        dataLabels: { enabled: false },
        xaxis: { categories: months.map(m => monthName(m.month)), axisBorder: { show: false }, axisTicks: { show: false } },
        yaxis: { labels: { formatter: crcShort } },
        grid: { borderColor: c.grid, strokeDashArray: 3 },
        legend: { position: 'top', horizontalAlign: 'left', markers: { shape: 'circle' } },
        tooltip: {
            shared: true, intersect: false,
            y: { formatter: (v, { seriesIndex, dataPointIndex }) => {
                const m = months[dataPointIndex];
                const extra = seriesIndex === 0 && m.income_estimated ? ` (${_t('expected')})` : '';
                return `${crcRound(v)}${extra}`;
            } },
        },
    });
}

function renderWeekdays(ins) {
    const num = parseFloat;
    const c = vizColors();
    // Monday-first, labelled in the UI language.
    const names = [...Array(7)].map((_, i) =>
        new Date(2024, 0, 1 + i).toLocaleDateString(I18N.locale(), { weekday: 'short' }));
    const avgs = ins.weekdays.map(w => num(w.average));
    const top = avgs.indexOf(Math.max(...avgs));
    const fullNames = [...Array(7)].map((_, i) =>
        new Date(2024, 0, 1 + i).toLocaleDateString(I18N.locale(), { weekday: 'long' }));
    document.getElementById('an-weekday-lede').innerHTML = Math.max(...avgs) > 0
        ? _t('<strong>{day}</strong> is the heaviest day: {amount} on average.', { day: fullNames[top], amount: money(avgs[top]) })
        : '';

    renderChart('#chart-weekday', {
        chart: { type: 'bar', height: 230, toolbar: { show: false }, fontFamily: 'inherit' },
        series: [{ name: _t('Average spent'), data: avgs.map(Math.round) }],
        colors: [({ dataPointIndex }) => dataPointIndex === top ? c.spend : `${c.spend}66`],
        plotOptions: { bar: { columnWidth: '55%', borderRadius: 4, borderRadiusApplication: 'end' } },
        dataLabels: { enabled: false },
        xaxis: { categories: names, axisBorder: { show: false }, axisTicks: { show: false } },
        yaxis: { labels: { formatter: crcShort } },
        grid: { borderColor: c.grid, strokeDashArray: 3 },
        tooltip: { y: { formatter: (v, { dataPointIndex }) =>
            `${crcRound(v)} · ${_tp(ins.weekdays[dataPointIndex].count, '{n} purchase', '{n} purchases', { n: ins.weekdays[dataPointIndex].count })}` } },
    });
}

function renderHabitLists(ins) {
    const num = parseFloat;
    const total = num(ins.total) || 1;

    document.getElementById('an-frequent-lede').textContent =
        _t('Places visited {n}+ times in this range - small amounts that add up.', { n: analyticsPrefs().frequent });
    const freq = expandedLists.has('freq') ? ins.frequent : ins.frequent.slice(0, LIST_LIMIT);
    document.getElementById('an-frequent').innerHTML = ins.frequent.length ? freq.map(m => `
        <div class="an-row">
            <div class="an-row-main">
                <div class="an-row-title">${escapeHtml(niceName(m.name))}</div>
                <div class="an-row-sub">${_t('{n} visits · {avg} each', { n: m.visits, avg: money(m.average) })}</div>
            </div>
            <div class="an-row-value">
                ${money(m.total)}
                ${ins.days >= 28 ? `<div class="an-row-sub">${_t('≈ {amount}/month', { amount: money(m.per_month) })}</div>` : ''}
            </div>
        </div>`).join('') + listToggle('freq', ins.frequent.length)
        : `<p class="empty-state-text">${_t('No place repeats {n}+ times in this range.', { n: analyticsPrefs().frequent })}</p>`;

    const small = num(ins.small_total);
    const perMonth = small / ins.days * 30;
    document.getElementById('an-small').innerHTML = `
        <div class="an-big">${money(small)}</div>
        <p class="an-lede">${_t('{n} purchases under {limit} - {share} of the spending in this range.', {
            n: ins.small_count, limit: crcRound(ins.small_threshold), share: pct(small / total) })}</p>
        ${ins.days < 14 ? '' : `<div class="an-callout">${_t('At this pace that is <strong>{month}</strong> a month, or <strong>{year}</strong> a year. Halving it would free {half} a month.', {
            month: money(perMonth), year: money(perMonth * 12), half: money(perMonth / 2) })}</div>`}
    `;

    document.getElementById('an-largest').innerHTML = ins.largest.length ? ins.largest.map(p => `
        <div class="an-row">
            <div class="an-row-main">
                <div class="an-row-title">${escapeHtml(niceName(p.name) || _t('Unknown'))}</div>
                <div class="an-row-sub">${formatDate(p.date)} · ${_t('{share} of the range', { share: pct(num(p.amount) / total) })}</div>
            </div>
            <div class="an-row-value">${money(p.amount)}</div>
        </div>`).join('') : `<p class="empty-state-text">${_t('No purchases in this range')}</p>`;
}

function renderCategoryBars(ins) {
    const num = parseFloat;
    const cats = ins.categories.filter(c => num(c.amount) > 0);
    const max = Math.max(...cats.map(c => num(c.amount)), 1);

    // Biggest increase vs the previous period, in colones.
    const movers = ins.categories
        .map(c => ({ ...c, diff: num(c.amount) - num(c.previous_amount) }))
        .filter(c => num(c.previous_amount) > 0)
        .sort((a, b) => b.diff - a.diff);
    document.getElementById('an-categories-lede').innerHTML = movers.length && movers[0].diff > 0
        ? _t('<strong>{name}</strong> grew the most: {amount} more than the previous {n} days.', {
            name: escapeHtml(_tc(movers[0].name)), amount: money(movers[0].diff), n: ins.days })
        : _t('Share of spending, compared with the previous {n} days.', { n: ins.days });

    const visible = expandedLists.has('cats') ? cats : cats.slice(0, LIST_LIMIT);
    document.getElementById('an-categories').innerHTML = cats.length ? visible.map(c => {
        const amount = num(c.amount);
        const before = num(c.previous_amount);
        const ch = before > 0 ? (amount - before) / before : null;
        // Only changes worth noticing get a mark; small wiggles stay quiet.
        const delta = ch !== null && Math.abs(ch) >= 0.15
            ? `<span class="an-delta ${ch > 0 ? 'up' : 'down'}">${ch > 0 ? '↑' : '↓'} ${changeLabel(ch)}</span>` : '';
        return `
            <div class="an-bar-row" title="${escapeHtml(_t('Previous {n} days: {amount}', { n: ins.days, amount: crcRound(before) }))}">
                <div class="an-bar-label">
                    <span>${escapeHtml(c.icon || '')} ${escapeHtml(_tc(c.name))}</span>
                    <span class="an-bar-nums">${delta}${money(amount)}</span>
                </div>
                <div class="an-bar-track"><span class="an-bar-fill" style="width:${amount / max * 100}%"></span></div>
            </div>`;
    }).join('') + listToggle('cats', cats.length) : `<p class="empty-state-text">${_t('No purchases in this range')}</p>`;
}

function renderRecurring(ins) {
    const num = parseFloat;
    const hidden = hiddenRecurring();
    const shown = ins.recurring.filter(r => !hidden.includes(r.name.toUpperCase()));
    const yearly = shown.reduce((a, r) => a + num(r.yearly), 0);
    const p = analyticsPrefs();
    document.getElementById('an-recurring-lede').innerHTML = shown.length
        ? _t('Same place, similar amount, {m}+ of the last 6 months: <strong>{year} a year</strong>. Worth checking which ones are still needed.', { m: p.recMonths, year: money(yearly) })
        : _t('Nothing repeats monthly yet - it needs a few months of history.');
    const visible = expandedLists.has('rec') ? shown : shown.slice(0, LIST_LIMIT);
    document.getElementById('an-recurring').innerHTML = visible.map(r => `
        <div class="an-row" title="${escapeHtml(_t('{n} months · last {date}', { n: r.months, date: formatDate(r.last_date) }))} · ${escapeHtml(crcRound(r.yearly))}/${_t('yr')}">
            <div class="an-row-main">
                <span class="an-row-title">${escapeHtml(niceName(r.name))}</span>
                <button type="button" class="an-row-link" data-name="${escapeHtml(r.name)}" onclick="hideRecurring(this.dataset.name)">${_t('Hide')}</button>
            </div>
            <div class="an-row-value">${money(r.monthly)}<span class="an-muted">/${_t('mo')}</span></div>
        </div>`).join('') + listToggle('rec', shown.length);

    const foot = document.getElementById('an-hidden-recurring');
    foot.innerHTML = hidden.length
        ? `${escapeHtml(_tp(hidden.length, '{n} recurring charge hidden', '{n} recurring charges hidden', { n: hidden.length }))} ·
           <button type="button" class="link-btn" onclick="showAllRecurring()">${_t('Show all')}</button>`
        : '';
}

function hideRecurring(name) {
    const list = hiddenRecurring();
    if (!list.includes(name.toUpperCase())) list.push(name.toUpperCase());
    saveHiddenRecurring(list);
    if (lastInsights) renderRecurring(lastInsights);
    showNotification(_t('Hidden from recurring charges - "Adjust" brings it back'), 'success');
}

function showAllRecurring() {
    saveHiddenRecurring([]);
    if (lastInsights) renderRecurring(lastInsights);
}

// ---- Calculators
function setCalculator(name) {
    if (!['cdp', 'debt', 'goal', 'invest', 'fx'].includes(name)) name = 'cdp';
    try { localStorage.setItem('analyticsCalc', name); } catch (e) { /* private mode */ }
    document.querySelectorAll('#view-analytics [data-calc]').forEach(b => {
        b.classList.toggle('active', b.dataset.calc === name);
        b.setAttribute('aria-selected', String(b.dataset.calc === name));
    });
    document.querySelectorAll('#view-analytics [data-calc-panel]').forEach(p => { p.hidden = p.dataset.calcPanel !== name; });
    ({ cdp: renderCdpCalc, debt: renderDebtCalc, goal: renderGoalCalc, invest: renderInvestCalc, fx: () => renderFx('usd') })[name]();
}

// Pre-fill from real data once; anything the user typed is kept.
function prefillCalculators(ins, debt) {
    const num = parseFloat;
    const setIfEmpty = (id, value) => {
        const el = document.getElementById(id);
        if (!el.dataset.touched && value > 0) el.value = Math.round(value);
        el.addEventListener('input', () => { el.dataset.touched = '1'; }, { once: true });
    };
    if (debt && debt.has_data) {
        setIfEmpty('debt-balance', num(debt.total_debt_crc));
        const apr = Math.max(num(debt.apr_crc) || 0, num(debt.apr_usd) || 0);
        const aprEl = document.getElementById('debt-apr');
        if (!aprEl.dataset.touched && apr > 0) aprEl.value = apr;
        setIfEmpty('debt-payment', num(debt.minimum_payment_crc));
    }
    const months = ins.months.length > 1 ? ins.months.slice(0, -1) : ins.months;
    const avgSpent = months.reduce((a, m) => a + num(m.spent), 0) / (months.length || 1);
    const avgIncome = months.reduce((a, m) => a + num(m.income), 0) / (months.length || 1);
    setIfEmpty('goal-target', Math.round(avgSpent * 3 / 10000) * 10000);
    setIfEmpty('goal-monthly', Math.max(Math.round((avgIncome - avgSpent) / 5000) * 5000, 0) || Math.round(avgIncome * 0.1 / 5000) * 5000);
}

function monthsLabel(n) {
    const y = Math.floor(n / 12), m = n % 12;
    const parts = [];
    if (y) parts.push(_tp(y, '{n} year', '{n} years', { n: y }));
    if (m || !y) parts.push(_tp(m, '{n} month', '{n} months', { n: m }));
    return parts.join(' ');
}

function inMonths(n) {
    const d = new Date();
    d.setMonth(d.getMonth() + n);
    return d.toLocaleDateString(I18N.locale(), { month: 'long', year: 'numeric' });
}

// Months and interest to pay `balance` at `apr`% with a fixed monthly payment.
function payoff(balance, apr, payment) {
    const r = apr / 100 / 12;
    let bal = balance, interest = 0, months = 0;
    while (bal > 0.5 && months < 600) {
        const i = bal * r;
        if (payment <= i) return null;            // never pays off
        interest += i;
        bal = bal + i - payment;
        months++;
    }
    return months >= 600 ? null : { months, interest };
}

// ---- Term deposit (CDP): simple interest on the principal, as banks quote it.
// Costa Rican institutions' 12-month rates live in /static/data/cdp_rates.json
// (update it as they change); a typed rate is remembered per currency as "Custom".
const CDP_DEFAULT_RATES = { CRC: 6.76, USD: 4.41 };
let cdpInstitutions = null;

function cdpRates() { return loadJSON('cdpRates', CDP_DEFAULT_RATES); }

async function loadCdpInstitutions() {
    if (cdpInstitutions) return cdpInstitutions;
    try {
        const res = await fetch(`${APP_BASE}static/data/cdp_rates.json`, { cache: 'no-cache' });
        cdpInstitutions = (await res.json()).institutions || [];
    } catch (e) {
        console.error('Failed to load CDP rates:', e);
        cdpInstitutions = [];
    }
    return cdpInstitutions;
}

function cdpRateOf(inst, cur) { return inst[cur === 'USD' ? 'usd' : 'crc']; }

function fillCdpInstitutions() {
    const cur = document.getElementById('cdp-currency').value;
    const sel = document.getElementById('cdp-institution');
    const saved = localStorage.getItem('cdpInstitution') ?? 'Multimoney';
    sel.innerHTML = `<option value="">${_t('Custom rate')}</option>` + (cdpInstitutions || []).map(i => {
        const r = cdpRateOf(i, cur);
        return `<option value="${escapeHtml(i.name)}" ${r == null ? 'disabled' : ''}>${escapeHtml(i.name)} · ${r == null ? '—' : r.toFixed(2) + '%'}</option>`;
    }).join('');
    const inst = (cdpInstitutions || []).find(i => i.name === saved && cdpRateOf(i, cur) != null);
    sel.value = inst ? inst.name : '';
    document.getElementById('cdp-rate').value = inst ? cdpRateOf(inst, cur) : cdpRates()[cur];
}

function onCdpInstitutionChange() {
    const name = document.getElementById('cdp-institution').value;
    try { localStorage.setItem('cdpInstitution', name); } catch (e) { /* private mode */ }
    fillCdpInstitutions();
    renderCdpCalc();
}

function onCdpRateInput() {
    // Typing a rate means it's no longer the institution's published one.
    document.getElementById('cdp-institution').value = '';
    try { localStorage.setItem('cdpInstitution', ''); } catch (e) { /* private mode */ }
    saveCdpRate();
    renderCdpCalc();
}

function onCdpCurrencyChange() {
    const cur = document.getElementById('cdp-currency').value;
    const amount = document.getElementById('cdp-amount');
    if (!amount.dataset.touched) amount.value = cur === 'USD' ? 5000 : 2000000;
    fillCdpInstitutions();
    renderCdpCalc();
}

function pickCdpInstitution(name) {
    document.getElementById('cdp-institution').value = name;
    onCdpInstitutionChange();
}

function saveCdpRate() {
    const cur = document.getElementById('cdp-currency').value;
    const rate = parseFloat(document.getElementById('cdp-rate').value);
    if (!(rate >= 0)) return;
    try { localStorage.setItem('cdpRates', JSON.stringify({ ...cdpRates(), [cur]: rate })); } catch (e) { /* private mode */ }
}

async function renderCdpCalc() {
    const amountEl = document.getElementById('cdp-amount');
    const rateEl = document.getElementById('cdp-rate');
    const cur = document.getElementById('cdp-currency').value;
    if (!cdpInstitutions) { await loadCdpInstitutions(); fillCdpInstitutions(); }
    if (rateEl.value === '') rateEl.value = cdpRates()[cur];
    if (amountEl.value === '' && !amountEl.dataset.touched) amountEl.value = cur === 'USD' ? 5000 : 2000000;
    amountEl.oninput = () => { amountEl.dataset.touched = '1'; renderCdpCalc(); };

    const amount = Math.max(parseFloat(amountEl.value) || 0, 0);
    const gross = Math.max(parseFloat(rateEl.value) || 0, 0) / 100;
    const months = Math.max(parseInt(document.getElementById('cdp-months').value) || 0, 0);
    const tax = Math.min(Math.max(parseFloat(document.getElementById('cdp-tax').value) || 0, 0), 100) / 100;
    const net = gross * (1 - tax);
    const fmt = (v) => `<span class="money-value">${cur === 'USD' ? formatCurrency(v, 'USD') : crcRound(v)}</span>`;
    const out = document.getElementById('cdp-result');
    const table = document.getElementById('cdp-table');
    const compare = document.getElementById('cdp-compare');
    if (!amount || !months) { out.innerHTML = ''; table.innerHTML = ''; compare.innerHTML = ''; return; }

    const perMonth = amount * net / 12;
    const total = perMonth * months;
    out.innerHTML = `
        <div><span class="an-kpi-label">${_t('Per month')}</span><div class="an-kpi-value an-pos">+${fmt(perMonth)}</div></div>
        <div><span class="an-kpi-label">${_t('Per year')}</span><div class="an-kpi-value an-pos">+${fmt(amount * net)}</div></div>
        <div><span class="an-kpi-label">${_t('After {n} months', { n: months })}</span><div class="an-kpi-value">${fmt(amount + total)}</div>
            <div class="an-kpi-sub">${_t('{interest} in interest, after tax', { interest: fmt(total) })}</div></div>
    `;

    // Breakdown + what the money would cost if it went on the card instead.
    const debt = lastCostOfDebt && lastCostOfDebt.has_data ? lastCostOfDebt : null;
    const cardApr = debt ? (parseFloat(cur === 'USD' ? debt.apr_usd : debt.apr_crc) || 0) / 100 : 0;
    table.innerHTML = `
        <div class="an-cdp-rows">
            <div class="an-cdp-row"><span>${_t('Gross rate')}</span><span>${(gross * 100).toFixed(2)}%</span></div>
            <div class="an-cdp-row"><span>${_t('Net rate (after {tax}% tax)', { tax: +(tax * 100).toFixed(1) })}</span><span>${(net * 100).toFixed(2)}%</span></div>
            <div class="an-cdp-row"><span>${_t('Interest before tax, whole term')}</span><span>${fmt(amount * gross / 12 * months)}</span></div>
            <div class="an-cdp-row"><span>${_t('Tax withheld')}</span><span>−${fmt(amount * gross * tax / 12 * months)}</span></div>
        </div>
        <p class="an-lede an-cdp-note">${_t('Spending {amount} instead of depositing it costs {lost} a year in interest it would have earned.', { amount: fmt(amount), lost: fmt(amount * net) })}${
            cardApr > net ? ' ' + _t('Paying off card debt at {apr}% "earns" more: {saved} a year in interest avoided on the same amount.', {
                apr: (cardApr * 100).toFixed(1), saved: fmt(amount * cardApr) }) : ''}</p>
    `;

    // Same deposit at each Costa Rican institution, best first.
    const selected = document.getElementById('cdp-institution').value;
    const rows = (cdpInstitutions || [])
        .map(i => ({ ...i, rate: cdpRateOf(i, cur) }))
        .filter(i => i.rate != null)
        .sort((a, b) => b.rate - a.rate);
    const best = rows.length ? rows[0].rate : 0;
    compare.innerHTML = rows.length ? `
        <h4 class="an-cdp-title">${_t('Compare institutions ({currency}, 12-month rates)', { currency: cur })}</h4>
        <div class="an-cdp-compare">
            <div class="an-cdp-crow head">
                <span>${_t('Institution')}</span><span>${_t('Gross')}</span><span>${_t('Per month')}</span><span>${_t('Per year')}</span><span>${_t('As of')}</span>
            </div>
            ${rows.map(i => {
                const yr = amount * i.rate / 100 * (1 - tax);
                return `<button type="button" class="an-cdp-crow${i.name === selected ? ' selected' : ''}" onclick="pickCdpInstitution(this.dataset.name)" data-name="${escapeHtml(i.name)}" title="${escapeHtml(i.note || '')}">
                    <span>${escapeHtml(i.name)}${i.rate === best ? ` <span class="an-cdp-best">${_t('best')}</span>` : ''}</span>
                    <span>${i.rate.toFixed(2)}%</span>
                    <span>${fmt(yr / 12)}</span>
                    <span>${fmt(yr)}</span>
                    <span class="an-muted"><a href="${escapeHtml(i.source)}" target="_blank" rel="noopener" onclick="event.stopPropagation()">${escapeHtml(i.as_of)}</a></span>
                </button>`;
            }).join('')}
        </div>
        <p class="an-footnote">${_t('Published rates collected from each institution or comparison sites - they change often and some may be out of date. Confirm with the institution before depositing. Click a row to use its rate. The list lives in frontend/static/data/cdp_rates.json.')}</p>
    ` : '';
}

function renderDebtCalc() {
    const v = (id) => Math.max(parseFloat(document.getElementById(id).value) || 0, 0);
    const balance = v('debt-balance'), apr = v('debt-apr'), payment = v('debt-payment'), extra = v('debt-extra');
    const out = document.getElementById('debt-result');
    if (!balance || !payment) { out.innerHTML = `<p class="an-lede">${_t('Enter a balance and a monthly payment.')}</p>`; return; }
    const base = payoff(balance, apr, payment);
    if (!base) {
        out.innerHTML = `<div class="an-callout an-callout-warn">${_t('At {payment} a month the interest ({interest}) eats the whole payment - this debt never goes down. Pay more than the interest.', {
            payment: money(payment), interest: money(balance * apr / 100 / 12) })}</div>`;
        return;
    }
    const faster = extra > 0 ? payoff(balance, apr, payment + extra) : null;
    out.innerHTML = `
        <div><span class="an-kpi-label">${_t('Paid off in')}</span><div class="an-kpi-value">${monthsLabel(base.months)}</div><div class="an-kpi-sub">${inMonths(base.months)}</div></div>
        <div><span class="an-kpi-label">${_t('Interest paid')}</span><div class="an-kpi-value">${money(base.interest)}</div></div>
        ${faster ? `<div><span class="an-kpi-label">${_t('With {extra} more a month', { extra: crcRound(extra) })}</span>
            <div class="an-kpi-value an-pos">${monthsLabel(faster.months)}</div>
            <div class="an-kpi-sub">${_t('saves {amount} in interest', { amount: money(base.interest - faster.interest) })}</div></div>` : ''}
    `;
}

function renderGoalCalc() {
    const v = (id) => Math.max(parseFloat(document.getElementById(id).value) || 0, 0);
    const target = v('goal-target'), saved = v('goal-saved'), monthly = v('goal-monthly'), r = v('goal-rate') / 100 / 12;
    const out = document.getElementById('goal-result');
    if (!target) { out.innerHTML = ''; return; }
    if (saved >= target) { out.innerHTML = `<div class="an-callout">${_t('Goal already reached.')}</div>`; return; }
    if (!monthly) { out.innerHTML = `<p class="an-lede">${_t('Enter how much you can save per month.')}</p>`; return; }
    let bal = saved, months = 0;
    while (bal < target && months < 600) { bal = bal * (1 + r) + monthly; months++; }
    out.innerHTML = months >= 600 ? `<p class="an-lede">${_t('More than 50 years at this pace.')}</p>` : `
        <div><span class="an-kpi-label">${_t('Reached in')}</span><div class="an-kpi-value">${monthsLabel(months)}</div><div class="an-kpi-sub">${inMonths(months)}</div></div>
        <div><span class="an-kpi-label">${_t('Saving per month')}</span><div class="an-kpi-value">${money(monthly)}</div></div>
        <div><span class="an-kpi-label">${_t('To get there in 12 months')}</span><div class="an-kpi-value">${money(Math.max(target - saved, 0) / 12)}</div><div class="an-kpi-sub">${_t('per month')}</div></div>
    `;
}

function renderFx(from) {
    const rate = lastInsights ? parseFloat(lastInsights.usd_to_crc_rate) : 0;
    const usd = document.getElementById('fx-usd'), crc = document.getElementById('fx-crc');
    if (!rate) return;
    if (from === 'usd' && usd.value !== '') crc.value = Math.round(parseFloat(usd.value) * rate);
    if (from === 'crc' && crc.value !== '') usd.value = (parseFloat(crc.value) / rate).toFixed(2);
    document.getElementById('fx-result').innerHTML =
        `<p class="an-lede">${_t('Rate used: US$1 = ₡{rate}. Change it in "Adjust".', { rate: rate.toLocaleString(I18N.locale()) })}</p>`;
}

// The usual order: spend less than you earn -> kill expensive debt -> emergency fund -> invest.
function renderSavingSteps(ins, debt) {
    const num = parseFloat;
    const months = ins.months.length > 1 ? ins.months.slice(0, -1) : ins.months;
    const avgSpent = months.reduce((a, m) => a + num(m.spent), 0) / (months.length || 1);
    const avgIncome = months.reduce((a, m) => a + num(m.income), 0) / (months.length || 1);
    const gap = avgIncome - avgSpent;
    const totalDebt = debt && debt.has_data ? num(debt.total_debt_crc) : 0;
    const apr = debt ? Math.max(num(debt.apr_crc) || 0, num(debt.apr_usd) || 0) : 0;

    const steps = [
        {
            done: avgIncome > 0 && gap > 0,
            title: _t('Spend less than what comes in'),
            body: avgIncome <= 0 ? _t('Log income in Budgets to measure it.')
                : gap > 0 ? _t('Done on average: {gap} a month left over. Moving it out on payday (before spending) is what makes it stick.', { gap: money(gap) })
                : _t('Right now {gap} a month more goes out than comes in. Small purchases and recurring charges above are the easiest places to start.', { gap: money(-gap) }),
        },
        {
            done: debt && debt.has_data && totalDebt < 1,
            title: _t('Pay off expensive card debt'),
            body: !debt || !debt.has_data ? _t('Import a card statement from the Dashboard to see the real cost of the debt.')
                : totalDebt < 1 ? _t('No card debt. Keep paying the full balance every month.')
                : _t('{debt} owed, costing about {cost} a month in interest and insurance. At {apr}% a year, every colón paid off "earns" more than almost any investment - with zero risk.', {
                    debt: money(totalDebt), cost: money(debt.monthly_cost_crc), apr: apr.toFixed(1) }),
        },
        {
            done: false,
            title: _t('Build an emergency fund'),
            body: _t('3 to 6 months of spending: <strong>{low} – {high}</strong>, in a separate savings account or short CDP, so an emergency doesn\'t go on the card.', {
                low: money(avgSpent * 3), high: money(avgSpent * 6) }),
        },
        {
            done: false,
            title: _t('Invest the rest, every month'),
            body: _t('Automatic monthly contributions to diversified, low-cost funds or CDPs. Time does most of the work - see the calculator below.'),
        },
    ];
    document.getElementById('an-steps').innerHTML = steps.map((s, i) => `
        <li class="an-step${s.done ? ' done' : ''}">
            <span class="an-step-num">${s.done ? '✓' : i + 1}</span>
            <div><strong>${s.title}</strong><p>${s.body}</p></div>
        </li>`).join('');
}

function renderInvestCalc() {
    const monthly = Math.max(parseFloat(document.getElementById('calc-monthly').value) || 0, 0);
    const rate = Math.max(parseFloat(document.getElementById('calc-rate').value) || 0, 0) / 100;
    const years = parseInt(document.getElementById('calc-years').value) || 10;
    document.getElementById('calc-years-label').textContent = _tp(years, '{n} year', '{n} years', { n: years });

    // Monthly compounding, contribution at the end of each month.
    const r = rate / 12;
    const contributed = [], balance = [];
    let bal = 0;
    for (let m = 1; m <= years * 12; m++) {
        bal = bal * (1 + r) + monthly;
        if (m % 12 === 0) { balance.push(Math.round(bal)); contributed.push(Math.round(monthly * m)); }
    }
    const put = monthly * years * 12;
    document.getElementById('calc-result').innerHTML = `
        <div><span class="an-kpi-label">${_t('You put in')}</span><div class="an-kpi-value">${money(put)}</div></div>
        <div><span class="an-kpi-label">${_t('Growth')}</span><div class="an-kpi-value an-pos">+${money(bal - put)}</div></div>
        <div><span class="an-kpi-label">${_t('Total after {n} years', { n: years })}</span><div class="an-kpi-value">${money(bal)}</div></div>
    `;

    const c = vizColors();
    renderChart('#chart-invest', {
        chart: { type: 'bar', stacked: true, height: 240, toolbar: { show: false }, fontFamily: 'inherit' },
        series: [
            { name: _t('Contributions'), data: contributed },
            { name: _t('Growth'), data: balance.map((b, i) => b - contributed[i]) },
        ],
        colors: [c.spend, c.income],
        plotOptions: { bar: { columnWidth: '60%', borderRadius: 3, borderRadiusApplication: 'end', borderRadiusWhenStacked: 'last' } },
        stroke: { show: true, width: 2, colors: [document.documentElement.getAttribute('data-theme') === 'dark' ? '#1F2937' : '#FFFFFF'] },
        dataLabels: { enabled: false },
        xaxis: { categories: balance.map((_, i) => _t('Yr {n}', { n: i + 1 })), axisBorder: { show: false }, axisTicks: { show: false } },
        yaxis: { labels: { formatter: crcShort } },
        grid: { borderColor: c.grid, strokeDashArray: 3 },
        legend: { position: 'top', horizontalAlign: 'left', markers: { shape: 'circle' } },
        tooltip: { shared: true, intersect: false, y: { formatter: (v) => crcRound(v) } },
    });
}

// ---- By currency: CRC and USD never summed - each gets its own chart/scale.
let analyticsCurrency = localStorage.getItem('analyticsCurrency') || 'CRC';
let currencyData = null;

async function loadCurrencyCharts({ start_date, end_date } = {}) {
    try {
        const [monthly, dailyCrc, dailyUsd, catCrc, catUsd, merCrc, merUsd, cards] = await Promise.all([
            API.Analytics.getMonthlyTrends(6),
            API.Analytics.getDailySpending({ currency: 'CRC', start_date, end_date }),
            API.Analytics.getDailySpending({ currency: 'USD', start_date, end_date }),
            API.Analytics.getSpendingByCategory({ currency: 'CRC', start_date, end_date }),
            API.Analytics.getSpendingByCategory({ currency: 'USD', start_date, end_date }),
            API.Analytics.getTopMerchants({ currency: 'CRC', start_date, end_date, limit: 8 }),
            API.Analytics.getTopMerchants({ currency: 'USD', start_date, end_date, limit: 8 }),
            API.Analytics.getSpendingByCard({ start_date, end_date }),
        ]);
        currencyData = {
            monthly, cards,
            daily: { CRC: dailyCrc, USD: dailyUsd },
            category: { CRC: catCrc, USD: catUsd },
            merchants: { CRC: merCrc, USD: merUsd },
        };
        renderMonthlyByCurrency();
        renderCurrencyCharts();
    } catch (error) {
        console.error('Failed to load currency charts:', error);
    }
}

function setAnalyticsCurrency(cur) {
    analyticsCurrency = cur;
    try { localStorage.setItem('analyticsCurrency', cur); } catch (e) { /* private mode */ }
    renderCurrencyCharts();
}

function fmtCur(v, cur) {
    const n = Math.abs(v);
    if (cur === 'USD') return `$${n.toLocaleString(I18N.locale(), { maximumFractionDigits: n >= 100 ? 0 : 2 })}`;
    return crcShort(v);
}

function emptyChart(id, cur) {
    document.querySelector(id).innerHTML =
        `<p class="empty-state-text">${_t('No {currency} spending in this range', { currency: cur })}</p>`;
}

function baseBar(c) {
    return {
        chart: { type: 'bar', height: 260, toolbar: { show: false }, fontFamily: 'inherit' },
        dataLabels: { enabled: false },
        grid: { borderColor: c.grid, strokeDashArray: 3 },
        plotOptions: { bar: { columnWidth: '55%', borderRadius: 4, borderRadiusApplication: 'end' } },
    };
}

// One continuous chart, CRC and USD as smooth lines. Each currency keeps its own
// scale (colored to match its line) - on a shared one the USD line would be flat.
function renderMonthlyByCurrency() {
    const c = vizColors();
    const months = currencyData.monthly;
    const label = (m) => /^\d{4}-\d{2}$/.test(m) ? monthName(m) : m;
    renderChart('#chart-month-currency', {
        chart: { type: 'area', height: 300, toolbar: { show: false }, zoom: { enabled: false }, fontFamily: 'inherit' },
        series: [
            { name: 'CRC', data: months.map(m => Math.round(parseFloat(m.total_crc))) },
            { name: 'USD', data: months.map(m => Math.round(parseFloat(m.total_usd) * 100) / 100) },
        ],
        colors: [c.spend, c.usd],
        stroke: { curve: 'smooth', width: 2.5 },
        fill: { type: 'gradient', gradient: { opacityFrom: 0.22, opacityTo: 0 } },
        markers: { size: 4, strokeWidth: 2, strokeColors: getComputedStyle(document.documentElement).getPropertyValue('--bg-primary').trim(), hover: { size: 6 } },
        dataLabels: { enabled: false },
        xaxis: { categories: months.map(m => label(m.month)), axisBorder: { show: false }, axisTicks: { show: false } },
        yaxis: [
            { seriesName: 'CRC', title: { text: 'CRC', style: { color: c.spend } }, labels: { formatter: (v) => fmtCur(v, 'CRC'), style: { colors: c.spend } } },
            { seriesName: 'USD', opposite: true, title: { text: 'USD', style: { color: c.usd } }, labels: { formatter: (v) => fmtCur(v, 'USD'), style: { colors: c.usd } } },
        ],
        grid: { borderColor: c.grid, strokeDashArray: 3 },
        legend: { position: 'top', horizontalAlign: 'left', markers: { shape: 'circle' } },
        tooltip: { shared: true, intersect: false, y: { formatter: (v, { seriesIndex }) => seriesIndex === 1 ? formatCurrency(v, 'USD') : crcRound(v) } },
    });
}

function renderCurrencyCharts() {
    if (!currencyData) return;
    const cur = analyticsCurrency;
    const c = vizColors();
    const color = cur === 'CRC' ? c.spend : c.usd;
    const tip = (v) => cur === 'USD' ? formatCurrency(v, 'USD') : crcRound(v);
    document.querySelectorAll('#view-analytics [data-cur]').forEach(b => b.classList.toggle('active', b.dataset.cur === cur));

    // Category donut, in the categories' own colors.
    const cats = currencyData.category[cur];
    if (!cats.length) emptyChart('#chart-cur-category', cur);
    else {
        const cardBg = getComputedStyle(document.documentElement).getPropertyValue('--bg-primary').trim();
        renderChart('#chart-cur-category', {
            chart: { type: 'donut', height: 300, fontFamily: 'inherit' },
            series: cats.map(d => parseFloat(d.total_amount)),
            labels: cats.map(d => _tc(d.category_name)),
            colors: cats.map(d => d.category_color || '#6B7280'),
            stroke: { colors: [cardBg], width: 2 },
            dataLabels: { enabled: false },
            legend: { position: 'right', fontSize: '12px' },
            plotOptions: { pie: { donut: { size: '62%', labels: { show: true, total: { show: true, label: _t('Total'), formatter: (w) => tip(w.globals.seriesTotals.reduce((a, b) => a + b, 0)) } } } } },
            tooltip: { y: { formatter: tip } },
            responsive: [{ breakpoint: 640, options: { legend: { position: 'bottom' } } }],
        });
    }

    const mer = currencyData.merchants[cur];
    if (!mer.length) emptyChart('#chart-cur-merchants', cur);
    else renderChart('#chart-cur-merchants', {
        ...baseBar(c),
        chart: { type: 'bar', height: 300, toolbar: { show: false }, fontFamily: 'inherit' },
        series: [{ name: _t('Spent ({currency})', { currency: cur }), data: mer.map(d => parseFloat(d.total_amount)) }],
        colors: [color],
        plotOptions: { bar: { horizontal: true, barHeight: '60%', borderRadius: 4, borderRadiusApplication: 'end' } },
        xaxis: { categories: mer.map(d => d.commerce_name), labels: { formatter: (v) => fmtCur(v, cur) } },
        yaxis: { labels: { maxWidth: 180 } },
        tooltip: { y: { formatter: tip } },
    });

    const daily = currencyData.daily[cur];
    if (!daily.some(d => parseFloat(d.total) > 0)) emptyChart('#chart-cur-daily', cur);
    else renderChart('#chart-cur-daily', {
        chart: { type: 'area', height: 260, toolbar: { show: false }, zoom: { enabled: false }, fontFamily: 'inherit' },
        series: [{ name: cur, data: daily.map(d => parseFloat(d.total)) }],
        colors: [color],
        stroke: { curve: 'smooth', width: 2 },
        fill: { type: 'gradient', gradient: { opacityFrom: 0.25, opacityTo: 0 } },
        dataLabels: { enabled: false },
        xaxis: { type: 'datetime', categories: daily.map(d => d.date), labels: { datetimeUTC: false } },
        yaxis: { labels: { formatter: (v) => fmtCur(v, cur) } },
        grid: { borderColor: c.grid, strokeDashArray: 3 },
        tooltip: { x: { format: 'dd MMM' }, y: { formatter: tip } },
    });

    const key = cur === 'CRC' ? 'spent_crc' : 'spent_usd';
    const cards = currencyData.cards.filter(d => parseFloat(d[key]) > 0);
    if (!cards.length) emptyChart('#chart-cur-cards', cur);
    else renderChart('#chart-cur-cards', {
        ...baseBar(c),
        series: [{ name: _t('Spent ({currency})', { currency: cur }), data: cards.map(d => parseFloat(d[key])) }],
        colors: [color],
        xaxis: { categories: cards.map(d => d.card_name), axisBorder: { show: false }, axisTicks: { show: false } },
        yaxis: { labels: { formatter: (v) => fmtCur(v, cur) } },
        tooltip: { y: { formatter: tip } },
    });
}

function applyAnalyticsFilters() {
    currentAnalyticsPreset = null;
    loadAnalytics({
        start_date: document.getElementById('analytics-start-date').value,
        end_date: document.getElementById('analytics-end-date').value,
    });
}

function clearAnalyticsFilters() {
    setAnalyticsPreset('30d');   // back to the default range
}

async function setAnalyticsPreset(preset) {
    analyticsRangeInitialized = true;
    currentAnalyticsPreset = preset;
    const fmt = formatDateForInput;
    const today = new Date();
    let start;
    const end = fmt(today);

    if (preset === 'month') {
        start = fmt(new Date(today.getFullYear(), today.getMonth(), 1));
    } else if (preset === '30d') {
        const d = new Date(today);
        d.setDate(d.getDate() - 29);
        start = fmt(d);
    } else if (preset === '3m' || preset === '6m') {
        const d = new Date(today);
        d.setMonth(d.getMonth() - (preset === '3m' ? 3 : 6));
        start = fmt(d);
    } else if (preset === 'all') {
        if (!cachedOldestTransactionDate) {
            try {
                const summary = await API.Analytics.getDashboardSummary();
                cachedOldestTransactionDate = summary.oldest_transaction_date || end;
            } catch (error) {
                console.error('Failed to load oldest transaction date:', error);
                cachedOldestTransactionDate = end;
            }
        }
        start = cachedOldestTransactionDate;
    }

    document.getElementById('analytics-start-date').value = start;
    document.getElementById('analytics-end-date').value = end;
    await loadAnalytics({ start_date: start, end_date: end });
}

// ============================================================================
// Categories View
// ============================================================================

async function loadCategories() {
    try {
        const [categories, rules, summary] = await Promise.all([
            API.Categories.getAll(),
            API.CategorizationRules.getAll(),
            API.Analytics.getDashboardSummary().catch(() => null),
        ]);
        allCategories = withoutFallbackCategory(categories);
        renderCategories(allCategories, rules);
        renderCategoriesStatus(summary);
    } catch (error) {
        console.error('Failed to load categories:', error);
        showNotification(_t('Failed to load categories'), 'error');
    }
}

// Adds the suggested categories that are missing (Supermarket, Restaurants, ...).
async function addDefaultCategories(button) {
    if (button) button.disabled = true;
    try {
        const { added } = await API.Categories.addDefaults();
        showNotification(added.length
            ? _tp(added.length, '{n} category added', '{n} categories added')
            : _t('All the default categories are already here'), 'success');
        await loadCategories();
    } catch (error) {
        console.error('Failed to add default categories:', error);
        showNotification(_t('Failed to add the default categories'), 'error');
    } finally {
        if (button) button.disabled = false;
    }
}

function renderCategoriesStatus(summary) {
    const el = document.getElementById('categories-status');
    const n = summary ? summary.uncategorized_count : 0;
    el.hidden = !n;
    if (n) {
        el.innerHTML = `<span>${escapeHtml(_tp(n, '{n} purchase has no category.', '{n} purchases have no category.', { n }))}
            ${escapeHtml(_t('Add a rule for its merchant, then re-apply the rules.'))}</span>
            <a href="/transactions" onclick="event.preventDefault(); showUncategorized()">${escapeHtml(_t('See them'))} →</a>`;
    }
}

const RULE_MATCH_LABELS = {
    starts_with: 'Starts with',
    contains: 'Contains',
    ends_with: 'Ends with',
    exact: 'Exactly',
    regex: 'Matches regex',
};

let selectedCategoryId = null;
let categoryRulesCache = [];

function renderCategories(categories, rules) {
    const container = document.getElementById('categories-list');
    categoryRulesCache = rules;

    if (categories.length === 0) {
        container.innerHTML = `<div class="empty-state-text">
            <p>${_t('No categories yet')}</p>
            <button type="button" class="btn btn-primary" onclick="addDefaultCategories(this)">${_t('Add the default categories')}</button>
        </div>`;
        return;
    }

    const count = {};
    rules.forEach(r => { count[r.category_id] = (count[r.category_id] || 0) + 1; });
    // Alphabetical, with the "Uncategorized" fallback last.
    const sorted = [...categories].sort((a, b) =>
        (a.name === 'Uncategorized') - (b.name === 'Uncategorized') || _tc(a.name).localeCompare(_tc(b.name)));
    if (!sorted.some(c => c.id === selectedCategoryId)) selectedCategoryId = sorted[0].id;

    container.innerHTML = `
        <nav class="cat-list" aria-label="${_t('Categories')}">
            ${sorted.map(c => `
                <button type="button" class="cat-list-item${c.id === selectedCategoryId ? ' active' : ''}" onclick="selectCategory(${c.id})">
                    <span class="cat-emoji">${escapeHtml(c.icon || '📁')}</span>
                    <span class="cat-list-name">${escapeHtml(_tc(c.name))}</span>
                    <span class="cat-list-count">${count[c.id] || ''}</span>
                </button>`).join('')}
        </nav>
        <div class="cat-detail" id="cat-detail"></div>
    `;
    renderCategoryDetail();
}

function selectCategory(id) {
    selectedCategoryId = id;
    document.querySelectorAll('.cat-list-item').forEach(b =>
        b.classList.toggle('active', b.getAttribute('onclick') === `selectCategory(${id})`));
    renderCategoryDetail();
}

function renderCategoryDetail() {
    const cat = allCategories.find(c => c.id === selectedCategoryId);
    const el = document.getElementById('cat-detail');
    if (!cat || !el) return;
    const rules = categoryRulesCache.filter(r => r.category_id === cat.id);
    const isFallback = cat.name === 'Uncategorized';

    el.innerHTML = `
        <header class="cat-detail-head">
            <h3><span class="cat-emoji">${escapeHtml(cat.icon || '📁')}</span> ${escapeHtml(_tc(cat.name))}</h3>
            <div class="cat-detail-actions">
                <button type="button" class="link-btn" onclick="editCategory(${cat.id})">${_t('Edit')}</button>
                <button type="button" class="link-btn danger" onclick="deleteCategory(${cat.id})">${_t('Delete')}</button>
            </div>
        </header>
        ${isFallback ? `<p class="cat-hint">${_t('Purchases that match no rule land here.')}</p>` : `
        <form class="rule-form" onsubmit="addCategorizationRule(event, ${cat.id})">
            <select name="match_type" class="input" aria-label="${_t('Match type')}">
                <option value="contains">${_t('Contains')}</option>
                <option value="starts_with">${_t('Starts with')}</option>
                <option value="exact">${_t('Exactly')}</option>
            </select>
            <input name="value" type="text" class="input" placeholder="${_t('Merchant name, e.g. UBER')}" aria-label="${_t('Merchant text')}" autocomplete="off">
            <button type="submit" class="btn btn-primary">${_t('Add')}</button>
        </form>
        <p class="cat-hint">${_t('Press Enter to add. New purchases from this merchant will get this category.')}</p>
        <ul class="rule-list">
            ${rules.length ? rules.map(r => `
                <li>
                    <span class="rule-type">${escapeHtml(_t(RULE_MATCH_LABELS[r.match_type] || r.match_type))}</span>
                    <span class="rule-value">${escapeHtml(r.value)}</span>
                    <button type="button" class="rule-remove" onclick="deleteCategorizationRule(${r.id})" aria-label="${_t('Delete rule')}" title="${_t('Delete rule')}">${_t('Remove')}</button>
                </li>`).join('') : `<li class="rule-empty">${_t('No rules yet.')}</li>`}
        </ul>`}
    `;
}

async function addCategorizationRule(event, categoryId) {
    event.preventDefault();
    const form = event.target;
    const input = form.elements.namedItem('value');
    const value = input.value.trim();
    if (!value) {
        input.focus();
        return;
    }
    try {
        await API.CategorizationRules.create({ match_type: form.elements.namedItem('match_type').value, value, category_id: categoryId });
        showNotification(_t('Rule added - "Re-apply Rules" sorts existing purchases with it'), 'success');
        await loadCategories();
        // Keep typing: focus the input again.
        const again = document.querySelector('#cat-detail input[name=value]');
        if (again) again.focus();
    } catch (error) {
        console.error('Failed to add rule:', error);
        showNotification(_t('Failed to add rule'), 'error');
    }
}

async function deleteCategorizationRule(ruleId) {
    if (!confirm(_t('Delete this rule?'))) return;
    try {
        await API.CategorizationRules.delete(ruleId);
        showNotification(_t('Rule deleted'), 'success');
        await loadCategories();
    } catch (error) {
        console.error('Failed to delete rule:', error);
        showNotification(_t('Failed to delete rule'), 'error');
    }
}

// ============================================================================
// Settings View
// ============================================================================

async function loadSettings() {
    if (BROWSER_ONLY) return;          // everything loaded here is about Gmail
    try {
        const [emailSources, syncStatus, credStatus, gmail] = await Promise.all([
            API.EmailSources.getAll(),
            API.Sync.getStatus().catch(() => ({ last_sync: null })),
            API.Credentials.getStatus().catch(() => null),
            API.Sync.getGmailStatus().catch(() => ({ status: 'unknown' })),
        ]);

        renderEmailSources(emailSources);
        renderSyncStatus(syncStatus);
        renderCredentialsStatus(credStatus);
        renderGmailPill(gmail.status);
    } catch (error) {
        console.error('Failed to load settings:', error);
        showNotification(_t('Failed to load settings'), 'error');
    }
}

function renderEmailSources(sources) {
    const container = document.getElementById('email-sources-list');

    if (sources.length === 0) {
        container.innerHTML = `<p class="empty-state-text">${_t('No email sources configured')}</p>`;
        return;
    }

    container.innerHTML = sources.map(source => `
        <div class="email-source-item${source.is_active ? '' : ' is-off'}">
            <div>
                <div class="email-source-name">${escapeHtml(source.name)}</div>
                <div class="email-source-email">${escapeHtml(source.email_address)}</div>
            </div>
            <span class="status-pill ${source.is_active ? 'pill-ok' : 'pill-muted'}">${source.is_active ? _t('Active') : _t('Off')}</span>
        </div>
    `).join('');
}

function renderGmailPill(status) {
    const pill = document.getElementById('gmail-pill');
    if (!pill) return;
    const states = {
        ok: ['pill-ok', _t('Connected')],
        needs_login: ['pill-warn', _t('Needs login')],
        no_credentials: ['pill-warn', _t('Not set up')],
    };
    const [cls, label] = states[status] || ['pill-muted', _t('Unknown')];
    pill.className = `status-pill ${cls}`;
    pill.textContent = label;
}

function renderSyncStatus(status) {
    const lastSync = status.last_sync ? formatDate(status.last_sync, true) : _t('Never');
    document.getElementById('last-sync-time').textContent = _t('Last sync: {when}', { when: lastSync });
}

function reportSyncResult(result) {
    if (!result.success) {
        showNotification(_t((result.errors && result.errors[0]) || result.message), 'error');
        return;
    }
    showNotification(
        _t('{new} new, {skipped} already had it, from {sources} source(s)', { new: result.new_transactions, skipped: result.skipped_duplicates, sources: result.sources_synced }),
        'success'
    );
}

async function triggerSync() {
    const btn = document.getElementById('btn-sync-now');
    const originalLabel = btn.textContent;
    btn.disabled = true;
    setLabel(btn, _t('Syncing...'));
    try {
        showNotification(_t('Sync started - this can take a minute...'), 'info');
        const result = await API.Sync.triggerSync();
        reportSyncResult(result);
        await loadSettings();
        if (currentView !== 'settings') {
            await showView(currentView);
        }
    } catch (error) {
        console.error('Sync failed:', error);
        showNotification(_t('Sync failed: {error}', { error: _t(error.message) }), 'error');
    } finally {
        btn.disabled = false;
        setLabel(btn, originalLabel);
    }
}

async function triggerSyncRange() {
    const startDate = document.getElementById('sync-range-start').value;
    const endDate = document.getElementById('sync-range-end').value;
    if (!startDate || !endDate) {
        showNotification(_t('Pick a start and end date first'), 'error');
        return;
    }

    const btn = document.getElementById('btn-sync-range');
    const originalLabel = btn.textContent;
    btn.disabled = true;
    setLabel(btn, _t('Syncing...'));
    try {
        showNotification(_t('Sync started - this can take a minute...'), 'info');
        const result = await API.Sync.triggerSyncRange(startDate, endDate);
        reportSyncResult(result);
        await loadSettings();
        if (currentView !== 'settings') {
            await showView(currentView);
        }
    } catch (error) {
        console.error('Sync failed:', error);
        showNotification(_t('Sync failed: {error}', { error: _t(error.message) }), 'error');
    } finally {
        btn.disabled = false;
        setLabel(btn, originalLabel);
    }
}

// Settings > Start from zero. Asks for a typed word, not just OK: this erases everything.
async function resetEverything(button) {
    const word = _t('ERASE');
    const inBrowser = document.documentElement.classList.contains('browser-only');
    const message = [
        _t('This erases all transactions, cards, budgets, statements, income and card rates.'),
        inBrowser
            ? _t('Nothing is kept in this browser: download a backup first if it might be needed.')
            : _t('A copy of the current data is saved in the backups folder first.'),
        _t('Type {word} to confirm.', { word }),
    ].join('\n\n');
    const typed = prompt(message);
    if (typed === null) return;
    if (typed.trim().toUpperCase() !== word.toUpperCase()) {
        showNotification(_t('Nothing was erased: the word didn\'t match.'), 'info');
        return;
    }
    if (button) button.disabled = true;
    try {
        await API.Maintenance.resetEverything();
        showNotification(_t('Everything was erased. Starting from zero.'), 'success');
        // Reload so no view keeps old data in memory.
        setTimeout(() => { window.location.href = pathForView('dashboard'); }, 900);
    } catch (error) {
        showNotification(_t('Could not erase the data: {error}', { error: _t(error.message) }), 'error');
        if (button) button.disabled = false;
    }
}

async function triggerRecategorize(btn = document.getElementById('btn-recategorize')) {
    const originalLabel = btn.textContent;
    btn.disabled = true;
    setLabel(btn, _t('Working...'));
    try {
        const result = await API.Maintenance.recategorize();
        showNotification(_t('Checked {checked}, recategorized {updated}', { checked: result.checked, updated: result.updated }), 'success');
        if (currentView !== 'settings') {
            await showView(currentView);
        }
    } catch (error) {
        console.error('Recategorize failed:', error);
        showNotification(_t('Failed: {error}', { error: _t(error.message) }), 'error');
    } finally {
        btn.disabled = false;
        setLabel(btn, originalLabel);
    }
}

function renderCredentialsStatus(status) {
    const el = document.getElementById('credentials-status');
    if (!el) return;
    if (!status) {
        el.textContent = _t('Could not check the credentials file.');
    } else if (!status.has_credentials) {
        el.textContent = _t('✗ No Google file yet - upload it below to connect Gmail.');
        // Nothing works without it: show the upload instead of hiding it in a fold.
        const details = document.getElementById('credentials-details');
        if (details) details.open = true;
    } else if (!status.has_token) {
        el.textContent = _t('✓ Google file in place. Click "Sync Now" to log in to Gmail.');
    } else {
        el.textContent = _t('✓ Google file in place and Gmail connected.');
    }
}

// ============================================================================
// Bank statements (estado de cuenta PDFs)
// ============================================================================

async function handleStatementFiles(files, input) {
    let imported = 0;
    try {
        for (const file of Array.from(files || [])) {
            try {
                const result = await API.Statements.upload(file);
                const rows = result.statements || [];
                const accounts = result.debit_accounts || [];
                imported += rows.length + (result.transactions_added || 0);
                if (accounts.length) {
                    reportDebitImport(file.name, accounts, result.transactions_added || 0);
                    continue;
                }
                const flagged = rows.filter(r => r.status !== 'ok').length;
                showNotification(
                    flagged
                        ? _t('Read {n} statement(s) from {file} - {flagged} need review', { n: rows.length, file: file.name, flagged })
                        : _t('Read {n} statement(s) from {file}', { n: rows.length, file: file.name }),
                    flagged ? 'info' : 'success'
                );
                // Statements aren't listed where they're uploaded, so say what's wrong right here.
                rows.filter(r => r.status !== 'ok').forEach(r => {
                    (r.warnings || []).slice(0, 3).forEach(w => showNotification(`${r.card_name || r.account_last4}: ${_t(w)}`, 'error'));
                });
            } catch (error) {
                console.error('Statement upload failed:', error);
                showNotification(_t('{file}: {error}', { file: file.name, error: _t(error.message) }), 'error');
            }
        }
    } finally {
        if (input) input.value = '';
    }
    // New purchases and balances: refresh whatever is on screen. A statement can also add a
    // card, and every view's card menus come from allCards.
    if (imported) {
        allCards = await API.Cards.getAll().catch(() => allCards);
        await showView(currentView);
    }
}

// A debit account statement: say what came in, what was already there and what was left out.
function reportDebitImport(fileName, accounts, added) {
    const sum = (key) => accounts.reduce((total, a) => total + (a[key] || 0), 0);
    const already = sum('already_had');
    const skipped = sum('skipped_payments');
    showNotification(
        _t('{file}: {added} new transaction(s) from the debit account. {already} already in the app, {skipped} card payments or own transfers left out.',
            { file: fileName, added, already, skipped }),
        added ? 'success' : 'info'
    );
    accounts.filter(a => a.status !== 'ok').forEach(a => {
        showNotification(_t('Account ••{last4}: nothing imported, it does not add up - {warning}',
            { last4: a.account_last4, warning: _t((a.warnings || [])[0] || '') }), 'error');
    });
}

function handleStatementDrop(event) {
    event.preventDefault();
    event.currentTarget.classList.remove('dragover');
    handleStatementFiles(event.dataTransfer.files);
}

async function handleCredentialsFile(file) {
    if (!file) return;
    try {
        const content = await file.text();
        const result = await API.Credentials.upload(content);
        showNotification(
            result.token_removed
                ? _t('Credentials replaced - click "Sync Now" to log in again')
                : _t('Credentials saved - click "Sync Now" to log in to Gmail'),
            'success'
        );
        renderCredentialsStatus(await API.Credentials.getStatus());
    } catch (error) {
        console.error('Credentials upload failed:', error);
        showNotification(_t(error.message), 'error');
    } finally {
        const input = document.getElementById('credentials-file');
        if (input) input.value = '';
    }
}

function handleCredentialsDrop(event) {
    event.preventDefault();
    event.currentTarget.classList.remove('dragover');
    handleCredentialsFile(event.dataTransfer.files[0]);
}

async function triggerReconnectGmail() {
    const btn = document.getElementById('btn-reconnect-gmail');
    const originalLabel = btn.textContent;
    btn.disabled = true;
    setLabel(btn, _t('Working...'));
    try {
        await API.Maintenance.reconnectGmail();
        showNotification(_t('Done - click "Sync Now" to log in to Gmail again'), 'success');
    } catch (error) {
        console.error('Reconnect failed:', error);
        showNotification(_t('Failed: {error}', { error: _t(error.message) }), 'error');
    } finally {
        btn.disabled = false;
        setLabel(btn, originalLabel);
    }
}

// ============================================================================
// Modal Management
// ============================================================================

function closeModal() {
    // Every modal, so a new one can't be left open (the recurring payment one was).
    document.getElementById('modal-overlay').style.display = 'none';
    document.querySelectorAll('.modal').forEach(m => { m.style.display = 'none'; });
    currentCard = null;
    currentCategory = null;
    splitSourceTransaction = null;
}

// The account link only means something for a debit card.
function syncCardAccountField() {
    document.getElementById('card-account-group').hidden = document.getElementById('card-type').value !== 'debit';
}

function showAddCardModal() {
    currentCard = null;
    document.getElementById('card-modal-title').textContent = _t('Add Card');
    document.getElementById('card-form').reset();
    document.getElementById('card-id').value = '';
    document.getElementById('card-color').value = '#4F46E5';
    syncCardAccountField();

    // Populate category dropdown
    populateCardCategoryDropdown();

    document.getElementById('modal-overlay').style.display = 'block';
    document.getElementById('modal-card').style.display = 'block';
}

function populateCardCategoryDropdown() {
    const select = document.getElementById('card-default-category');
    select.innerHTML = `<option value="">${_t('None')}</option>`;

    allCategories.forEach(cat => {
        const option = document.createElement('option');
        option.value = cat.id;
        option.textContent = `${cat.icon} ${_tc(cat.name)}`;
        select.appendChild(option);
    });
}

async function editCard(id) {
    try {
        const card = await API.Cards.getById(id);
        currentCard = card;

        document.getElementById('card-modal-title').textContent = _t('Edit Card');
        document.getElementById('card-id').value = card.id;
        document.getElementById('card-name').value = card.name;
        document.getElementById('card-last-four').value = card.last_four || '';
        document.getElementById('card-account-last4').value = card.account_last4 || '';
        document.getElementById('card-type').value = card.card_type || 'credit';
        syncCardAccountField();
        document.getElementById('card-bank').value = card.bank || '';
        document.getElementById('card-type').value = card.card_type || 'credit';
        document.getElementById('card-color').value = card.color || '#4F46E5';
        document.getElementById('card-supports-crc').checked = card.supports_crc;
        document.getElementById('card-supports-usd').checked = card.supports_usd;
        document.getElementById('card-cutoff-day').value = card.cutoff_day || '';

        // Populate category dropdown and set value
        populateCardCategoryDropdown();
        document.getElementById('card-default-category').value = card.default_category_id || '';

        document.getElementById('modal-overlay').style.display = 'block';
        document.getElementById('modal-card').style.display = 'block';
    } catch (error) {
        console.error('Failed to load card:', error);
        showNotification(_t('Failed to load card'), 'error');
    }
}

async function saveCard(event) {
    event.preventDefault();

    const defaultCategoryValue = document.getElementById('card-default-category').value;

    const cutoffDayValue = document.getElementById('card-cutoff-day').value;

    const cardData = {
        name: document.getElementById('card-name').value,
        last_four: document.getElementById('card-last-four').value || null,
        account_last4: document.getElementById('card-type').value === 'debit'
            ? (document.getElementById('card-account-last4').value || null) : null,
        bank: document.getElementById('card-bank').value || null,
        card_type: document.getElementById('card-type').value,
        color: document.getElementById('card-color').value,
        default_category_id: defaultCategoryValue ? parseInt(defaultCategoryValue) : null,
        supports_crc: document.getElementById('card-supports-crc').checked,
        supports_usd: document.getElementById('card-supports-usd').checked,
        cutoff_day: cutoffDayValue ? parseInt(cutoffDayValue) : null,
    };

    try {
        const cardId = document.getElementById('card-id').value;

        if (cardId) {
            await API.Cards.update(parseInt(cardId), cardData);
            showNotification(_t('Card updated'), 'success');
        } else {
            await API.Cards.create(cardData);
            showNotification(_t('Card created'), 'success');
        }

        closeModal();
        await loadCards();
    } catch (error) {
        console.error('Failed to save card:', error);
        showNotification(_t('Failed to save card'), 'error');
    }
}

async function deleteCard(id) {
    if (!confirm(_t('Are you sure you want to delete this card?'))) return;

    try {
        await API.Cards.delete(id);
        showNotification(_t('Card deleted'), 'success');
        await loadCards();
    } catch (error) {
        console.error('Failed to delete card:', error);
        showNotification(_t('Failed to delete card'), 'error');
    }
}

// ============================================================================
// Billing Cycles
// ============================================================================

async function showBillingCycles(cardId) {
    try {
        const card = allCards.find(c => c.id === cardId) || await API.Cards.getById(cardId);
        const cycles = await API.Cards.getBillingCycles(cardId);

        document.getElementById('billing-cycles-title').textContent = `${card.name} - ${_t('Billing Cycles')}`;
        renderBillingCycles(cycles);

        document.getElementById('modal-overlay').style.display = 'block';
        document.getElementById('modal-billing-cycles').style.display = 'block';
    } catch (error) {
        console.error('Failed to load billing cycles:', error);
        showNotification(_t('Failed to load billing cycles'), 'error');
    }
}

function renderBillingCycles(cycles) {
    const container = document.getElementById('billing-cycles-list');

    if (cycles.length === 0) {
        container.innerHTML = `<p class="empty-state-text">${_t('No cycles yet')}</p>`;
        return;
    }

    container.innerHTML = cycles.map(c => `
        <div class="billing-cycle-item ${c.is_current ? 'current' : ''}">
            <div class="billing-cycle-dates">
                <strong>${formatDate(c.cycle_start)} - ${formatDate(c.cycle_end)}</strong>
                ${c.is_current ? `<span class="badge badge-primary">${_t('Current')}</span>` : ''}
            </div>
            <div class="billing-cycle-due">${_t('Due {date}', { date: formatDate(c.due_date) })}</div>
            <div class="billing-cycle-totals">
                ${parseFloat(c.total_crc) > 0 ? `<span>${formatCurrency(c.total_crc, 'CRC')}</span>` : ''}
                ${parseFloat(c.total_usd) > 0 ? `<span>${formatCurrency(c.total_usd, 'USD')}</span>` : ''}
                <span class="billing-cycle-count">${_tp(c.transaction_count, '{n} txn', '{n} txns')}</span>
            </div>
        </div>
    `).join('');
}

// ============================================================================
// Installment Plans ("tasa cero")
// ============================================================================

let splitSourceTransaction = null;

function showInstallmentPlanModal(prefill = null) {
    splitSourceTransaction = prefill;

    document.getElementById('installment-plan-form').reset();
    document.getElementById('plan-charge-day').value = 18;
    document.getElementById('plan-num-installments').value = 12;
    document.getElementById('plan-starting-installment').value = 1;

    const cardSelect = document.getElementById('plan-card');
    cardSelect.innerHTML = allCards.map(c => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('');

    const categorySelect = document.getElementById('plan-category');
    categorySelect.innerHTML = `<option value="">${_t('Uncategorized')}</option>` +
        allCategories.map(c => `<option value="${c.id}">${escapeHtml(_tc(c.name))}</option>`).join('');

    const modalTitle = document.querySelector('#modal-installment-plan .modal-header h3');
    const submitBtn = document.querySelector('#installment-plan-form button[type="submit"]');

    if (prefill) {
        modalTitle.textContent = _t('Split Into Installments');
        submitBtn.textContent = _t('Split Transaction');
        document.getElementById('plan-description').value = prefill.commerce_name || '';
        document.getElementById('plan-total-amount').value = prefill.amount;
        document.getElementById('plan-currency').value = prefill.currency;
        document.getElementById('plan-first-month').value = prefill.date.slice(0, 7);
        if (prefill.card_id) cardSelect.value = prefill.card_id;
        if (prefill.category_id) categorySelect.value = prefill.category_id;
    } else {
        modalTitle.textContent = _t('Tasa Cero (Installment Plan)');
        submitBtn.textContent = _t('Create Plan');
        const now = new Date();
        document.getElementById('plan-first-month').value =
            `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    }

    loadInstallmentPlans();

    document.getElementById('modal-overlay').style.display = 'block';
    document.getElementById('modal-installment-plan').style.display = 'block';
}

async function splitTransactionIntoInstallments(transactionId) {
    try {
        const transaction = await API.Transactions.getById(transactionId);
        showInstallmentPlanModal(transaction);
    } catch (error) {
        console.error('Failed to load transaction:', error);
        showNotification(_t('Failed to load transaction'), 'error');
    }
}

async function loadInstallmentPlans() {
    try {
        const plans = await API.InstallmentPlans.getAll();
        renderInstallmentPlansList(plans);
    } catch (error) {
        console.error('Failed to load installment plans:', error);
    }
}

function renderInstallmentPlansList(plans) {
    const container = document.getElementById('installment-plans-list');

    if (plans.length === 0) {
        container.innerHTML = `<p class="empty-state-text">${_t('No installment plans yet')}</p>`;
        return;
    }

    container.innerHTML = plans.map(p => {
        const card = allCards.find(c => c.id === p.card_id);
        return `
            <div class="plan-item">
                <div class="plan-info">
                    <strong>${escapeHtml(p.description)}</strong>
                    <span class="plan-meta">
                        ${_t('{amount} over {n} months ({paid}/{n} paid) - {card}', { amount: formatCurrency(p.total_amount, p.currency), n: p.num_installments, paid: p.installments_paid, card: escapeHtml(card?.name || _t('Unknown card')) })}
                    </span>
                </div>
                <button type="button" class="icon-btn" onclick="deleteInstallmentPlan(${p.id})" title="${_t('Delete plan and its charges')}" aria-label="${_t('Delete plan and its charges')}">${ICONS.trash}</button>
            </div>
        `;
    }).join('');
}

async function saveInstallmentPlan(event) {
    event.preventDefault();

    const planData = {
        description: document.getElementById('plan-description').value,
        total_amount: parseFloat(document.getElementById('plan-total-amount').value),
        currency: document.getElementById('plan-currency').value,
        num_installments: parseInt(document.getElementById('plan-num-installments').value),
        starting_installment_number: parseInt(document.getElementById('plan-starting-installment').value),
        charge_day: parseInt(document.getElementById('plan-charge-day').value),
        first_charge_month: document.getElementById('plan-first-month').value,
        card_id: parseInt(document.getElementById('plan-card').value),
        category_id: document.getElementById('plan-category').value
            ? parseInt(document.getElementById('plan-category').value) : null,
    };

    try {
        await API.InstallmentPlans.create(planData);

        if (splitSourceTransaction) {
            // Replace the single full-amount purchase with the installments.
            await API.Transactions.delete(splitSourceTransaction.id);
            splitSourceTransaction = null;
            showNotification(_t('Transaction split into installments'), 'success');
        } else {
            showNotification(_t('Installment plan created'), 'success');
        }

        document.getElementById('installment-plan-form').reset();
        await loadInstallmentPlans();
        if (currentView === 'installments') await loadInstallmentsView();
        if (currentView === 'transactions') {
            await loadTransactions(currentFilters, currentPage);
        }
    } catch (error) {
        console.error('Failed to create installment plan:', error);
        showNotification(_t('Failed to create installment plan'), 'error');
    }
}

async function deleteInstallmentPlan(id) {
    if (!confirm(_t('Delete this plan and all of its generated charges (past and future)?'))) return;

    try {
        await API.InstallmentPlans.delete(id);
        showNotification(_t('Installment plan deleted'), 'success');
        await loadInstallmentPlans();
        if (currentView === 'installments') await loadInstallmentsView();
        if (currentView === 'transactions') {
            await loadTransactions(currentFilters, currentPage);
        }
    } catch (error) {
        console.error('Failed to delete installment plan:', error);
        showNotification(_t('Failed to delete installment plan'), 'error');
    }
}

function showAddCategoryModal() {
    currentCategory = null;
    document.getElementById('category-modal-title').textContent = _t('Add Category');
    document.getElementById('category-form').reset();
    document.getElementById('category-id').value = '';
    document.getElementById('category-color').value = '#6B7280';
    document.getElementById('category-icon').value = '📁';
    document.getElementById('modal-overlay').style.display = 'block';
    document.getElementById('modal-category').style.display = 'block';
}

async function editCategory(id) {
    try {
        const category = await API.Categories.getById(id);
        currentCategory = category;

        document.getElementById('category-modal-title').textContent = _t('Edit Category');
        document.getElementById('category-id').value = category.id;
        document.getElementById('category-name').value = category.name;
        document.getElementById('category-type').value = category.category_type || 'expense';
        document.getElementById('category-icon').value = category.icon || '📁';
        document.getElementById('category-color').value = category.color || '#6B7280';


        document.getElementById('modal-overlay').style.display = 'block';
        document.getElementById('modal-category').style.display = 'block';
    } catch (error) {
        console.error('Failed to load category:', error);
        showNotification(_t('Failed to load category'), 'error');
    }
}

async function saveCategory(event) {
    event.preventDefault();

    const categoryData = {
        name: document.getElementById('category-name').value,
        category_type: document.getElementById('category-type').value,
        icon: document.getElementById('category-icon').value || '📁',
        color: document.getElementById('category-color').value,
    };

    try {
        const categoryId = document.getElementById('category-id').value;

        if (categoryId) {
            await API.Categories.update(parseInt(categoryId), categoryData);
            showNotification(_t('Category updated'), 'success');
        } else {
            await API.Categories.create(categoryData);
            showNotification(_t('Category created'), 'success');
        }

        closeModal();
        await loadCategories();
        await loadInitialData(); // Reload for dropdowns
    } catch (error) {
        console.error('Failed to save category:', error);
        showNotification(_t('Failed to save category'), 'error');
    }
}

async function deleteCategory(id) {
    if (!confirm(_t('Are you sure you want to delete this category?'))) return;

    try {
        await API.Categories.delete(id);
        showNotification(_t('Category deleted'), 'success');
        await loadCategories();
        await loadInitialData();
    } catch (error) {
        console.error('Failed to delete category:', error);
        showNotification(_t('Failed to delete category'), 'error');
    }
}

function showAddEmailSourceModal() {
    document.getElementById('email-source-form').reset();
    document.getElementById('modal-overlay').style.display = 'block';
    document.getElementById('modal-email-source').style.display = 'block';
}

async function saveEmailSource(event) {
    event.preventDefault();

    const sourceData = {
        name: document.getElementById('source-name').value,
        sender_email: document.getElementById('source-email').value,
    };

    try {
        await API.EmailSources.create(sourceData);
        showNotification(_t('Email source added'), 'success');
        closeModal();
        await loadSettings();
    } catch (error) {
        console.error('Failed to save email source:', error);
        showNotification(_t('Failed to save email source'), 'error');
    }
}

// Make functions globally accessible
window.showView = showView;
window.triggerSync = triggerSync;
window.triggerSyncRange = triggerSyncRange;
window.triggerRecategorize = triggerRecategorize;
window.triggerReconnectGmail = triggerReconnectGmail;
window.handleCredentialsFile = handleCredentialsFile;
window.handleStatementFiles = handleStatementFiles;
window.submitPayment = submitPayment;
window.downloadSnapshot = downloadSnapshot;
window.copySnapshot = copySnapshot;
window.toggleAdviceFocus = toggleAdviceFocus;
window.saveAdviceOptions = saveAdviceOptions;
window.removeStatement = removeStatement;
window.removePayment = removePayment;
window.handleStatementDrop = handleStatementDrop;
window.applyStatementToPayoff = applyStatementToPayoff;
window.handleCredentialsDrop = handleCredentialsDrop;
window.closeModal = closeModal;
window.showAddCardModal = showAddCardModal;
window.showAddTransactionModal = showAddTransactionModal;
window.onTransactionCardChange = onTransactionCardChange;
window.saveTransaction = saveTransaction;
window.editCard = editCard;
window.saveCard = saveCard;
window.deleteCard = deleteCard;
window.showAddCategoryModal = showAddCategoryModal;
window.editCategory = editCategory;
window.saveCategory = saveCategory;
window.deleteCategory = deleteCategory;
window.showAddEmailSourceModal = showAddEmailSourceModal;
window.saveEmailSource = saveEmailSource;
window.updateTransactionCategory = updateTransactionCategory;
window.deleteTransaction = deleteTransaction;
window.applyFilters = applyFilters;
window.clearFilters = clearFilters;

// ============================================================================
// Debt view: "move purchases to installments?" - a fee-based 0% plan (traslado)
// against paying the next statement in full or carrying it at the card's rate.
// ============================================================================

const simState = { cardId: null, purchases: [], selected: new Set(), position: null, apr: { CRC: 0, USD: 0 } };

function setupInstallmentSim(costOfDebt) {
    const section = document.getElementById('debt-sim-section');
    const cards = debtState.positions.filter(p => p.card_id);
    section.hidden = !cards.length;
    if (!cards.length) return;
    const select = document.getElementById('sim-card');
    // default: the card with the most new purchases (the next big payment)
    const next = (p) => debtNum(p.purchases_since_crc) + debtNum(p.purchases_since_usd) * debtState.rate;
    const best = [...cards].sort((a, b) => next(b) - next(a))[0];
    if (!cards.some(p => p.card_id === simState.cardId)) simState.cardId = best.card_id;
    select.innerHTML = cards.map(p => `<option value="${p.card_id}">${escapeHtml(p.card_name)}</option>`).join('');
    select.value = String(simState.cardId);
    simState.aprByCard = Object.fromEntries(((costOfDebt && costOfDebt.cards) || [])
        .map(c => [c.card_id, { CRC: debtNum(c.apr_crc), USD: debtNum(c.apr_usd) }]));
    simState.termsByCard = Object.fromEntries(((costOfDebt && costOfDebt.cards) || [])
        .map(c => [c.card_id, { fee: c.installment_fee_pct, months: c.installment_months }]));
    loadInstallmentSim();
}

async function loadInstallmentSim() {
    const cardId = Number(document.getElementById('sim-card').value);
    if (cardId !== simState.cardId) simState.selected = new Set();
    simState.cardId = cardId;
    simState.position = debtState.positions.find(p => p.card_id === cardId);
    simState.apr = (simState.aprByCard || {})[cardId] || { CRC: 0, USD: 0 };
    // the card's own installment fee and term from card_terms.toml, when set
    const terms = (simState.termsByCard || {})[cardId] || {};
    if (terms.fee != null) document.getElementById('sim-fee').value = parseFloat(terms.fee);
    if (terms.months) document.getElementById('sim-months').value = terms.months;
    const after = simState.position && simState.position.cut_date;
    try {
        // from the cut day itself: purchases made after the cut-off that day go on the next statement
        const start = after || '';
        const data = await apiRequest(`/api/transactions?card_ids=${cardId}&transaction_type=purchase&limit=500${start ? `&start_date=${start}` : ''}`);
        simState.purchases = (data.transactions || [])
            .filter(t => !t.installment_plan_id && !t.excluded)
            .sort((a, b) => debtNum(b.amount) * (b.currency === 'USD' ? debtState.rate : 1) - debtNum(a.amount) * (a.currency === 'USD' ? debtState.rate : 1))
            .slice(0, 8);
    } catch (error) {
        console.error('Failed to load purchases:', error);
        simState.purchases = [];
    }
    renderSimPurchases();
    renderInstallmentSim();
}

function toggleSimPurchase(id, on) {
    if (on) simState.selected.add(id); else simState.selected.delete(id);
    renderInstallmentSim();
}

function renderSimPurchases() {
    const el = document.getElementById('sim-purchases');
    if (!simState.purchases.length) {
        el.innerHTML = `<p class="dempty-line">${_t('No purchases on this card since the last statement.')}</p>`;
        return;
    }
    el.innerHTML = `<div class="dsim-list">
        <div class="dsim-caption">${_t('Largest purchases since the last statement')}</div>
        ${simState.purchases.map(t => `
            <label class="dsim-item">
                <input type="checkbox" ${simState.selected.has(t.id) ? 'checked' : ''} onchange="toggleSimPurchase(${t.id}, this.checked)">
                <span class="dsim-name">${escapeHtml(t.commerce_name || '')}<span class="dmuted"> · ${formatDate(t.date)}</span></span>
                <span class="dsim-amt">${debtMoney(t.amount, t.currency)}</span>
            </label>`).join('')}
    </div>`;
}

// Monthly rate r at which paying `cuota` for n months repays `principal` (bisection).
function simEquivalentAnnualRate(principal, cuota, n) {
    if (cuota * n <= principal) return 0;
    let lo = 0, hi = 1;
    const pv = (r) => cuota * (1 - Math.pow(1 + r, -n)) / r;
    for (let i = 0; i < 80; i++) {
        const mid = (lo + hi) / 2;
        if (pv(mid) > principal) lo = mid; else hi = mid;
    }
    return (lo + hi) / 2 * 12 * 100;
}

function renderInstallmentSim() {
    const el = document.getElementById('sim-result');
    const p = simState.position;
    if (!p) { el.innerHTML = ''; return; }
    const rate = debtState.rate;
    const fee = Math.max(0, parseFloat(document.getElementById('sim-fee').value) || 0) / 100;
    const n = Math.max(1, parseInt(document.getElementById('sim-months').value) || 1);
    const crcOf = (amount, cur) => debtNum(amount) * (cur === 'USD' ? rate : 1);
    const nextPayment = debtNum(p.purchases_since_crc) + debtNum(p.purchases_since_usd) * rate;
    const chosen = simState.purchases.filter(t => simState.selected.has(t.id));
    const moved = chosen.reduce((a, t) => a + crcOf(t.amount, t.currency), 0);
    const money = (v) => debtMoney(v, 'CRC');

    if (!chosen.length) {
        el.innerHTML = `<p class="dmuted dsim-hint">${_t('Pick one or more purchases above to compare. The next statement payment so far: {amount} (in colones, dollars at ₡{rate}).', {
            amount: money(nextPayment), rate: rate.toLocaleString(I18N.locale()) })}</p>`;
        return;
    }

    const feeTotal = moved * fee;
    const cuota = moved * (1 + fee) / n;
    const nextWith = nextPayment - moved + cuota;
    const equivalent = simEquivalentAnnualRate(moved, cuota, n);
    const apr = chosen.some(t => t.currency === 'USD') && !chosen.some(t => t.currency === 'CRC') ? simState.apr.USD : simState.apr.CRC;
    // Carrying the same amount on the card, paying the same cuota each month.
    const carry = apr > 0 ? simulatePayoff({ balance: moved, annualRate: apr, payment: cuota, spend: 0 }) : null;
    // Months of card interest the fee is worth, and when carrying becomes the dearer option.
    const monthly = apr / 100 / 12;
    let breakEven = null;
    if (monthly > 0) {
        for (let k = 1; k <= 60; k++) {
            const r = simulatePayoff({ balance: moved, annualRate: apr, payment: moved / k + moved * monthly, spend: 0 });
            if (r.totalInterest >= feeTotal) { breakEven = k; break; }
        }
    }

    el.innerHTML = `
        <div class="table-scroll"><table class="dtable dsim-table">
            <thead><tr><th></th><th>${_t('Next statement payment')}</th><th>${_t('Then per month')}</th><th>${_t('Total cost')}</th></tr></thead>
            <tbody>
                <tr><td>${_t('Pay everything in full')}</td><td>${money(nextPayment)}</td><td><span class="dmuted">—</span></td><td>${money(0)}</td></tr>
                <tr class="strong"><td>${_tp(n, 'Move {amount} to {n} installment', 'Move {amount} to {n} installments', { amount: money(moved) })}</td>
                    <td>${money(nextWith)}<br><span class="dmuted">${_t('{amount} less', { amount: formatCurrency(nextPayment - nextWith, 'CRC') })}</span></td>
                    <td>${money(cuota)}<br><span class="dmuted">${_tp(n - 1, '{n} more month', '{n} more months')}</span></td>
                    <td>${money(feeTotal)}<br><span class="dmuted">${_t('fee')}</span></td></tr>
                ${carry ? `<tr><td>${_t('Leave it on the card at {rate}, paying the same per month', { rate: `${apr.toFixed(2)}%` })}</td>
                    <td>${money(nextPayment - moved + Math.min(cuota, moved))}</td>
                    <td>${money(cuota)}<br><span class="dmuted">${carry.months ? _tp(carry.months, '{n} month', '{n} months') : _t('never paid off')}</span></td>
                    <td>${money(carry.totalInterest)}<br><span class="dmuted">${_t('interest')}</span></td></tr>` : ''}
            </tbody>
        </table></div>
        <ul class="dsim-notes">
            <li>${_t('The fee works out to about {rate}% a year{compare}.', {
                rate: equivalent.toFixed(1),
                compare: apr > 0 ? _t(' (the card charges {apr}%)', { apr: apr.toFixed(2) }) : '' })}</li>
            ${breakEven ? `<li>${_t('If you could pay it off in less than {n} months anyway, leaving it on the card costs less than the {fee} fee - the installments only pay off for longer.', { n: breakEven, fee: formatCurrency(feeTotal, 'CRC') })}</li>` : ''}
            <li>${_t('Assumes the fee is spread over the installments and the rest of the statement is paid in full. Not paying in full can also cost interest on the other purchases - check how your bank charges it.')}</li>
        </ul>`;
}

// ============================================================================
// Transactions: period picker - all time, a preset, a month (‹ › to step), or a
// custom range. Relative presets ("this month") are remembered as such, so they
// stay current on the next visit. It fills the start/end date inputs that the
// filters read.
// ============================================================================

const TX_PERIOD_KEY = 'txPeriod';
let txPeriod = (() => {
    try { return JSON.parse(localStorage.getItem(TX_PERIOD_KEY)) || { mode: 'all' }; } catch (e) { return { mode: 'all' }; }
})();
let txPeriodYear = new Date().getFullYear();

const isoDay = (d) => formatDateForInput(d);

// The billing cycle in progress, from the cut day most credit cards share (18 if unknown).
function currentCardCycle() {
    const days = (allCards || []).filter(c => c.card_type !== 'debit' && c.cutoff_day).map(c => c.cutoff_day);
    const counts = days.reduce((a, d) => ({ ...a, [d]: (a[d] || 0) + 1 }), {});
    const cut = Number(Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0]) || 18;
    const now = new Date();
    const y = now.getFullYear(), m = now.getMonth() + (now.getDate() > cut ? 1 : 0);
    const end = new Date(y, m, Math.min(cut, new Date(y, m + 1, 0).getDate()));
    const prevEnd = new Date(y, m - 1, Math.min(cut, new Date(y, m, 0).getDate()));
    return { start: isoDay(new Date(prevEnd.getFullYear(), prevEnd.getMonth(), prevEnd.getDate() + 1)), end: isoDay(end) };
}

function txPeriodRange(p) {
    const now = new Date();
    const y = now.getFullYear(), m = now.getMonth();
    const month = (yy, mm) => ({ start: isoDay(new Date(yy, mm, 1)), end: isoDay(new Date(yy, mm + 1, 0)) });
    if (p.mode === 'month') return month(p.year, p.month);
    if (p.mode === 'range') return { start: p.start || '', end: p.end || '' };
    if (p.mode === 'preset') {
        if (p.preset === 'this-month') return month(y, m);
        if (p.preset === 'card-cycle') return currentCardCycle();
        if (p.preset === 'last-month') return month(y, m - 1);
        if (p.preset === '30d') return { start: isoDay(new Date(y, m, now.getDate() - 29)), end: isoDay(now) };
        if (p.preset === 'this-year') return { start: `${y}-01-01`, end: `${y}-12-31` };
    }
    return { start: '', end: '' };
}

// The month a period stands for, if it is exactly one month (for ‹ › and the grid).
function txPeriodMonth(p) {
    const now = new Date();
    if (p.mode === 'month') return { year: p.year, month: p.month };
    if (p.mode === 'preset' && p.preset === 'this-month') return { year: now.getFullYear(), month: now.getMonth() };
    if (p.mode === 'preset' && p.preset === 'last-month') {
        const d = new Date(now.getFullYear(), now.getMonth() - 1, 1);
        return { year: d.getFullYear(), month: d.getMonth() };
    }
    return null;
}

function txPeriodLabel(p) {
    const presets = { 'card-cycle': (() => { const c = currentCardCycle(); return _t('Card cycle ({start} – {end})', {
        start: parseDate(c.start).toLocaleDateString(I18N.locale(), { day: 'numeric', month: 'short' }),
        end: parseDate(c.end).toLocaleDateString(I18N.locale(), { day: 'numeric', month: 'short' }) }); })(),
        'this-month': _t('This month'), 'last-month': _t('Last month'), '30d': _t('Last 30 days'), 'this-year': _t('This year') };
    if (p.mode === 'preset') return presets[p.preset] || _t('All time');
    if (p.mode === 'month') {
        const label = new Date(p.year, p.month, 1).toLocaleString(I18N.locale(), { month: 'long', year: 'numeric' });
        return label.charAt(0).toUpperCase() + label.slice(1);
    }
    if (p.mode === 'range') {
        const short = (s) => parseDate(s).toLocaleDateString(I18N.locale(), { day: 'numeric', month: 'short', year: 'numeric' });
        if (p.start && p.end) return `${short(p.start)} – ${short(p.end)}`;
        if (p.start) return _t('From {date}', { date: short(p.start) });
        if (p.end) return _t('Until {date}', { date: short(p.end) });
    }
    return _t('All time');
}

function renderTxPeriod() {
    const { start, end } = txPeriodRange(txPeriod);
    document.getElementById('filter-start-date').value = start;
    document.getElementById('filter-end-date').value = end;
    document.getElementById('tx-period-label').textContent = txPeriodLabel(txPeriod);
    document.getElementById('tx-period-btn').classList.toggle('is-set', txPeriod.mode !== 'all');
    const single = txPeriodMonth(txPeriod);
    document.getElementById('tx-period-prev').hidden = !single;
    document.getElementById('tx-period-next').hidden = !single;
    document.querySelectorAll('#tx-period-pop [data-preset]').forEach(b => b.classList.toggle('active',
        (txPeriod.mode === 'all' && b.dataset.preset === 'all') || (txPeriod.mode === 'preset' && txPeriod.preset === b.dataset.preset)));
    renderTxPeriodGrid();
}

function renderTxPeriodGrid() {
    document.getElementById('tx-period-year').textContent = txPeriodYear;
    const now = new Date();
    const single = txPeriodMonth(txPeriod);
    document.getElementById('tx-period-grid').innerHTML = Array.from({ length: 12 }, (_, i) => {
        const name = new Date(txPeriodYear, i, 1).toLocaleString(I18N.locale(), { month: 'short' }).replace('.', '');
        const active = single && single.year === txPeriodYear && single.month === i;
        const current = now.getFullYear() === txPeriodYear && now.getMonth() === i;
        return `<button type="button" class="${active ? 'active' : ''} ${current ? 'is-current' : ''}"
            onclick="setTxPeriod({ mode: 'month', year: ${txPeriodYear}, month: ${i} })">${escapeHtml(name)}</button>`;
    }).join('');
}

function setTxPeriod(p, { apply = true } = {}) {
    txPeriod = p;
    try { localStorage.setItem(TX_PERIOD_KEY, JSON.stringify(p)); } catch (e) { /* private mode */ }
    const single = txPeriodMonth(p);
    if (single) txPeriodYear = single.year;
    renderTxPeriod();
    toggleTxPeriod(false);
    if (apply) applyFilters();
}

function stepTxPeriod(dir) {
    const single = txPeriodMonth(txPeriod);
    if (!single) return;
    const d = new Date(single.year, single.month + dir, 1);
    setTxPeriod({ mode: 'month', year: d.getFullYear(), month: d.getMonth() });
}

function stepTxPeriodYear(dir) {
    txPeriodYear += dir;
    renderTxPeriodGrid();
}

function applyTxRange() {
    let start = document.getElementById('filter-start-date').value;
    let end = document.getElementById('filter-end-date').value;
    if (start && end && start > end) [start, end] = [end, start];
    setTxPeriod(start || end ? { mode: 'range', start, end } : { mode: 'all' });
}

function toggleTxPeriod(force) {
    const pop = document.getElementById('tx-period-pop');
    const open = force !== undefined ? force : pop.hidden;
    if (open) {
        const single = txPeriodMonth(txPeriod);
        txPeriodYear = single ? single.year : new Date().getFullYear();
        renderTxPeriodGrid();
    }
    pop.hidden = !open;
    document.getElementById('tx-period-btn').setAttribute('aria-expanded', String(open));
}

// Close on a click outside or Escape.
document.addEventListener('click', (e) => {
    const pop = document.getElementById('tx-period-pop');
    if (pop && !pop.hidden && !e.target.closest('#tx-period')) toggleTxPeriod(false);
});
document.addEventListener('keydown', (e) => {
    const pop = document.getElementById('tx-period-pop');
    if (e.key === 'Escape' && pop && !pop.hidden) {
        toggleTxPeriod(false);
        document.getElementById('tx-period-btn').focus();
    }
});

// The saved period applies from the first load of the list (and follows language changes).
document.addEventListener('DOMContentLoaded', () => {
    renderTxPeriod();
    const { start, end } = txPeriodRange(txPeriod);
    if (start || end) currentFilters = { ...currentFilters, start_date: start, end_date: end };
});
window.addEventListener('i18n:change', () => renderTxPeriod());


// ============================================================================
// Tasa Cero (a tab of Cards): every installment plan, what is left and when it ends
// ============================================================================

function installmentFigures(p) {
    // total_amount is what was left when the plan was entered (the full price for a new one).
    const counted = p.num_installments - p.starting_installment_number + 1;
    const cuota = counted > 0 ? parseFloat(p.total_amount) / counted : 0;
    const paid = Math.min(p.installments_paid || 0, p.num_installments);
    const left = Math.max(p.num_installments - paid, 0);
    const today = new Date();
    // The last cuota: `left` more charges after this month's charge day.
    const next = new Date(today.getFullYear(), today.getMonth() + (today.getDate() >= p.charge_day ? 1 : 0), p.charge_day);
    const last = new Date(next.getFullYear(), next.getMonth() + left - 1, p.charge_day);
    return { cuota, paid, left, remaining: cuota * left, next, last };
}

async function loadInstallmentsView() {
    try {
        const [plans, cards] = await Promise.all([API.InstallmentPlans.getAll(), API.Cards.getAll()]);
        allCards = cards;
        renderInstallmentsView(plans, cards);
    } catch (error) {
        console.error('Failed to load installment plans:', error);
        showNotification(_t('Failed to load installment plans'), 'error');
    }
}

function renderInstallmentsView(plans, cards) {
    const byId = Object.fromEntries(cards.map(c => [c.id, c]));
    const summary = document.getElementById('installments-summary');
    const list = document.getElementById('installments-list');
    if (!plans.length) {
        summary.innerHTML = '';
        list.innerHTML = `<div class="tc-empty">
            <strong>${_t('No Tasa Cero purchases yet')}</strong>
            <span class="dmuted">${_t('Add one with "+ Tasa Cero", or split an existing purchase from Transactions.')}</span></div>`;
        return;
    }
    const rows = plans.map(p => ({ p, f: installmentFigures(p) }))
        .sort((a, b) => (a.f.left === 0) - (b.f.left === 0) || a.f.last - b.f.last);
    const active = rows.filter(r => r.f.left > 0);
    const per = (key) => ['CRC', 'USD'].map(cur => [cur, active.filter(r => r.p.currency === cur)
        .reduce((a, r) => a + r.f[key], 0)]).filter(([, v]) => v > 0.005);
    const fmt = (pairs) => pairs.length ? pairs.map(([c, v]) => `<span class="money-value">${formatCurrency(v, c)}</span>`).join(' + ') : '—';
    const lastEnd = active.reduce((a, r) => (r.f.last > a ? r.f.last : a), null);
    const month = (d) => d.toLocaleDateString(I18N.locale(), { month: 'short', year: 'numeric' });

    summary.innerHTML = `
        <div class="tc-stat"><div class="tc-stat-label">${_t('Active plans')}</div><div class="tc-stat-value">${active.length}</div></div>
        <div class="tc-stat"><div class="tc-stat-label">${_t('Cuotas per month')}</div><div class="tc-stat-value">${fmt(per('cuota'))}</div></div>
        <div class="tc-stat"><div class="tc-stat-label">${_t('Still to pay')}</div><div class="tc-stat-value">${fmt(per('remaining'))}</div></div>
        <div class="tc-stat"><div class="tc-stat-label">${_t('All done by')}</div><div class="tc-stat-value">${lastEnd ? month(lastEnd) : '—'}</div></div>`;

    list.innerHTML = rows.map(({ p, f }) => {
        const card = byId[p.card_id] || {};
        const pct = Math.round(f.paid / p.num_installments * 100);
        const done = f.left === 0;
        return `<div class="tc-row${done ? ' is-done' : ''}">
            <div class="tc-main">
                <span class="due-swatch" style="background:${escapeHtml(card.color || '#4F46E5')}"></span>
                <div>
                    <div class="tc-name">${escapeHtml(p.description)}</div>
                    <div class="tc-meta">${escapeHtml(card.name || _t('Unknown card'))} · ${_t('charged on the {day}', { day: dayOrdinal(p.charge_day) })}</div>
                </div>
            </div>
            <div class="tc-progress">
                <div class="tc-progress-label">${_t('{paid} of {n} cuotas', { paid: f.paid, n: p.num_installments })}
                    <span class="dmuted">${done ? _t('Finished') : _t('ends {month}', { month: month(f.last) })}</span></div>
                <span class="budget-bar"><span class="budget-fill" style="width:${pct}%"></span></span>
            </div>
            <div class="tc-figure"><div class="due-label">${_t('Cuota')}</div><div class="tc-amount money-value">${formatCurrency(f.cuota, p.currency)}</div></div>
            <div class="tc-figure"><div class="due-label">${_t('Left')}</div><div class="tc-amount money-value">${done ? '—' : formatCurrency(f.remaining, p.currency)}</div></div>
            <button type="button" class="icon-btn" onclick="deleteInstallmentPlan(${p.id})" title="${_t('Delete plan and its charges')}" aria-label="${_t('Delete plan and its charges')}">${ICONS.trash}</button>
        </div>`;
    }).join('');
}

// ============================================================================
// Recurring payments (Transactions tab): tracked monthly payments + ones detected
// in the transactions (same merchant, about the same amount, 3+ months)
// ============================================================================

async function loadRecurringList() {
    const container = document.getElementById('transactions-table');
    container.className = 'transactions-table tx-layout-recurring';
    document.getElementById('transaction-pagination').innerHTML = '';
    try {
        const [subs, insights, overview] = await Promise.all([
            API.Subscriptions.getAll(),
            API.Analytics.getInsights().catch(() => ({ recurring: [] })),
            API.Budgets.getOverview().catch(() => null),
        ]);
        const rate = overview ? parseFloat(overview.settings.usd_to_crc_rate) : 0;
        const active = subs.filter(s => s.is_active);
        const monthlyCrc = active.reduce((a, s) => a + parseFloat(s.amount) * (s.currency === 'USD' ? rate : 1), 0);
        renderTransactionTotals(active.length ? { CRC: { total: monthlyCrc, count: active.length } } : {});
        document.getElementById('transaction-totals').innerHTML = active.length
            ? `<span class="transaction-totals-item"><strong class="money-value">${formatCurrency(monthlyCrc, 'CRC')}</strong> ${_tp(active.length, 'a month in {n} recurring payment', 'a month in {n} recurring payments', { n: active.length })} · <span class="money-value">${formatCurrency(monthlyCrc * 12, 'CRC')}</span> ${_t('a year')}</span>`
            : '';

        const tracked = new Set(subs.map(s => s.name.trim().toUpperCase()));
        const detected = (insights.recurring || []).filter(r => !tracked.has(r.name.trim().toUpperCase()));
        const today = new Date().getDate();
        const nextIn = (day) => {
            const d = day - today;
            return d === 0 ? _t('today') : d > 0 ? _tp(d, 'in {n} day', 'in {n} days', { n: d }) : _t('next month');
        };

        const trackedHtml = subs.length ? subs.sort((a, b) => a.billing_day - b.billing_day).map(s => `
            <div class="rec-row${s.is_active ? '' : ' is-off'}">
                <div class="rec-day"><span>${s.billing_day}</span></div>
                <div class="rec-main">
                    <div class="rec-name">${escapeHtml(s.name)}</div>
                    <div class="rec-meta">${s.category ? `${escapeHtml(s.category.icon || '')} ${escapeHtml(_tc(s.category.name))} · ` : ''}${s.is_active ? nextIn(s.billing_day) : _t('Paused')}</div>
                </div>
                <div class="rec-amount money-value">${formatCurrency(s.amount, s.currency)}</div>
                <div class="transaction-actions">
                    <button class="btn btn-secondary btn-sm" onclick="toggleSubscription(${s.id}, ${!s.is_active})">${s.is_active ? _t('Pause') : _t('Resume')}</button>
                    <button class="icon-btn" onclick="editSubscription(${s.id})" title="${_t('Edit')}" aria-label="${_t('Edit')}">${ICONS.edit}</button>
                    <button class="icon-btn" onclick="deleteSubscription(${s.id})" title="${_t('Delete')}" aria-label="${_t('Delete')}">${ICONS.trash}</button>
                </div>
            </div>`).join('')
            : `<p class="empty-state-text">${_t('Nothing tracked yet - add one, or track one of the payments found below.')}</p>`;

        const detectedHtml = detected.length ? detected.map((r, i) => `
            <div class="rec-row rec-detected">
                <div class="rec-day"><span>${new Date(r.last_date + 'T00:00').getDate()}</span></div>
                <div class="rec-main">
                    <div class="rec-name">${escapeHtml(r.name)}</div>
                    <div class="rec-meta">${_tp(r.months, 'seen in {n} month', 'seen in {n} months', { n: r.months })} · ${_t('last {date}', { date: formatDate(r.last_date) })}</div>
                </div>
                <div class="rec-amount money-value">${formatCurrency(r.monthly, 'CRC')}</div>
                <div class="transaction-actions">
                    <button class="btn btn-secondary btn-sm" onclick="trackDetectedRecurring(${i})">${_t('Track')}</button>
                </div>
            </div>`).join('')
            : `<p class="empty-state-text">${_t('No other repeating charges found in the last months.')}</p>`;
        window._detectedRecurring = detected;

        container.innerHTML = `
            <section class="rec-section">
                <h4 class="rec-title">${_t('Your monthly payments')}</h4>
                ${trackedHtml}
            </section>
            <section class="rec-section">
                <h4 class="rec-title">${_t('Found in your transactions')}</h4>
                <p class="field-hint">${_t('Same place, about the same amount, in several months. Track the ones that really are monthly.')}</p>
                ${detectedHtml}
            </section>`;
    } catch (error) {
        console.error('Failed to load recurring payments:', error);
        container.innerHTML = `<p class="empty-state-text">${_t('Failed to load recurring payments')}</p>`;
    }
}

function fillSubscriptionCategories(selected) {
    const select = document.getElementById('subscription-category');
    select.innerHTML = `<option value="">${_t('None')}</option>` + allCategories
        .filter(c => c.category_type !== 'income')
        .map(c => `<option value="${c.id}">${escapeHtml(_tc(c.name))}</option>`).join('');
    select.value = selected ? String(selected) : '';
}

function showSubscriptionModal(prefill = {}) {
    document.getElementById('subscription-form').reset();
    document.getElementById('subscription-id').value = prefill.id || '';
    document.getElementById('subscription-modal-title').textContent = prefill.id ? _t('Edit Recurring Payment') : _t('Recurring Payment');
    document.getElementById('subscription-name').value = prefill.name || '';
    document.getElementById('subscription-amount').value = prefill.amount ? parseFloat(prefill.amount) : '';
    document.getElementById('subscription-currency').value = prefill.currency || 'CRC';
    document.getElementById('subscription-day').value = prefill.billing_day || new Date().getDate();
    fillSubscriptionCategories(prefill.category_id);
    document.getElementById('modal-overlay').style.display = 'block';
    document.getElementById('modal-subscription').style.display = 'block';
}

async function editSubscription(id) {
    const s = (await API.Subscriptions.getAll()).find(x => x.id === id);
    if (s) showSubscriptionModal(s);
}

function trackDetectedRecurring(index) {
    const r = (window._detectedRecurring || [])[index];
    if (!r) return;
    showSubscriptionModal({
        name: r.name, amount: Math.round(parseFloat(r.monthly) * 100) / 100, currency: 'CRC',
        billing_day: new Date(r.last_date + 'T00:00').getDate(),
    });
}

async function saveSubscription(event) {
    event.preventDefault();
    const id = document.getElementById('subscription-id').value;
    const data = {
        name: document.getElementById('subscription-name').value.trim(),
        amount: parseFloat(document.getElementById('subscription-amount').value),
        currency: document.getElementById('subscription-currency').value,
        billing_day: parseInt(document.getElementById('subscription-day').value, 10),
        category_id: document.getElementById('subscription-category').value
            ? parseInt(document.getElementById('subscription-category').value, 10) : null,
    };
    try {
        if (id) await API.Subscriptions.update(id, data);
        else await API.Subscriptions.create(data);
        closeModal();
        showNotification(_t('Recurring payment saved'), 'success');
        if (currentView === 'transactions') await loadRecurringList();
    } catch (error) {
        console.error('Failed to save recurring payment:', error);
        showNotification(_t('Failed: {error}', { error: _t(error.message) }), 'error');
    }
}

async function toggleSubscription(id, active) {
    try {
        await API.Subscriptions.update(id, { is_active: active });
        await loadRecurringList();
    } catch (error) {
        showNotification(_t('Failed: {error}', { error: _t(error.message) }), 'error');
    }
}

async function deleteSubscription(id) {
    if (!confirm(_t('Delete this recurring payment?'))) return;
    try {
        await API.Subscriptions.delete(id);
        await loadRecurringList();
    } catch (error) {
        showNotification(_t('Failed: {error}', { error: _t(error.message) }), 'error');
    }
}
