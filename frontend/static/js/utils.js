// ============================================================================
// Utility Functions
// ============================================================================

/**
 * English ordinal suffix for a day-of-month number (1 -> "st", 18 -> "th")
 * @param {number} day
 * @returns {string}
 */
function ordinalSuffix(day) {
    if (day % 10 === 1 && day % 100 !== 11) return 'st';
    if (day % 10 === 2 && day % 100 !== 12) return 'nd';
    if (day % 10 === 3 && day % 100 !== 13) return 'rd';
    return 'th';
}

/**
 * Set a button's label without replacing its text node (textContent = ... would,
 * and the translator keeps a reference to the original node to re-translate it).
 * @param {HTMLElement} el
 * @param {string} text
 */
function setLabel(el, text) {
    const node = Array.from(el.childNodes).find(n => n.nodeType === Node.TEXT_NODE && n.nodeValue.trim());
    if (node) node.nodeValue = text;
    else el.textContent = text;
}

/**
 * Day-of-month ordinal for display: "5th" in English, just "5" in Spanish ("el día 5").
 * @param {number} day
 * @returns {string}
 */
function dayOrdinal(day) {
    return I18N.lang() === 'es' ? String(day) : `${day}${ordinalSuffix(day)}`;
}

/**
 * Format a number as currency
 * @param {number} amount - The amount to format
 * @param {string} currency - Currency code (CRC or USD)
 * @returns {string} Formatted currency string
 */
function formatCurrency(amount, currency) {
    const absAmount = Math.abs(amount);
    const formatted = absAmount.toLocaleString(I18N.locale(), { minimumFractionDigits: 2, maximumFractionDigits: 2 });

    if (currency === 'CRC') {
        return `₡${formatted}`;
    } else if (currency === 'USD') {
        return `$${formatted}`;
    }
    return formatted;
}

/**
 * Format a date string to a readable format
 * @param {string} dateString - ISO date string
 * @param {boolean} includeTime - Whether to include time
 * @returns {string} Formatted date string
 */
function formatDate(dateString, includeTime = false) {
    if (!dateString) return '';

    const date = parseDate(dateString);
    const options = {
        year: 'numeric',
        month: 'short',
        day: 'numeric'
    };

    if (includeTime) {
        options.hour = '2-digit';
        options.minute = '2-digit';
    }

    return date.toLocaleDateString(I18N.locale(), options);
}

/**
 * Parse a date string. Date-only strings ("YYYY-MM-DD") are parsed as local
 * dates - `new Date("2026-10-01")` treats them as UTC midnight, which shows
 * up as the previous day in timezones behind UTC (e.g. Costa Rica, UTC-6).
 * @param {string} dateString - ISO date or datetime string
 * @returns {Date} Parsed date
 */
function parseDate(dateString) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateString);
    if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    return new Date(dateString);
}

/**
 * Format a date for input fields (YYYY-MM-DD)
 * @param {Date} date - Date object
 * @returns {string} Formatted date string
 */
function formatDateForInput(date) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

/**
 * Get relative time string (e.g., "2 days ago")
 * @param {string} dateString - ISO date string
 * @returns {string} Relative time string
 */
function getRelativeTime(dateString) {
    const date = parseDate(dateString);
    const now = new Date();
    const diffMs = now - date;
    const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

    if (diffDays === 0) return _t('Today');
    if (diffDays === 1) return _t('Yesterday');
    if (diffDays < 7) return _tp(diffDays, '{n} day ago', '{n} days ago');
    if (diffDays < 30) return _tp(Math.floor(diffDays / 7), '{n} week ago', '{n} weeks ago');
    if (diffDays < 365) return _tp(Math.floor(diffDays / 30), '{n} month ago', '{n} months ago');
    return _tp(Math.floor(diffDays / 365), '{n} year ago', '{n} years ago');
}

/**
 * Truncate text to a maximum length
 * @param {string} text - Text to truncate
 * @param {number} maxLength - Maximum length
 * @returns {string} Truncated text
 */
function truncateText(text, maxLength) {
    if (text.length <= maxLength) return text;
    return text.substring(0, maxLength - 3) + '...';
}

/**
 * Get category icon or default
 * @param {object} category - Category object
 * @returns {string} Icon emoji (HTML-escaped)
 */
function getCategoryIcon(category) {
    return escapeHtml(category?.icon || '📁');
}

/**
 * Get category color or default
 * @param {object} category - Category object
 * @returns {string} Color hex code
 */
function getCategoryColor(category) {
    return safeColor(category?.color, '#6B7280');
}

/**
 * Mask card number (show last 4 digits)
 * @param {string} lastFour - Last 4 digits
 * @returns {string} Masked card number
 */
function maskCardNumber(lastFour) {
    if (!lastFour) return '•••• •••• •••• ••••';
    return `•••• •••• •••• ${escapeHtml(lastFour)}`;
}

/**
 * Calculate percentage
 * @param {number} value - Current value
 * @param {number} total - Total value
 * @returns {number} Percentage
 */
function calculatePercentage(value, total) {
    if (total === 0) return 0;
    return (value / total) * 100;
}

/**
 * Debounce function to limit execution rate
 * @param {Function} func - Function to debounce
 * @param {number} wait - Wait time in milliseconds
 * @returns {Function} Debounced function
 */
function debounce(func, wait) {
    let timeout;
    return function executedFunction(...args) {
        const later = () => {
            clearTimeout(timeout);
            func(...args);
        };
        clearTimeout(timeout);
        timeout = setTimeout(later, wait);
    };
}

/**
 * Show a toast notification - a small, auto-dismissing message in the
 * corner, instead of a blocking browser alert() dialog.
 * @param {string} message - Message to display
 * @param {string} type - Type of notification (success, error, info)
 */
function showNotification(message, type = 'info') {
    const container = document.getElementById('toast-container');
    if (!container) return; // Defensive - shouldn't happen, but never crash on feedback.

    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;
    toast.textContent = message;
    container.appendChild(toast);

    // Let the initial styles apply before animating in.
    requestAnimationFrame(() => toast.classList.add('toast-visible'));

    setTimeout(() => {
        toast.classList.remove('toast-visible');
        toast.addEventListener('transitionend', () => toast.remove(), { once: true });
    }, 3000);
}

/**
 * A toast with buttons that stays until one is chosen (or `ms` pass).
 * actions: [{ label, primary?, onClick }] - the toast closes after any of them.
 */
function showActionToast(message, actions, ms = 10000) {
    const container = document.getElementById('toast-container');
    if (!container) return;
    container.querySelectorAll('.toast-actionable').forEach(t => t.remove());   // one question at a time
    const toast = document.createElement('div');
    toast.className = 'toast toast-info toast-actionable';
    toast.setAttribute('role', 'status');
    const text = document.createElement('div');
    text.className = 'toast-message';
    text.textContent = message;
    const row = document.createElement('div');
    row.className = 'toast-actions';
    let timer;
    const close = () => {
        clearTimeout(timer);
        toast.classList.remove('toast-visible');
        setTimeout(() => toast.remove(), 250);
    };
    actions.forEach(a => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `btn btn-sm ${a.primary ? 'btn-primary' : 'btn-secondary'}`;
        b.textContent = a.label;
        b.addEventListener('click', () => { close(); a.onClick && a.onClick(); });
        row.appendChild(b);
    });
    toast.append(text, row);
    container.appendChild(toast);
    requestAnimationFrame(() => toast.classList.add('toast-visible'));
    timer = setTimeout(close, ms);
}

/**
 * Get color contrast (light or dark) for text on colored background
 * @param {string} hexColor - Hex color code
 * @returns {string} 'light' or 'dark'
 */
function getColorContrast(hexColor) {
    // Convert hex to RGB
    const r = parseInt(hexColor.slice(1, 3), 16);
    const g = parseInt(hexColor.slice(3, 5), 16);
    const b = parseInt(hexColor.slice(5, 7), 16);

    // Calculate luminance
    const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;

    return luminance > 0.5 ? 'dark' : 'light';
}

/**
 * Group transactions by date
 * @param {Array} transactions - Array of transactions
 * @returns {Object} Transactions grouped by date
 */
function groupTransactionsByDate(transactions) {
    const grouped = {};

    transactions.forEach(transaction => {
        const dateKey = formatDate(transaction.transaction_date);
        if (!grouped[dateKey]) {
            grouped[dateKey] = [];
        }
        grouped[dateKey].push(transaction);
    });

    return grouped;
}

/**
 * Sort transactions by date (newest first)
 * @param {Array} transactions - Array of transactions
 * @returns {Array} Sorted transactions
 */
function sortTransactionsByDate(transactions) {
    return transactions.sort((a, b) => {
        return parseDate(b.transaction_date) - parseDate(a.transaction_date);
    });
}

/**
 * Filter transactions by search term
 * @param {Array} transactions - Array of transactions
 * @param {string} searchTerm - Search term
 * @returns {Array} Filtered transactions
 */
function filterTransactions(transactions, searchTerm) {
    if (!searchTerm) return transactions;

    const term = searchTerm.toLowerCase();
    return transactions.filter(t => {
        return t.merchant?.toLowerCase().includes(term) ||
               t.description?.toLowerCase().includes(term) ||
               t.category?.name?.toLowerCase().includes(term);
    });
}

/**
 * Get transaction type badge class
 * @param {string} type - Transaction type
 * @returns {string} CSS class name
 */
function getTransactionTypeBadge(type) {
    switch (type) {
        case 'purchase':
            return 'badge-danger';
        case 'payment':
            return 'badge-success';
        case 'refund':
            return 'badge-primary';
        default:
            return 'badge-secondary';
    }
}

/**
 * Get card gradient based on color
 * @param {string} color - Base color hex
 * @returns {string} CSS gradient string
 */
function getCardGradient(color) {
    color = safeColor(color, '#4F46E5');
    // Create a subtle gradient from the base color
    return `linear-gradient(135deg, ${color} 0%, ${adjustColorBrightness(color, -20)} 100%)`;
}

/**
 * Adjust color brightness
 * @param {string} hexColor - Hex color code
 * @param {number} percent - Percent to adjust (-100 to 100)
 * @returns {string} Adjusted hex color
 */
function adjustColorBrightness(hexColor, percent) {
    if (hexColor.length === 4) hexColor = '#' + [...hexColor.slice(1)].map(c => c + c).join('');
    const num = parseInt(hexColor.slice(1), 16);
    const amt = Math.round(2.55 * percent);
    const R = (num >> 16) + amt;
    const G = (num >> 8 & 0x00FF) + amt;
    const B = (num & 0x0000FF) + amt;

    return '#' + (
        0x1000000 +
        (R < 255 ? (R < 1 ? 0 : R) : 255) * 0x10000 +
        (G < 255 ? (G < 1 ? 0 : G) : 255) * 0x100 +
        (B < 255 ? (B < 1 ? 0 : B) : 255)
    ).toString(16).slice(1);
}

/**
 * Get default card colors
 * @returns {Array} Array of color hex codes
 */
function getDefaultCardColors() {
    return [
        '#4F46E5', // Indigo
        '#7C3AED', // Purple
        '#DB2777', // Pink
        '#DC2626', // Red
        '#EA580C', // Orange
        '#D97706', // Amber
        '#059669', // Emerald
        '#0891B2', // Cyan
        '#2563EB', // Blue
        '#4338CA', // Violet
    ];
}

/**
 * Validate form field
 * @param {HTMLInputElement} field - Input field
 * @returns {boolean} Is valid
 */
function validateField(field) {
    if (field.hasAttribute('required') && !field.value.trim()) {
        return false;
    }

    if (field.type === 'email' && field.value) {
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        return emailRegex.test(field.value);
    }

    if (field.pattern && field.value) {
        const regex = new RegExp(field.pattern);
        return regex.test(field.value);
    }

    return true;
}

/**
 * Escape HTML to prevent XSS
 * @param {string} text - Text to escape
 * @returns {string} Escaped text
 */
function escapeHtml(text) {
    // Also escape quotes: textContent->innerHTML leaves them alone, which lets a value
    // break out of an attribute like value="${escapeHtml(x)}".
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/**
 * Only let a plain hex color into a style attribute / CSS value.
 * @param {string} color - Color from the API
 * @param {string} fallback - Used when it isn't a #rgb / #rrggbb value
 * @returns {string} Safe color
 */
function safeColor(color, fallback = '#6B7280') {
    return /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(color || '') ? color : fallback;
}


// ============================================================================
// Money inputs: thousands separators while typing ("4,070,000")
// ============================================================================
// Inputs marked data-money are text fields that show separators, but their
// `.value` still reads as a plain number string ("4070000.5") and assigning a
// number formats it - so code that does parseFloat(el.value) keeps working.

const NATIVE_INPUT_VALUE = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');

function formatMoneyText(raw) {
    let clean = String(raw ?? '').replace(/[^\d.]/g, '');
    const dot = clean.indexOf('.');
    if (dot !== -1) clean = clean.slice(0, dot + 1) + clean.slice(dot + 1).replace(/\./g, '').slice(0, 2);
    const [int, dec] = clean.split('.');
    const intFmt = (int || (dec !== undefined ? '0' : '')).replace(/^0+(?=\d)/, '').replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return dec !== undefined ? `${intFmt}.${dec}` : intFmt;
}

function upgradeMoneyInput(el) {
    if (el._moneyInput) return;
    el._moneyInput = true;
    Object.defineProperty(el, 'value', {
        configurable: true,
        get() { return NATIVE_INPUT_VALUE.get.call(this).replace(/,/g, ''); },
        set(v) {
            const n = typeof v === 'number' ? String(Math.round(v * 100) / 100) : v;
            NATIVE_INPUT_VALUE.set.call(this, formatMoneyText(n));
        },
    });
    el.value = NATIVE_INPUT_VALUE.get.call(el);   // format the initial value
    // Text fields drop type=number's min check - a required amount must be > 0.
    const validate = () => {
        if (!el.required) return;
        const v = parseFloat(el.value);
        el.setCustomValidity(el.value === '' || v > 0 ? '' : _t('Enter an amount greater than 0'));
    };
    el.addEventListener('input', validate);
    validate();
    // Reformat as the user types, keeping the caret after the same digit.
    el.addEventListener('input', () => {
        const shown = NATIVE_INPUT_VALUE.get.call(el);
        const caret = el.selectionStart ?? shown.length;
        const digitsBefore = shown.slice(0, caret).replace(/[^\d.]/g, '').length;
        const next = formatMoneyText(shown);
        if (next === shown) return;
        NATIVE_INPUT_VALUE.set.call(el, next);
        let pos = 0, seen = 0;
        while (pos < next.length && seen < digitsBefore) {
            if (/[\d.]/.test(next[pos])) seen++;
            pos++;
        }
        el.setSelectionRange(pos, pos);
    }, true);   // capture: runs before the field's own oninput recalculations
}

function upgradeMoneyInputs(root = document) {
    root.querySelectorAll('input[data-money]').forEach(upgradeMoneyInput);
}

// Inputs rendered later (budget lines, modals) get upgraded as they appear.
document.addEventListener('DOMContentLoaded', () => {
    upgradeMoneyInputs();
    new MutationObserver((mutations) => {
        for (const m of mutations) {
            m.addedNodes.forEach(n => {
                if (n.nodeType !== 1) return;
                if (n.matches?.('input[data-money]')) upgradeMoneyInput(n);
                else upgradeMoneyInputs(n);
            });
        }
    }).observe(document.body, { childList: true, subtree: true });
});
