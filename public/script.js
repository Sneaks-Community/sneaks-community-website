// Homepage-specific logic: live server status, Discord counts, copy buttons, scroll spy.
// Shared logic (theme, mobile menu) lives in common.js, which loads before this file.

// The server caches /api/status for 60s and sends max-age=60, so a background poll must
// revalidate or the browser cache would double the staleness window.
const REFRESH_MS = 60_000;
// Servers the API has not resolved yet settle within seconds, so chase them rather than
// leaving a row blank until the next full refresh. A failed poll is retried on a slower
// beat. The budget is capped and refilled each refresh cycle, so a persistent problem can
// never turn into an unbounded request loop.
const PENDING_RETRY_MS = 1500;
const ERROR_RETRY_MS = 5000;
const MAX_RETRIES = 8;
// A hung request must not stall the retry chain; browsers give up far too late on their own.
const FETCH_TIMEOUT_MS = 8000;
let retryTimer;
let retries = 0;
// A retry skipped while the tab is hidden runs as soon as the visitor comes back.
let retryDeferred = false;
let fetchInProgress = false;

function scheduleRetry(delay) {
    clearTimeout(retryTimer);
    if (retries >= MAX_RETRIES) { return; }
    if (document.hidden) { retryDeferred = true; return; }
    retries++;
    retryTimer = setTimeout(fetchServerStatus, delay);
}

// The dot stops claiming live when polls stop landing.
const STALE_AFTER_MS = 3 * REFRESH_MS;
let lastSuccess = 0;
let lastFailed = false;
let onlineCount = 0;
// Servers the API has heard back from; until one has, the line keeps saying Checking.
let resolvedCount = 0;
let ageTimer;
// One status-error event per page view, however many retries fail. A failure before the async
// tracker has loaded isn't counted, so a later retry reports the outage.
let statusErrorSent = false;

// The age is aria-hidden so a screen reader hears the count change, not a new minute every cycle.
function updateStatusLine() {
    const line = document.getElementById('server-status');
    if (!line) { return; }

    const age = Date.now() - lastSuccess;
    const stale = lastSuccess === 0 || age > STALE_AFTER_MS;
    let text = 'Checking';
    if (lastSuccess > 0 && resolvedCount > 0) {
        text = `${String(onlineCount)} ${onlineCount === 1 ? 'server' : 'servers'} online`;
    } else if (lastFailed) {
        text = 'Live status unavailable';
    }
    const label = line.querySelector('.status-text');
    if (label.textContent !== text) { label.textContent = text; }
    let ageText = '';
    if (lastSuccess > 0 && resolvedCount > 0) {
        ageText = age < 60_000 ? ` · updated ${String(Math.floor(age / 1000))}s ago` : ` · updated ${String(Math.floor(age / 60_000))}m ago`;
    }
    // In minutes, most ticks leave the text as it was.
    const ageLabel = line.querySelector('.status-age');
    if (ageLabel.textContent !== ageText) { ageLabel.textContent = ageText; }
    line.querySelector('.status-dot').classList.toggle('status-dot--stale', stale || onlineCount === 0);
}

// The page arrives with the counts it was rendered with; without new ones, they stay.
const compactCount = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const SQUAD_LINE = 'Find a squad, hang out, and jump into the action.';
function updateDiscordCounts(counts) {
    if (!counts) { return; }
    const online = Number(counts.online);
    const members = Number(counts.members);

    const heading = document.getElementById('discord-heading');
    if (heading) {
        heading.textContent = online === 1 ? '1 person is in Discord right now.' : `${online.toLocaleString('en-US')} people are in Discord right now.`;
    }
    const line = document.getElementById('discord-line');
    if (line) {
        line.textContent = `${members.toLocaleString('en-US')} ${members === 1 ? 'member' : 'members'}. ${SQUAD_LINE}`;
    }
    document.querySelectorAll('[data-discord-members]').forEach((chip) => {
        chip.querySelector('.chip-count').textContent = compactCount.format(members);
        chip.hidden = false;
    });
}

// The data each row was last painted from, so an unchanged poll leaves the row alone.
const paintedRows = new WeakMap();

// Fills one server-rendered row. 'pending' means the API has not heard back from that server yet.
function updateRow(row, server) {
    const painted = JSON.stringify([server.status, server.players, server.bots, server.maxplayers, server.name, server.map]);
    if (paintedRows.get(row) === painted) { return; }
    paintedRows.set(row, painted);
    const state = ['online', 'offline', 'pending'].includes(server.status) ? server.status : 'offline';
    const players = Number(server.players) || 0;
    const bots = Number(server.bots) || 0;
    const name = `${server.name ?? row.dataset.name}`;
    row.dataset.state = state;
    row.querySelector('.row-name').textContent = name;
    const connect = row.querySelector('.row-connect');
    connect.setAttribute('aria-label', `Connect to ${name}`);
    // Sent with the connect event, so Umami sees what the visitor saw when they clicked.
    connect.dataset.umamiEventState = state;
    connect.dataset.umamiEventPlayers = String(players);
    row.querySelector('.copy-ip').setAttribute('aria-label', `Copy address of ${name}`);
    row.querySelector('.row-map').textContent = server.map && server.map !== 'N/A' ? `${server.map}` : '';

    let label = 'Checking';
    if (state === 'offline') {
        label = 'Offline';
    } else if (state === 'online') {
        label = `${String(players)}${bots ? ` (${String(bots)})` : ''} / ${String(Number(server.maxplayers) || '?')}`;
    }
    row.querySelector('.row-players').textContent = label;
    row.classList.toggle('is-populated', state === 'online' && players > 0);
    // A down server would only launch the game into a failed connect.
    connect.hidden = state === 'offline';
}

// Up to three distinct current maps per featured mode, from its online rows.
function fillHeroMaps() {
    document.querySelectorAll('[data-mode-maps]').forEach((slot) => {
        const maps = new Set();
        document.querySelectorAll(`.server-row[data-mode="${CSS.escape(slot.dataset.modeMaps)}"][data-state="online"] .row-map`).forEach((map) => {
            if (map.textContent && maps.size < 3) { maps.add(map.textContent); }
        });
        const shown = slot.children;
        if (maps.size === shown.length && [...maps].every((map, i) => shown.item(i).textContent === map)) { return; }
        slot.replaceChildren(...[...maps].map((map) => Object.assign(document.createElement('span'), { textContent: map })));
    });
}

// The status API itself is unreachable, so each server could be up or down.
function markUnknown() {
    document.querySelectorAll('.server-row').forEach((row) => {
        paintedRows.delete(row);
        row.dataset.state = 'unknown';
        row.querySelector('.row-players').textContent = 'Unknown';
        const connect = row.querySelector('.row-connect');
        connect.hidden = false;
        connect.dataset.umamiEventState = 'unknown';
        delete connect.dataset.umamiEventPlayers;
    });
    if (document.getElementById('status-notice')) { return; }
    const notice = document.createElement('p');
    notice.id = 'status-notice';
    notice.className = 'howto';
    notice.textContent = 'Live status is unavailable right now. Retrying automatically; you can still connect below.';
    document.querySelector('#servers .group')?.before(notice);
}

async function fetchServerStatus() {
    // Overlapping polls could paint out of order, and one hung request would otherwise let
    // the interval stack up more.
    if (fetchInProgress) { return; }
    fetchInProgress = true;

    try {
        const res = await fetch('/api/status', {
            cache: 'no-cache',
            signal: AbortSignal.timeout?.(FETCH_TIMEOUT_MS),
        });
        const data = await res.json().catch(() => null);

        if (!res.ok || !data || !data.success || !data.data) {
            throw new Error(`API responded ${res.status}`);
        }

        lastSuccess = Date.now();
        lastFailed = false;
        onlineCount = data.data.filter((server) => server.status === 'online').length;
        resolvedCount = data.data.filter((server) => server.status !== 'pending').length;
        updateDiscordCounts(data.discord);

        if (data.pending > 0) {
            scheduleRetry(PENDING_RETRY_MS);
        } else {
            clearTimeout(retryTimer);
            retries = 0;
        }

        for (const server of data.data) {
            const row = document.querySelector(`.server-row[data-id="${CSS.escape(`${server.id}`)}"]`);
            if (row) { updateRow(row, server); }
        }
        fillHeroMaps();
        // Counts the age up every second until the next refresh; skipped while the tab is hidden.
        ageTimer ??= setInterval(() => { if (!document.hidden) { updateStatusLine(); } }, 1000);
        document.getElementById('status-notice')?.remove();
        document.getElementById('servers').classList.add('rows-ready');
    } catch (e) {
        console.error('Failed to fetch servers', e);
        lastFailed = true;
        if (!statusErrorSent && window.umami) {
            statusErrorSent = true;
            window.umami.track('status-error', { reason: e instanceof Error ? e.message : String(e) });
        }
        // Don't leave the page wrong for a whole refresh cycle over a blip.
        scheduleRetry(ERROR_RETRY_MS);
        // Rows already filled keep their last known state.
        if (lastSuccess === 0) { markUnknown(); }
    } finally {
        fetchInProgress = false;
        updateStatusLine();
    }
}

// navigator.clipboard is only available in a secure context, and self-hosted
// instances commonly run over plain http, so keep the legacy fallback.
async function copyText(text) {
    if (navigator.clipboard) {
        try {
            await navigator.clipboard.writeText(text);
            return true;
        } catch { /* fall through to execCommand */ }
    }

    const field = document.createElement('textarea');
    field.value = text;
    field.readOnly = true;
    field.className = 'sr-only';
    document.body.appendChild(field);
    field.select();
    let copied;
    try {
        copied = document.execCommand('copy');
    } catch {
        copied = false;
    }
    field.remove();
    return copied;
}

// Delegated from the section so it covers every row. The clipboard gets the bare host:port.
function initCopyIp() {
    const status = document.getElementById('copy-status');
    const resetTimers = new WeakMap();

    document.getElementById('servers').addEventListener('click', async (event) => {
        const button = event.target.closest('.copy-ip');
        if (!button) { return; }

        const ip = button.dataset.ip;
        const copied = await copyText(ip);
        window.umami?.track('copy-address', { server: button.closest('.server-row')?.dataset.id, result: copied ? 'copied' : 'failed' });
        const icon = button.querySelector('use');
        const message = copied ? `Copied ${ip}` : `Copy failed. The address is ${ip}`;

        icon.setAttribute('href', icon.getAttribute('href').replace(/#.*/, copied ? '#icon-check' : '#icon-x'));
        button.classList.toggle('is-copied', copied);
        button.classList.toggle('is-failed', !copied);
        status.textContent = message;

        clearTimeout(resetTimers.get(button));
        resetTimers.set(button, setTimeout(() => {
            icon.setAttribute('href', icon.getAttribute('href').replace(/#.*/, '#icon-copy'));
            button.classList.remove('is-copied', 'is-failed');
            // Another button may have announced since.
            if (status.textContent === message) { status.textContent = ''; }
        }, 1500));
    });
}

// URL hash updates + the matching nav link's underline. aria-current doubles as
// the style hook, so screen readers announce the current section for free.
function initScrollSpy() {
    const sections = [...document.querySelectorAll('header[id], section[id]')];
    // Server groups name themselves (#mode-surf), so a mode link survives the spy and a copied URL returns to its group.
    const groups = [...document.querySelectorAll('.group[id]')];
    const navLinks = document.querySelectorAll('.nav-link');
    const inView = new Set();
    // Ids already sent to Umami as section events; each counts once per page view, and only once
    // the async tracker is there to send it.
    const reached = new Set();
    const observer = new IntersectionObserver((entries) => {
        entries.forEach((entry) => {
            if (entry.isIntersecting) { inView.add(entry.target); } else { inView.delete(entry.target); }
        });
        const section = sections.find((el) => inView.has(el));
        if (!section) { return; }

        const { id } = groups.find((el) => inView.has(el)) ?? section;
        window.history.replaceState(null, null, id === 'home' ? window.location.pathname + window.location.search : `#${id}`);
        if (id !== 'home' && !reached.has(id) && window.umami) {
            reached.add(id);
            window.umami.track('section', { section: id });
        }

        navLinks.forEach((link) => {
            if (link.getAttribute('href') === `#${section.id}`) {
                link.setAttribute('aria-current', 'location');
            } else {
                link.removeAttribute('aria-current');
            }
        });
    }, {
        rootMargin: '-20% 0px -79% 0px'
    });

    [...sections, ...groups].forEach((el) => observer.observe(el));
}

// Polls only while the tab is visible, and catches up on return
function initStatusPolling() {
    let timer;
    let lastRefresh = Date.now();

    const refresh = () => {
        lastRefresh = Date.now();
        retries = 0; // fresh budget each cycle
        retryDeferred = false;
        fetchServerStatus();
    };
    const start = () => {
        clearInterval(timer);
        timer = setInterval(refresh, REFRESH_MS);
    };

    document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
            clearInterval(timer);
            return;
        }
        if (retryDeferred || Date.now() - lastRefresh >= REFRESH_MS) { refresh(); }
        start();
    });

    // The browser knows when connectivity is back, so don't sit out the rest of the retry gap.
    window.addEventListener('online', () => {
        if (document.hidden) { return; }
        refresh();
        start();
    });

    if (!document.hidden) { start(); }
}

// Main Initialization (homepage-specific; shared init runs from common.js)
document.addEventListener('DOMContentLoaded', () => {
    initScrollSpy();
    initCopyIp();
    fetchServerStatus();
    initStatusPolling();
});
