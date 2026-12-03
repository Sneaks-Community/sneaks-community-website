// Homepage-specific logic: server status grid, scroll animations, config link set,
// scroll spy. Shared logic (theme, mobile menu, custom logo, icons) lives in common.js,
// which loads before this file.

// Client-side HTML escape function (replaces server-side escape-html package)
function escapeHTML(str) {
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
}

// Motion is a progressive enhancement loaded from /lib/motion.js. If it fails to load,
// window.Motion is undefined — so read it defensively. Destructuring it directly would
// throw here at module scope and take down every feature on the page (theme, menu, etc.).
const Motion = window.Motion ?? {};
const { animate, stagger } = Motion;
const motionReady = typeof animate === 'function';
const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
// Treat a missing animation library like reduced-motion: reveal content statically,
// skip animation.
const animationsOff = prefersReducedMotion || !motionReady;

// The server caches /api/status for 60s and sends max-age=60, so a background poll must
// revalidate or the browser cache would double the staleness window.
const REFRESH_MS = 60_000;
// Servers the API has not resolved yet settle within seconds, so chase them rather than
// leaving a card blank until the next full refresh. A failed poll is retried on a slower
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
    retryTimer = setTimeout(() => fetchServerStatus({ background: true }), delay);
}

// The "Live" badge must stop claiming live when polls stop landing.
const STALE_AFTER_MS = 3 * REFRESH_MS;
let lastSuccess = 0; // until a poll lands: stale, but with no age to show
// Live green means a server is up, not only that the poll landed.
let anyOnline = false;

// The age is aria-hidden so a screen reader hears the Live -> Stale transition once rather
// than a new minute count every cycle.
function updateFreshness() {
    const indicator = document.getElementById('live-indicator');
    if (!indicator) { return; }

    const age = Date.now() - lastSuccess;
    const stale = lastSuccess === 0 || age > STALE_AFTER_MS;
    const label = indicator.querySelector('.live-label');
    const text = stale ? 'Stale' : 'Live';

    if (label.textContent !== text) { label.textContent = text; }
    indicator.querySelector('.live-age').textContent = stale && lastSuccess > 0 ? ` ${String(Math.floor(age / 60_000))}m` : '';
    indicator.querySelector('.status-dot').classList.toggle('status-dot--stale', stale || !anyOnline);
    // Normally desktop-only, but a stale warning is worth showing on phones too.
    indicator.classList.toggle('hidden', !stale);
}

// Without counts (feature off, or Discord unreachable) the card keeps its static copy and
// the nav chip stays hidden.
const compactCount = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
function updateDiscordCounts(counts) {
    if (!counts) { return; }
    const online = Number(counts.online);

    const label = document.getElementById('discord-counts');
    if (label) {
        label.textContent = `${online.toLocaleString('en-US')} ${online === 1 ? 'member' : 'members'} online now.`;
    }

    const chip = document.getElementById('discord-members');
    if (chip) {
        chip.querySelector('span').textContent = compactCount.format(Number(counts.members));
        chip.hidden = false;
    }
}

// 'pending' means the API has not heard back from that server yet: neither live nor down.
const CARD_STATES = {
    online: { card: 'server-card--online', text: 'text-brand-600 dark:text-brand-400', bar: 'bg-gradient-to-r from-live-500 to-live-300', label: '' },
    offline: { card: 'server-card--offline', text: 'text-red-500 dark:text-red-400', bar: 'bg-red-500/50', label: 'OFFLINE' },
    pending: { card: 'motion-safe:animate-pulse', text: 'text-slate-400 dark:text-slate-500', bar: 'bg-slate-400/30', label: 'CHECKING' },
    // The status API itself is unreachable, so this server could be up or down.
    unknown: { card: '', text: 'text-slate-500 dark:text-slate-400', bar: 'bg-slate-400/30', label: 'UNKNOWN' },
};

function serverCard(server, background) {
    // The card holds two controls (connect, copy address), so the steam:// link is a
    // stretched overlay anchor rather than the card element itself: a <button> nested
    // inside an <a> is invalid and announces badly.
    const card = document.createElement('div');
    const maxPlayers = Number(server.maxplayers) || 0;
    const currentPlayers = Number(server.players) || 0;
    let playerPercentage = 0;
    if (maxPlayers > 0) {
        playerPercentage = (currentPlayers / maxPlayers) * 100;
    }

    const serverName = escapeHTML(`${server.name}`);
    const serverIp = escapeHTML(`${server.host}:${server.port}`);
    const serverMap = escapeHTML(`${server.map ?? 'N/A'}`);

    const state = CARD_STATES[server.status] ?? CARD_STATES.offline;
    // A down server would only launch the game into a failed connect.
    const connectable = state !== CARD_STATES.offline;
    card.className = `group relative surface-card${connectable ? ' card-hover' : ''} p-4 rounded-2xl server-card ${state.card}${background ? '' : ' opacity-0 translate-y-2'}`;

    const onlineCount = server.status === 'online'
        ? `<span class="player-count" data-target="${currentPlayers}">0</span>/${escapeHTML(server.maxplayers || '?')}`
        : state.label;

    card.innerHTML = `
        ${connectable ? '<a class="connect-link absolute inset-0 z-0 rounded-2xl cursor-pointer"></a>' : ''}
        <div class="flex justify-between items-start gap-2 mb-2">
            <div class="min-w-0 break-words">
                <h3 class="text-sm font-bold text-slate-900 dark:text-white tracking-tight">${serverName}</h3>
                <p class="flex items-center gap-1.5 text-xs font-mono text-slate-500 dark:text-slate-400 mt-0.5">
                    ${serverIp}
                    <button type="button" class="copy-ip relative z-10 p-1 -m-1 rounded text-slate-500 dark:text-slate-400 hover:text-brand-600 dark:hover:text-brand-400 transition-colors" aria-label="Copy server address">
                        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" aria-hidden="true" class="w-3 h-3"><use href="/icons.svg#icon-copy"/></svg>
                    </button>
                </p>
            </div>
            <div class="text-right shrink-0">
                <span class="text-sm font-bold ${state.text}">
                    ${onlineCount}
                </span>
            </div>
        </div>
        <div class="flex items-center gap-3 mt-4">
            <div class="flex-1 h-1.5 bg-slate-200 dark:bg-white/10 rounded-full overflow-hidden relative">
                <div class="absolute top-0 left-0 h-full rounded-full ${state.bar} transition-all duration-1000 server-bar" data-bar-width="${Math.ceil(playerPercentage / 10) * 10}"></div>
            </div>
            <span class="text-xs font-bold text-slate-500 dark:text-slate-400 uppercase tracking-widest text-right whitespace-nowrap">${serverMap}</span>
        </div>
    `;

    // Set from the raw values so a quote in a host or name can't break out of the
    // attribute (escapeHTML leaves quotes alone).
    const link = card.querySelector('.connect-link');
    if (link) {
        link.href = `steam://connect/${server.host}:${server.port}`;
        link.setAttribute('aria-label', `Connect to ${server.name}`);
    }
    card.querySelector('.copy-ip').dataset.ip = `${server.host}:${server.port}`;

    return card;
}

async function fetchServerStatus({ background = false } = {}) {
    // Overlapping polls could paint out of order, and one hung request would otherwise let
    // the interval stack up more.
    if (fetchInProgress) { return; }
    fetchInProgress = true;

    const grid = document.getElementById('server-grid');
    if (!background) { grid.setAttribute('aria-busy', 'true'); }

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
        anyOnline = data.data.some((server) => server.status === 'online');
        updateFreshness();
        updateDiscordCounts(data.discord);

        if (data.pending > 0) {
            scheduleRetry(PENDING_RETRY_MS);
        } else {
            clearTimeout(retryTimer);
            retries = 0;
        }

        // Re-rendering replaces the focused control, so focus goes back to the same position
        // afterwards. Cards follow config order, so positions are stable.
        const controls = () => grid.querySelectorAll('a, button');
        const focusIndex = [...controls()].indexOf(document.activeElement);

        grid.replaceChildren(...data.data.map((server) => serverCard(server, background)));

        if (focusIndex >= 0) { controls().item(focusIndex)?.focus({ preventScroll: true }); }

        // Apply CSS custom property for player bar widths (CSP-compliant)
        document.querySelectorAll('.server-bar').forEach(bar => {
            const width = bar.getAttribute('data-bar-width');
            if (width) {
                bar.style.setProperty('--bar-width', width + '%');
            }
        });

        // Animate Server Cards in with stagger
        if (!animationsOff && !background) {
            animate(
                ".server-card",
                { opacity: [0, 1], y: [10, 0] },
                { duration: 0.5, delay: stagger(0.1) }
            );
            // Count player numbers up from zero for a premium feel
            document.querySelectorAll('.player-count').forEach(el => {
                const target = Number(el.getAttribute('data-target')) || 0;
                if (target <= 0) { el.textContent = '0'; return; }
                animate(0, target, {
                    duration: 0.9,
                    ease: [0.33, 1, 0.68, 1],
                    onUpdate: (v) => { el.textContent = Math.round(v); },
                });
            });
        } else {
            // Reduced motion, or a background refresh: show the final state immediately.
            document.querySelectorAll(".server-card").forEach(el => {
                el.classList.remove('opacity-0', 'translate-y-2');
            });
            document.querySelectorAll('.player-count').forEach(el => {
                el.textContent = el.getAttribute('data-target') || '0';
            });
        }
    } catch (e) {
        console.error("Failed to fetch servers", e);
        // Don't leave the page wrong for a whole refresh cycle over a blip.
        scheduleRetry(ERROR_RETRY_MS);
        updateFreshness();
        if (background) { return; }
        // Names and addresses come from config, so the placeholders already hold them.
        const servers = [...grid.querySelectorAll('[data-host]')].map((el) => ({ ...el.dataset, status: 'unknown', map: '' }));
        const notice = document.createElement('p');
        notice.setAttribute('role', 'status');
        notice.className = 'col-span-full text-sm text-slate-600 dark:text-slate-400';
        notice.textContent = 'Live status is unavailable right now. Retrying automatically; you can still connect below.';
        grid.replaceChildren(notice, ...servers.map((server) => serverCard(server, true)));
    } finally {
        fetchInProgress = false;
        if (!background) { grid.setAttribute('aria-busy', 'false'); }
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

// Copy button on each server card. Delegated from the grid because the cards are
// rendered after this runs. The clipboard gets the bare host:port, not the
// steam:// URL the card links to.
function initCopyIp() {
    const grid = document.getElementById('server-grid');
    const status = document.getElementById('copy-status');
    let resetTimer;

    grid.addEventListener('click', async (event) => {
        const button = event.target.closest('.copy-ip');
        if (!button) { return; }

        const ip = button.dataset.ip;
        const copied = await copyText(ip);
        const icon = button.querySelector('use');

        icon.setAttribute('href', copied ? '/icons.svg#icon-check' : '/icons.svg#icon-copy');
        button.classList.toggle('text-live-500', copied);
        status.textContent = copied ? `Copied ${ip}` : 'Copy failed';

        clearTimeout(resetTimer);
        resetTimer = setTimeout(() => {
            icon.setAttribute('href', '/icons.svg#icon-copy');
            button.classList.remove('text-live-500');
            status.textContent = '';
        }, 1500);
    });
}

// Animations specific logic
function initAnimations() {
    // Nav bar: condense / solidify on scroll
    const nav = document.querySelector('nav');
    window.addEventListener('scroll', () => {
        const scrolled = window.scrollY > 50;
        nav.classList.toggle('shadow-md', scrolled);
        nav.classList.toggle('nav-scrolled', scrolled);
    }, { passive: true });

    // Hero reveal: headline words mask up, then subtitle + CTAs fade in
    const heroWords = document.querySelectorAll("#hero-title .reveal-word");
    const heroRest = document.querySelectorAll("#hero-content > p, #hero-content > div");
    if (!animationsOff) {
        animate(heroWords,
            { y: ['110%', '0%'] },
            { duration: 0.9, delay: stagger(0.12), ease: [0.22, 1, 0.36, 1] }
        );
        animate(heroRest,
            { opacity: [0, 1], y: [24, 0] },
            { duration: 0.7, delay: stagger(0.12, { startDelay: 0.35 }), ease: 'easeOut' }
        );
    } else {
        heroWords.forEach(el => { el.style.transform = 'none'; });
        heroRest.forEach(el => el.classList.remove('hero-rest'));
    }

    // Rule-card hover lift/glow is handled in CSS (.rule-card:hover) for
    // performance and to respect prefers-reduced-motion without JS.
}

// Play each scroll reveal once as it comes into view. Elements that arrive in the
// same callback (a grid row, or everything on screen at load) are staggered.
function initReveals() {
    const observer = new IntersectionObserver((entries) => {
        entries.filter((entry) => entry.isIntersecting).forEach((entry, i) => {
            entry.target.style.animationDelay = `${i * 90}ms`;
            entry.target.classList.add('is-revealed');
            observer.unobserve(entry.target);
        });
    }, { threshold: 0.25 });

    document.querySelectorAll('.reveal, .reveal-stagger > *').forEach((el) => observer.observe(el));
}

// Keep the aurora sweep off the compositor while it is scrolled out of view.
function initAurora() {
    const aurora = document.querySelector('.aurora');
    if (!aurora || prefersReducedMotion) { return; }

    const observer = new IntersectionObserver((entries) => {
        entries.forEach((entry) => {
            aurora.classList.toggle('is-visible', entry.isIntersecting);
        });
    }, { rootMargin: '15% 0px' });

    observer.observe(aurora);
}

// URL hash updates + the matching nav link's underline. aria-current doubles as
// the style hook, so screen readers announce the current section for free.
function initScrollSpy() {
    const sections = document.querySelectorAll('header[id], section[id]');
    const navLinks = document.querySelectorAll('.nav-link');
    const observer = new IntersectionObserver((entries) => {
        entries.forEach((entry) => {
            if (entry.isIntersecting) {
                const id = entry.target.getAttribute('id');
                const hash = id === 'home' ? window.location.pathname + window.location.search : `#${id}`;
                window.history.replaceState(null, null, hash);

                navLinks.forEach((link) => {
                    if (link.getAttribute('href') === `#${id}`) {
                        link.setAttribute('aria-current', 'location');
                    } else {
                        link.removeAttribute('aria-current');
                    }
                });
            }
        });
    }, {
        rootMargin: '-20% 0px -79% 0px'
    });

    sections.forEach((section) => observer.observe(section));
}

// Polls only while the tab is visible, and catches up on return
function initStatusPolling() {
    let timer;
    let lastRefresh = Date.now();

    const refresh = () => {
        lastRefresh = Date.now();
        retries = 0; // fresh budget each cycle
        retryDeferred = false;
        fetchServerStatus({ background: true });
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
document.addEventListener("DOMContentLoaded", () => {
    initReveals();
    initAnimations();
    initScrollSpy();
    initAurora();
    initCopyIp();
    fetchServerStatus();
    initStatusPolling();
    window.revealReady = true; // last, so a throw in any init above leaves it unset
});
