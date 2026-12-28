// Pure HTML-string builders for the server-rendered pages. Every config value is escaped here.

export const escapeHtml = (value: string): string =>
    value
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#39;');

export interface ImageSet { src: string; srcset: string | null }
export interface PageMode { id: string; title: string; description: string; image: ImageSet | null }
export interface PageServer { id: string; name: string; host: string; port: number; mode: string | null }

// 'A', 'A and B', 'A, B and C'.
export const listTitles = (titles: readonly string[]): string =>
    titles.length <= 1 ? (titles[0] ?? '') : `${titles.slice(0, -1).join(', ')} and ${titles.at(-1) ?? ''}`;

const hasServer = (mode: PageMode, servers: readonly PageServer[]): boolean => servers.some((server) => server.mode === mode.id);

export const featuredModes = (modes: readonly PageMode[], servers: readonly PageServer[]): PageMode[] =>
    modes.filter((mode) => mode.image !== null && hasServer(mode, servers));

// Titles of the modes that have servers but no image, in config order.
export const otherModeTitles = (modes: readonly PageMode[], servers: readonly PageServer[]): string[] =>
    modes.filter((mode) => mode.image === null && hasServer(mode, servers)).map((mode) => mode.title);

const icon = (name: string): string =>
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#icon-${name}"/></svg>`;

// script.js fills the map and players in place; the address leads so it never moves when a map arrives.
export const serverRow = (server: PageServer, heading: 'h3' | 'h4' = 'h4'): string => {
    const name = escapeHtml(server.name);
    const address = escapeHtml(`${server.host}:${String(server.port)}`);
    return `<div class="server-row" data-id="${escapeHtml(server.id)}" data-mode="${escapeHtml(server.mode ?? '')}" data-name="${name}" data-host="${escapeHtml(server.host)}" data-port="${String(server.port)}" data-state="pending">`
        + `<div class="row-main"><${heading} class="row-name">${name}</${heading}><p class="row-meta"><span class="row-addr">${address}</span><span class="row-map"></span></p></div>`
        + '<span class="row-players">Checking</span>'
        + `<div class="row-ctl"><a class="row-connect" href="steam://connect/${address}" aria-label="Connect to ${name}" data-umami-event="connect" data-umami-event-server="${escapeHtml(server.id)}"${server.mode ? ` data-umami-event-mode="${escapeHtml(server.mode)}"` : ''}>${icon('play')}Connect</a>`
        + `<button type="button" class="copy-ip" data-ip="${address}" aria-label="Copy address of ${name}">${icon('copy')}</button></div>`
        + '</div>';
};

const rows = (servers: readonly PageServer[], heading?: 'h3' | 'h4'): string =>
    `<div class="rows">${servers.map((server) => serverRow(server, heading)).join('')}</div>`;

export interface MoreModes { title?: string; description?: string }

// `more` overrides the More modes heading and the generated list of other modes under it.
export const serverGroups = (modes: readonly PageMode[], servers: readonly PageServer[], more: MoreModes = {}): string => {
    const featured = featuredModes(modes, servers);
    if (featured.length === 0) return `<div class="group group--plain">${rows(servers, 'h3')}</div>`;

    const groups = featured.map((mode, index) => {
        const { image } = mode;
        if (!image) return '';
        const srcset = image.srcset ? ` srcset="${image.srcset}" sizes="(min-width: 901px) 42vw, 100vw"` : '';
        return `<div class="group${index % 2 === 1 ? ' group--flip' : ''}" id="mode-${mode.id}">`
            + `<div class="shot"><img src="${image.src}"${srcset} loading="lazy" decoding="async" alt="">`
            + `<div class="cap"><h3 class="mode-word display">${escapeHtml(mode.title)}</h3><p>${escapeHtml(mode.description)}</p></div></div>`
            + rows(servers.filter((server) => server.mode === mode.id))
            + '</div>';
    });

    const featuredIds = new Set(featured.map((mode) => mode.id));
    const rest = servers.filter((server) => server.mode === null || !featuredIds.has(server.mode));
    if (rest.length > 0) {
        const line = more.description ?? listTitles(otherModeTitles(modes, servers));
        groups.push(`<div class="group group--more" id="more-modes"><div class="label"><h3 class="mode-word display">${escapeHtml(more.title ?? 'More modes')}</h3>`
            + `${line ? `<p>${escapeHtml(line)}</p>` : ''}</div>${rows(rest)}</div>`);
    }
    return groups.join('');
};

// Featured modes in large type, each with the maps its servers are on (filled by script.js).
export const heroIndex = (modes: readonly PageMode[], servers: readonly PageServer[]): string => {
    const featured = featuredModes(modes, servers);
    if (featured.length === 0) return '';
    const words = featured.map((mode) =>
        `<a href="#mode-${mode.id}" data-umami-event="nav" data-umami-event-to="mode-${mode.id}" data-umami-event-placement="hero-index"><span class="mode-word display">${escapeHtml(mode.title)}</span><span class="maps" data-mode-maps="${mode.id}"></span></a>`);
    const others = listTitles(otherModeTitles(modes, servers));
    const also = others ? `<a class="also" href="#more-modes" data-umami-event="nav" data-umami-event-to="more-modes" data-umami-event-placement="hero-index">Also running<b>${escapeHtml(others)}</b></a>` : '';
    return `<nav class="mode-index" aria-label="Game modes">${words.join('')}${also}</nav>`;
};

export interface DiscordCounts { online: number; members: number }

const SQUAD_LINE = 'Find a squad, hang out, and jump into the action.';

// Mirrored in public/script.js, which keeps these current after the page loads.
export const discordHeading = (counts: DiscordCounts | null): string => {
    if (!counts) return 'Join us on Discord.';
    return counts.online === 1 ? '1 person is in Discord right now.' : `${counts.online.toLocaleString('en-US')} people are in Discord right now.`;
};

export const discordLine = (counts: DiscordCounts | null): string => {
    if (!counts) return SQUAD_LINE;
    return `${counts.members.toLocaleString('en-US')} ${counts.members === 1 ? 'member' : 'members'}. ${SQUAD_LINE}`;
};

const compactFormat = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
export const compactCount = (n: number): string => compactFormat.format(n);

// An `icon` key is accepted and ignored.
export interface RuleGroupConfig { title: string; rules: { title: string; description: string }[] }

// Numbered by a CSS counter, so the list stays a plain <ol>.
export const ruleGroup = (group: RuleGroupConfig): string =>
    `<div class="rule-group"><h3>${escapeHtml(group.title.trim())}</h3><ol class="rules-list">${
        group.rules.map((rule) => `<li><h4>${escapeHtml(rule.title.trim())}</h4><p>${escapeHtml(rule.description.trim())}</p></li>`).join('')
    }</ol></div>`;
