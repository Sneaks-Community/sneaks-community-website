import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import compression from 'compression';
import cors from 'cors';
import express from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { GameDig } from 'gamedig';
import helmet from 'helmet';
import pinoHttp from 'pino-http';

import { logger } from './logger.js';
import { compactCount, discordHeading, type DiscordCounts, discordLine, escapeHtml, heroIndex, type ImageSet, type PageMode, type PageServer, serverGroups } from './markup.js';

// Global error handlers to prevent unhandled rejections from crashing silently
process.on('unhandledRejection', (reason) => {
    logger.error({ err: reason }, 'Unhandled rejection');
});

process.on('uncaughtException', (error) => {
    logger.fatal({ err: error }, 'Uncaught exception');
    process.exit(1);
});

// Handling __dirname for ES modules
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Server config interface for type safety
interface ServerConfig {
    id: string;
    host: string;
    port: number;
    type: string;
    name?: string;
    mode?: string;
}

// `icon` from older configs is accepted and ignored.
interface ModeConfig {
    id: string;
    title: string;
    description: string;
}

interface RuleConfig {
    title: string;
    description: string;
}

interface RuleGroupConfig {
    icon?: string;
    title: string;
    rules: RuleConfig[];
}

interface JoinHelpConfig {
    text: string;
    link?: { label: string; url: string };
}

interface AppConfig {
    servers: ServerConfig[];
    serversHeading?: string;
    aboutHeading?: string;
    globalReach?: string;
    modes?: ModeConfig[];
    ruleGroups?: RuleGroupConfig[];
    joinHelp?: JoinHelpConfig;
}

// Read and validate configuration; CONFIG_PATH overrides the default location.
const configPathOverride = (process.env.CONFIG_PATH ?? '').trim();
const configPath = configPathOverride
    ? path.resolve(configPathOverride)
    : path.join(__dirname, '..', 'config', 'config.json');
let config: AppConfig;

try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- operator-supplied path
    const rawConfig = fs.readFileSync(configPath, 'utf-8');
    config = JSON.parse(rawConfig) as AppConfig;
    logger.info({ serverCount: config.servers.length, configPath }, 'Configuration loaded successfully');
} catch (error) {
    logger.fatal({ err: error }, 'Failed to load configuration');
    process.exit(1);
}

if (!Array.isArray(config.servers) || config.servers.length === 0) {
    logger.fatal('Invalid configuration: "servers" array is required and must not be empty');
    process.exit(1);
}

// Community branding used to render the page title, headings, SEO metadata, links and a
// few identity-specific prose fields, read from env and injected into the HTML templates at
// startup (an env change + restart, no rebuild). Nothing defaults to another community's
// identity: unset values leave their markup out of the page (see renderBranding()).
const communityName = (process.env.COMMUNITY_NAME ?? '').trim();
if (!communityName) {
    logger.fatal('COMMUNITY_NAME is required');
    process.exit(1);
}
const communityEstablished = Number(process.env.COMMUNITY_ESTABLISHED) || undefined;
const communityAlias = (process.env.COMMUNITY_ALIAS ?? '').trim();
// Discord invite URL used by the "JOIN DISCORD" CTAs and the community Join card.
const discordLink = (process.env.DISCORD_LINK ?? '').trim();

// External social/community links, injected directly into the server-rendered anchors so
// every visitor (including no-JS) gets correct links without any client-side API call.
const steamLink = (process.env.STEAM_LINK ?? '').trim();
const twitchLink = (process.env.TWITCH_LINK ?? '').trim();
const githubLink = (process.env.GITHUB_LINK ?? '').trim();
const profileLinks = [discordLink, steamLink, twitchLink, githubLink].filter(Boolean);

// Resource-card destinations (Player Statistics / Ban List).
const statsLink = (process.env.STATS_LINK ?? '').trim();
const bansLink = (process.env.BANS_LINK ?? '').trim();
const statsDescription = (process.env.STATS_DESCRIPTION ?? '').trim();
const bansDescription = (process.env.BANS_DESCRIPTION ?? '').trim();

// Canonical site origin, injected raw into sitemap.xml/robots.txt and composed as
// `{{siteUrl}}/...` in the templates. No default: a wrong origin hands this site's pages to another.
function resolveSiteUrl(raw: string | undefined): string {
    const value = (raw ?? '').trim();
    if (value === '') {
        logger.fatal('SITE_URL is required: set it to this site\'s origin, e.g. https://example.com');
        process.exit(1);
    }
    try {
        const url = new URL(value);
        if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.search && !url.hash && url.pathname === '/') {
            return url.origin;
        }
    } catch { /* reported below */ }
    logger.fatal({ siteUrl: value }, 'SITE_URL must be a bare http(s) origin, e.g. https://example.com');
    process.exit(1);
}
const siteUrl = resolveSiteUrl(process.env.SITE_URL);

// SEO metadata and a few identity-specific prose fields.
const metaTitle = (process.env.META_TITLE ?? '').trim() || communityName;
const metaDescription = (process.env.META_DESCRIPTION ?? '').trim();
const heroTagline = (process.env.HERO_TAGLINE ?? '').trim();
const aboutParagraph1 = (process.env.ABOUT_PARAGRAPH_1 ?? '').trim();
const aboutParagraph2 = (process.env.ABOUT_PARAGRAPH_2 ?? '').trim();

// Validate each server entry: required non-empty strings, a port in the valid range, and
// unique ids across the config (values come from JSON, so types are checked at runtime).
const seenServerIds = new Set<string>();
for (const server of config.servers) {
    const label = server.id || 'unknown';
    const fail = (reason: string): never => {
        logger.fatal({ serverId: label }, `Invalid server config for "${label}": ${reason}`);
        process.exit(1);
    };

    if (typeof server.id !== 'string' || !server.id.trim()) fail('id must be a non-empty string');
    if (typeof server.host !== 'string' || !server.host.trim()) fail('host must be a non-empty string');
    if (typeof server.type !== 'string' || !server.type.trim()) fail('type must be a non-empty string');
    if (!Number.isInteger(server.port) || server.port < 1 || server.port > 65535) fail('port must be an integer between 1 and 65535');
    if (seenServerIds.has(server.id)) fail('duplicate id');
    seenServerIds.add(server.id);
}

// Optional page copy from the same file; checked at runtime like the servers above.
const failConfig = (reason: string): never => {
    logger.fatal(`Invalid configuration: ${reason}`);
    process.exit(1);
};
const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
const isIcon = (name: unknown): boolean =>
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- pattern-checked first, so the path stays in public/icons/
    isText(name) && /^[a-z0-9-]+$/.test(name) && fs.existsSync(path.join(__dirname, '..', 'public', 'icons', `${name}.svg`));
if (config.serversHeading !== undefined && !isText(config.serversHeading)) failConfig('"serversHeading" must be a non-empty string');
if (config.aboutHeading !== undefined && !isText(config.aboutHeading)) failConfig('"aboutHeading" must be a non-empty string');
if (config.globalReach !== undefined && !isText(config.globalReach)) failConfig('"globalReach" must be a non-empty string');
const serversHeading = config.serversHeading?.trim() ?? 'SERVERS';
const aboutHeading = config.aboutHeading?.trim() ?? 'ABOUT';
const globalReach = config.globalReach?.trim() ?? '';
const modes = config.modes ?? [];
if (!Array.isArray(modes)) failConfig('"modes" must be an array');
for (const [index, mode] of modes.entries()) {
    const at = `modes[${String(index)}]`;
    if (typeof mode.id !== 'string' || !/^[a-z0-9-]+$/.test(mode.id)) failConfig(`${at}.id must be lowercase letters, digits and hyphens`);
    const first = modes.findIndex((other) => other.id === mode.id);
    if (first !== index) failConfig(`${at}.id duplicates modes[${String(first)}].id`);
    if (!isText(mode.title)) failConfig(`${at}.title must be a non-empty string`);
    if (!isText(mode.description)) failConfig(`${at}.description must be a non-empty string`);
}
for (const [index, server] of config.servers.entries()) {
    if (server.mode !== undefined && !modes.some((mode) => mode.id === server.mode)) failConfig(`servers[${String(index)}].mode names no mode in "modes"`);
}
const { joinHelp } = config;
if (joinHelp !== undefined) {
    if (!isText(joinHelp.text)) failConfig('joinHelp.text must be a non-empty string');
    if (joinHelp.link !== undefined && (!isText(joinHelp.link.label) || !isText(joinHelp.link.url))) failConfig('joinHelp.link needs a non-empty label and url');
}
const ruleGroups = config.ruleGroups ?? [];
if (!Array.isArray(ruleGroups)) failConfig('"ruleGroups" must be an array');
for (const [index, group] of ruleGroups.entries()) {
    const at = `ruleGroups[${String(index)}]`;
    if (!isText(group.title)) failConfig(`${at}.title must be a non-empty string`);
    if (group.icon !== undefined && !isIcon(group.icon)) failConfig(`${at}.icon must name an icon in public/icons/ (without .svg)`);
    if (!Array.isArray(group.rules) || group.rules.length === 0) failConfig(`${at}.rules must be a non-empty array`);
    for (const [ruleIndex, rule] of group.rules.entries()) {
        if (!isText(rule.title)) failConfig(`${at}.rules[${String(ruleIndex)}].title must be a non-empty string`);
        if (!isText(rule.description)) failConfig(`${at}.rules[${String(ruleIndex)}].description must be a non-empty string`);
    }
}

const ruleCard = (rule: RuleConfig, index: number): string =>
    `<div class="surface-card flex items-start gap-2 p-2.5 rounded-lg"><div class="flex-shrink-0 w-5 h-5 rounded bg-brand-100 dark:bg-brand-500/20 flex items-center justify-center text-brand-600 dark:text-brand-400 font-bold text-[10px] mt-0.5">${String(index + 1)}</div><div class="min-w-0 flex-1"><h4 class="text-sm font-bold text-slate-900 dark:text-white tracking-tight">${escapeHtml(rule.title.trim())}</h4><p class="text-slate-600 dark:text-slate-400 text-xs mt-0.5 leading-relaxed">${escapeHtml(rule.description.trim())}</p></div></div>`;

const ruleGroup = (group: RuleGroupConfig): string => {
    const icon = group.icon ? `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" aria-hidden="true" class="w-4 h-4 text-brand-600 dark:text-brand-400"><use href="/icons.svg#icon-${group.icon}"/></svg>` : '';
    return `<div><h3 class="text-lg font-bold text-slate-900 dark:text-white mb-4 flex items-center gap-2">${icon}${escapeHtml(group.title.trim())}</h3><div class="rules-columns">${group.rules.map(ruleCard).join('')}</div></div>`;
};

const joinHelpMarkup = (help: JoinHelpConfig): string => {
    const link = help.link ? ` <a href="${escapeHtml(help.link.url.trim())}" target="_blank" rel="noopener noreferrer" class="inline-link">${escapeHtml(help.link.label.trim())}</a>` : '';
    return `${escapeHtml(help.text.trim())}${link}`;
};

// Detect a user-supplied logo at startup (user-assets/logo.{svg,webp,png}, in priority order)
const userAssetsPath = path.join(__dirname, '..', 'user-assets');
const detectLogoPath = (): string | null => {
    // Checked with literal filenames (not a loop variable) so the analyzer can fold the path,
    // matching the trusted-constant fs access already used for the user-assets mount below.
    if (fs.existsSync(path.join(userAssetsPath, 'logo.svg'))) return '/logo.svg';
    if (fs.existsSync(path.join(userAssetsPath, 'logo.webp'))) return '/logo.webp';
    if (fs.existsSync(path.join(userAssetsPath, 'logo.png'))) return '/logo.png';
    return null;
};
const logoPath = detectLogoPath();
if (logoPath) logger.info({ logoPath }, 'Custom logo detected in user-assets');

// `base` is relative to user-assets/, e.g. modes/surf. An SVG wins; otherwise every WebP width present.
const detectImage = (base: string, widths: readonly number[]): ImageSet | null => {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- base is a fixed name or a pattern-checked mode id
    const exists = (file: string): boolean => fs.existsSync(path.join(userAssetsPath, file));
    if (exists(`${base}.svg`)) return { src: `/${base}.svg`, srcset: null };
    const present = widths.filter((width) => exists(`${base}-${String(width)}.webp`)).sort((a, b) => a - b);
    if (present.length === 0) return null;
    return {
        src: `/${base}-${String(present[0])}.webp`,
        srcset: present.map((width) => `/${base}-${String(width)}.webp ${String(width)}w`).join(', '),
    };
};

const pageModes: PageMode[] = modes.map((mode) => ({
    id: mode.id,
    title: mode.title.trim(),
    description: mode.description.trim(),
    image: detectImage(`modes/${mode.id}`, [800, 1600, 2560]),
}));
const pageServers: PageServer[] = config.servers.map((server) => ({
    id: server.id,
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-conversion -- name isn't type-checked in config JSON
    name: String(server.name ?? server.id),
    host: server.host,
    port: server.port,
    mode: server.mode ?? null,
}));
for (const mode of pageModes) {
    if (mode.image) logger.info({ mode: mode.id, image: mode.image.src }, 'Mode image detected in user-assets');
}

const heroImage = ((): 'svg' | 'webp' | 'webp2x' | null => {
    const hero = detectImage('hero', [1600, 2560]);
    if (!hero) return null;
    if (!hero.srcset) return 'svg';
    if (!hero.srcset.includes('-1600.webp')) return null;
    return hero.srcset.includes('-2560.webp') ? 'webp2x' : 'webp';
})();
if (heroImage) logger.info({ heroImage }, 'Hero image detected in user-assets');

// A CSS background inside a desktop media query, so phones never request it.
const heroArtMarkup = (): string => {
    if (!heroImage) return '';
    const kind = heroImage === 'svg' ? 'hero-art--svg' : `hero-art--webp${heroImage === 'webp2x' ? ' hero-art--2x' : ''}`;
    return `<div class="hero-art ${kind}" aria-hidden="true"></div>`;
};
const heroPreloadMarkup = (): string => {
    if (!heroImage) return '';
    if (heroImage === 'svg') return '<link rel="preload" as="image" href="/hero.svg" media="(min-width: 901px)" fetchpriority="high">';
    const srcset = heroImage === 'webp2x' ? ' imagesrcset="/hero-1600.webp 1x, /hero-2560.webp 2x"' : '';
    return `<link rel="preload" as="image" href="/hero-1600.webp"${srcset} media="(min-width: 901px)" fetchpriority="high">`;
};

// JSON-LD structured data (Organization + WebSite) serialized from branding values and
// injected raw via {{structuredData}} because renderBranding() HTML-escapes quotes.
// JSON.stringify ensures valid JSON, while '<' is escaped to prevent </script> breakout.
const structuredData = JSON.stringify([
    {
        '@context': 'https://schema.org',
        '@type': 'Organization',
        name: communityName,
        url: `${siteUrl}/`,
        alternateName: communityAlias || undefined,
        foundingDate: communityEstablished === undefined ? undefined : String(communityEstablished),
        logo: `${siteUrl}${logoPath ?? '/og-image.png'}`,
        description: metaDescription || undefined,
        sameAs: profileLinks.length > 0 ? profileLinks : undefined,
    },
    {
        '@context': 'https://schema.org',
        '@type': 'WebSite',
        name: communityName,
        alternateName: communityAlias || undefined,
        url: `${siteUrl}/`,
    },
]).replaceAll('<', '\\u003c');

// Content-hashed asset URLs: the hash names one exact build of the file, so the response can be
// served immutable for a year (see setStaticCacheHeaders) and a deploy re-fetches only what changed.
const assetHashes = new Map<string, string>();
const assetUrl = (relativePath: string): string => {
    const filePath = path.join(__dirname, '..', 'public', relativePath);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixed call sites below
    const bytes = fs.readFileSync(filePath);
    const hash = crypto.createHash('sha256').update(bytes).digest('base64url').slice(0, 10);
    assetHashes.set(filePath, hash);
    return `/${relativePath}?v=${hash}`;
};

// Token values, already fully escaped (or JSON-safe for structuredData). Substituted via a
// single function-replacer pass so replaceAll's '$' patterns ($$, $&, ...) in values can't
// mangle the output or re-inject the matched token.
const brandingTokens = new Map<string, string>([
    ['communityName', escapeHtml(communityName)],
    ['established', communityEstablished === undefined ? '' : String(communityEstablished)],
    ['discordLink', escapeHtml(discordLink)],
    ['siteUrl', escapeHtml(siteUrl)],
    ['metaTitle', escapeHtml(metaTitle)],
    ['metaDescription', escapeHtml(metaDescription)],
    ['steamLink', escapeHtml(steamLink)],
    ['twitchLink', escapeHtml(twitchLink)],
    ['githubLink', escapeHtml(githubLink)],
    ['statsLink', escapeHtml(statsLink)],
    ['bansLink', escapeHtml(bansLink)],
    ['statsDescription', escapeHtml(statsDescription)],
    ['bansDescription', escapeHtml(bansDescription)],
    // Section flag only: the Resources section and its nav links need at least one card.
    ['resources', statsLink || bansLink ? 'shown' : ''],
    ['heroTagline', escapeHtml(heroTagline)],
    ['aboutParagraph1', escapeHtml(aboutParagraph1)],
    ['aboutParagraph2', escapeHtml(aboutParagraph2)],
    ['serversHeading', escapeHtml(serversHeading)],
    ['aboutHeading', escapeHtml(aboutHeading)],
    ['globalReach', escapeHtml(globalReach)],
    // Section flag only: a heading with no copy under it is left out, nav links included.
    ['about', aboutParagraph1 || aboutParagraph2 || globalReach ? 'shown' : ''],
    ['ruleGroups', ruleGroups.map(ruleGroup).join('')],
    // Mode titles under Servers in the phone menu.
    ['menuModes', pageModes.map((mode) => escapeHtml(mode.title)).join(' · ')],
    ['joinHelp', joinHelp ? joinHelpMarkup(joinHelp) : ''],
    ['structuredData', structuredData],
    // Hashes are base64url over fixed filenames, so there is nothing to escape.
    ['themeInitJs', assetUrl('theme-init.js')],
    ['tailwindCss', assetUrl('tailwind.css')],
    ['commonJs', assetUrl('common.js')],
    ['scriptJs', assetUrl('script.js')],
    // Every name and address is in the page for crawlers and for when /api/status is down.
    ['serverGroups', serverGroups(pageModes, pageServers)],
    ['heroIndex', heroIndex(pageModes, pageServers)],
    ['heroArt', heroArtMarkup()],
    ['heroPreload', heroPreloadMarkup()],
    // Logo tokens are trusted HTML markup (not user text), so they are injected raw. logoPath is
    // one of three fixed internal filenames, so there is nothing to escape.
    ['logoContainerClass', logoPath ? 'has-logo' : 'bg-brand-500'],
    ['logoContainerInner', logoPath
        ? `<img src="${logoPath}" alt="">`
        : '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" aria-hidden="true" class="w-5 h-5"><use href="/icons.svg#icon-crosshair"/></svg>'],
]);

// {{#token}}...{{/token}} keeps its contents only when the token is non-empty. Sections are
// resolved before values are substituted, so a value can never open one; repeated for nesting.
const SECTION_RE = /\{\{#(\w+)\}\}([\s\S]*?)\{\{\/\1\}\}/g;
const renderBranding = (html: string): string => {
    let resolved = html;
    for (let previous = ''; resolved !== previous;) {
        previous = resolved;
        resolved = resolved.replace(SECTION_RE, (_match, token: string, inner: string) => (brandingTokens.get(token) ? inner : ''));
    }
    return resolved.replace(/\{\{(\w+)\}\}/g, (match, token: string) =>
        brandingTokens.get(token) ?? match
    );
};

const indexHtmlPath = path.join(__dirname, '..', 'public', 'index.html');
const notFoundHtmlPath = path.join(__dirname, '..', 'public', '404.html');
// robots.txt and sitemap.xml are plain-text/XML, not HTML, so the site origin is injected
// raw (a bare origin has no HTML-special chars, and HTML-escaping '&' would corrupt them).
const robotsTxtPath = path.join(__dirname, '..', 'public', 'robots.txt');
const sitemapXmlPath = path.join(__dirname, '..', 'public', 'sitemap.xml');
// Icons are authored one per file in public/icons/ and concatenated into a single sprite at
// startup: one cacheable request for every page instead of an inline copy per page. Each file is a
// standalone renderable SVG, so its root <svg> becomes the <symbol> and the id comes from the
// filename (public/icons/sun.svg -> #icon-sun).
const iconsDirectory = path.join(__dirname, '..', 'public', 'icons');
const buildIconSprite = (): string => {
    const symbols = fs.readdirSync(iconsDirectory)
        .filter((file) => file.endsWith('.svg'))
        .sort()
        .map((file) => {
            // eslint-disable-next-line security/detect-non-literal-fs-filename -- name comes from readdirSync over a fixed directory
            const svg = fs.readFileSync(path.join(iconsDirectory, file), 'utf-8');
            const root = /<svg\b([^>]*)>/.exec(svg);
            if (!root) {
                throw new Error(`icons/${file}: no <svg> root element`);
            }
            // Keep presentation attributes (viewBox, fill, stroke...); drop the ones a <symbol>
            // must not carry over from the standalone document.
            const attributes = root[1].replace(/\s(?:xmlns|id|class|width|height)="[^"]*"/g, '');
            const body = svg.slice(root.index + root[0].length, svg.lastIndexOf('</svg>'));
            return `<symbol id="icon-${path.basename(file, '.svg')}"${attributes}>${body}</symbol>`;
        });
    if (symbols.length === 0) {
        throw new Error('icons/: no .svg files found');
    }
    return `<svg xmlns="http://www.w3.org/2000/svg">${symbols.join('')}</svg>`;
};

let iconSprite: string;
let indexTemplate: string;
let notFoundTemplate: string;
let renderedIndexHtml = '';
let rendered404Html = '';
let renderedRobotsTxt: string;
let renderedSitemapXml: string;
try {
    iconSprite = buildIconSprite();
    indexTemplate = fs.readFileSync(indexHtmlPath, 'utf-8');
    notFoundTemplate = fs.readFileSync(notFoundHtmlPath, 'utf-8');
    renderedRobotsTxt = fs.readFileSync(robotsTxtPath, 'utf-8').replaceAll('{{siteUrl}}', () => siteUrl);
    renderedSitemapXml = fs.readFileSync(sitemapXmlPath, 'utf-8').replaceAll('{{siteUrl}}', () => siteUrl);
} catch (error) {
    logger.fatal({ err: error }, 'Failed to read HTML template or icon sprite');
    process.exit(1);
}

const app = express();
const PORT = Number(process.env.PORT) || 3000;

// Header naming where the real client IP arrives: CF-Connecting-IP behind Cloudflare, X-Real-IP or
// X-Forwarded-For behind a reverse proxy. Trusting it rests on the upstream that sets it being the
// only route to this app, which is the operator's call. Unset means the socket peer is used and no
// header can override it.
function resolveClientIpHeader(raw: string | undefined): string | null {
    const name = (raw ?? '').trim().toLowerCase();
    if (name === '') return null;
    if (!/^[\d!#$%&'*+.^_`|~a-z-]+$/.test(name)) {
        logger.warn({ header: name }, 'CLIENT_IP_HEADER is not a valid header name, ignoring it');
        return null;
    }
    return name;
}
const CLIENT_IP_HEADER = resolveClientIpHeader(process.env.CLIENT_IP_HEADER);
if (CLIENT_IP_HEADER) logger.info({ header: CLIENT_IP_HEADER }, 'Trusting client IP header');

// Single source of truth for the client IP used by the rate limiter. A
// forwarding chain is only trustworthy from the right: whatever precedes the last entry was supplied
// by the client, so read the last one and ignore the rest. Single-value headers are unaffected.
function getClientIp(req: express.Request): string | undefined {
    if (!CLIENT_IP_HEADER) return req.socket.remoteAddress;
    // eslint-disable-next-line security/detect-object-injection -- charset-validated header name
    const forwarded = (req.headers[CLIENT_IP_HEADER] ?? '').toString();
    const nearest = forwarded.slice(forwarded.lastIndexOf(',') + 1).trim();
    return net.isIP(nearest) ? nearest : req.socket.remoteAddress;
}

app.use(helmet({
    strictTransportSecurity: { maxAge: 31_536_000, includeSubDomains: false },
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'"],
            styleSrc: ["'self'"],
            fontSrc: ["'self'"],
            imgSrc: ["'self'"],
            frameSrc: ["'none'"],
            frameAncestors: ["'none'"],
            connectSrc: ["'self'"],
            baseUri: ["'self'"],
            formAction: ["'self'"],
            objectSrc: ["'none'"],
            upgradeInsecureRequests: [],
        },
    },
}));

app.use((req, res, next) => {
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    next();
});

// Restrict CORS to allowed origins instead of allowing all. /api only; a global mount would put
// `Vary: Origin` on every asset.
const allowedOrigins = process.env.ALLOWED_ORIGINS?.split(',').map(o => o.trim()) ?? ['http://localhost:3000'];
app.use('/api', cors({
    origin: allowedOrigins,
    methods: ['GET'],
    allowedHeaders: ['Content-Type'],
}));

// Enable gzip compression for all responses
app.use(compression());

// HTTP request logging with pino-http
app.use(pinoHttp({
    logger,
    customLogLevel: (req, res, error) => {
        if (res.statusCode >= 500 || error) return 'error';
        // Clients set the pace of 404s and 429s, so neither may write to the default log.
        if (res.statusCode === 404 || res.statusCode === 429) return 'debug';
        if (res.statusCode >= 400) return 'warn';
        return 'debug';
    },
    customAttributeKeys: { req: 'request', res: 'response', err: 'error', responseTime: 'responseTimeMs' },
}));

// Cache tiers for static assets
const STATIC_SHORT_MAX_AGE = 300; // 5 minutes
const STATIC_LONG_MAX_AGE = 86_400; // 1 day
const IMMUTABLE_MAX_AGE = 31_536_000; // 1 year
const LONG_CACHE_RE = /\.(?:woff2?|ttf|otf|eot|png|jpe?g|gif|webp|avif|ico|svg)$/i;
function setStaticCacheHeaders(res: express.Response, filePath: string): void {
    // Only this file's own hash pins the URL to its content; any other ?v= vouches for nothing.
    const hash = assetHashes.get(filePath);
    if (hash && res.req.query.v === hash) {
        res.setHeader('Cache-Control', `public, max-age=${String(IMMUTABLE_MAX_AGE)}, immutable`);
        return;
    }
    const maxAge = LONG_CACHE_RE.test(filePath) ? STATIC_LONG_MAX_AGE : STATIC_SHORT_MAX_AGE;
    res.setHeader('Cache-Control', `public, max-age=${String(maxAge)}`);
}

// Serve static files from user-assets first (takes precedence), then built-in public/
// This allows users to hot-load custom assets without rebuilding the Docker image
if (fs.existsSync(userAssetsPath)) {
    app.use(express.static(userAssetsPath, { setHeaders: setStaticCacheHeaders }));
    // Static ignores dot-dirs; mounting .well-known directly exposes it (e.g. security.txt, RFC 9116).
    app.use('/.well-known', express.static(path.join(userAssetsPath, '.well-known'), { setHeaders: setStaticCacheHeaders }));
}
// Serve the config-branded index for the root and direct requests. Registered after the
// user-assets mount (so a user-supplied index.html still wins) and before the public mount.
app.get(['/', '/index.html'], (req, res) => {
    res.set('Cache-Control', 'public, max-age=300');
    res.type('html').send(renderedIndexHtml);
});
// Shared icon sprite, referenced as /icons.svg#icon-<name> from both pages and the scripts.
app.get('/icons.svg', (req, res) => {
    res.set('Cache-Control', `public, max-age=${String(STATIC_LONG_MAX_AGE)}`);
    res.type('image/svg+xml').send(iconSprite);
});
// Serve the site-URL-branded robots.txt / sitemap.xml before the static mount so they win.
app.get('/robots.txt', (req, res) => {
    res.set('Cache-Control', 'public, max-age=86400');
    res.type('text/plain').send(renderedRobotsTxt);
});
app.get('/sitemap.xml', (req, res) => {
    res.set('Cache-Control', 'public, max-age=86400');
    res.type('application/xml').send(renderedSitemapXml);
});

app.use(express.static(path.join(__dirname, '..', 'public'), { setHeaders: setStaticCacheHeaders }));

// In-memory status cache, 60 s TTL, keyed per server so one unreachable server never delays
// the others. inFlight is the single-flight guard: one query per server id at a time.
const CACHE_TTL_MS = 60_000;
// Expired entries are served while they refresh, up to this long past expiry; older ones come
// back as 'pending'. A lone visitor's 60 s poll often lands a full TTL past expiry, hence two.
const MAX_STALE_MS = 2 * CACHE_TTL_MS;
// A server that just failed is re-checked on this shorter interval instead of the full TTL.
const FAILURE_RETRY_MS = 10_000;
// Consecutive failed queries before a previously-online server is published as offline.
const OFFLINE_STRIKES = 2;
// Backstop for a query that never settles, well above GameDig's own give-up time.
const QUERY_WATCHDOG_MS = 30_000;
const statusCache = new Map<string, { data: ServerStatusData; expires: number }>();
const inFlight = new Map<string, Promise<void>>();
const failures = new Map<string, number>();

// Server status response type
interface ServerStatusData {
    id: string;
    name?: string;
    map: string;
    players: number;
    maxplayers: number;
    ping: number | undefined;
    status: 'online' | 'offline' | 'pending';
    host?: string;
    port?: number;
}

// Global rate limiter for all /api/* endpoints
const apiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 1200, // 80 req/min per IP. Cache hits are sub-millisecond; the expensive path (a GameDig
    // refresh) is capped by the cache TTL regardless, so this only needs to stop one IP hogging the
    // event loop while leaving room for many tabs behind a shared/CGNAT address.
    message: { success: false, message: 'Too many requests, please try again later' },
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => ipKeyGenerator(getClientIp(req) ?? 'unknown'),
});

// Apply global rate limiter to all /api/* routes
app.use('/api', apiLimiter);

// Placeholder entry, shared by the offline and not-yet-queried cases.
const blankStatus = (server: ServerConfig, status: 'offline' | 'pending'): ServerStatusData => ({
    id: server.id,
    name: server.name ?? server.id,
    map: 'N/A',
    players: 0,
    maxplayers: 0,
    ping: undefined,
    status,
    host: server.host,
    port: server.port,
});

// GameDig reports every network failure as "Failed all N attempts" and keeps each attempt's own
// error only in the stack, so add the last one: a timeout and a DNS failure then log differently.
const queryFailureReason = (error: unknown): string => {
    if (!(error instanceof Error)) { return String(error); }
    const lastAttempt = [...(error.stack ?? '').matchAll(/^Attempt #.*\n(.*)$/gm)].at(-1)?.[1]?.replace(/^\w*Error: /, '');
    return lastAttempt ? `${error.message} (last attempt: ${lastAttempt})` : error.message;
};

// Query one server. Never rejects; null means the query failed.
const queryServer = async (server: ServerConfig): Promise<ServerStatusData | null> => {
    try {
        const state = await GameDig.query({
            type: server.type,
            host: server.host,
            port: server.port,
            // An attempt is 2 datagrams costing 2x socketTimeout, and maxRetries below 2 never
            // retries, so 1 lost packet used to mean a false OFFLINE. Measured p99 is 130 ms.
            maxRetries: 2,
            socketTimeout: 1000,
            // GameDig keys its port cache without the host, so same-port servers would share an entry.
            portCache: false,
        });

        logger.debug({ serverId: server.id, map: state.map, players: state.players.length, ping: state.ping }, `Server ${server.id} queried successfully`);

        return {
            id: server.id,
            name: state.name || (server.name ?? server.id),
            map: state.map || 'N/A',
            players: state.players.length,
            maxplayers: state.maxplayers,
            ping: state.ping,
            status: 'online' as const,
            host: server.host,
            port: server.port,
        };
    } catch (error) {
        logger.warn({ serverId: server.id, host: server.host, port: server.port, reason: queryFailureReason(error) }, `Server ${server.id} query failed`);
        return null;
    }
};

// GameDig should always settle, but a query that never did would hold this server's inFlight
// slot forever and freeze its card at the last known value.
const withWatchdog = async (query: Promise<ServerStatusData | null>): Promise<ServerStatusData | null> => {
    let timer: NodeJS.Timeout | undefined;
    const watchdog = new Promise<null>((resolve) => {
        timer = setTimeout(() => { resolve(null); }, QUERY_WATCHDOG_MS);
    });
    try {
        return await Promise.race([query, watchdog]);
    } finally {
        clearTimeout(timer);
    }
};

// One failed query is usually transient (a lost packet burst, a brief A2S rate limit, a map
// change), so hold the last good data and re-check sooner. Offline is only published once a
// server has failed OFFLINE_STRIKES times in a row, or has no good data recent enough to serve.
const recordFailure = (server: ServerConfig): void => {
    const strikes = (failures.get(server.id) ?? 0) + 1;
    failures.set(server.id, strikes);

    const previous = statusCache.get(server.id);
    if (strikes < OFFLINE_STRIKES && previous?.data.status === 'online' && previous.expires > Date.now() - MAX_STALE_MS) {
        logger.debug({ serverId: server.id, strikes }, `Server ${server.id} query failed, holding last known state`);
        statusCache.set(server.id, { data: previous.data, expires: Date.now() + FAILURE_RETRY_MS });
        return;
    }
    statusCache.set(server.id, { data: blankStatus(server, 'offline'), expires: Date.now() + CACHE_TTL_MS });
};

// Fire off a refresh nobody waits for. Requests are served from the cache, so a slow server
// costs nothing but its own staleness.
const refreshServer = (server: ServerConfig): void => {
    if (inFlight.has(server.id)) { return; }
    const query = (async () => {
        try {
            const data = await withWatchdog(queryServer(server));
            if (data) {
                failures.delete(server.id);
                statusCache.set(server.id, { data, expires: Date.now() + CACHE_TTL_MS });
            } else {
                recordFailure(server);
            }
        } catch (error: unknown) {
            logger.error({ err: error, serverId: server.id }, `Server ${server.id} refresh failed`);
            recordFailure(server);
        } finally {
            inFlight.delete(server.id);
        }
    })();
    inFlight.set(server.id, query);
};

// Live counts for the Discord card and nav CTA, from Discord's public invite endpoint. They are
// requested from env alone, on a timer, so nothing a client sends can shape or trigger it.
const DISCORD_API_URL = (process.env.DISCORD_API_URL ?? '').trim() || 'https://discord.com/api/v10';
const DISCORD_REFRESH_MS = 10 * 60_000;
// Counts older than this are withheld, and the page falls back to its static copy.
const DISCORD_MAX_STALE_MS = 60 * 60_000;

let discordCounts: { data: DiscordCounts; fetchedAt: number } | null = null;

function resolveDiscordInviteCode(link: string): string | null {
    try {
        const url = new URL(link);
        const host = url.hostname.replace(/^www\./, '');
        const [first, second] = url.pathname.split('/').filter(Boolean);
        const code = host === 'discord.gg' ? first : (host === 'discord.com' && first === 'invite' ? second : undefined);
        return code && /^[\w-]+$/.test(code) ? code : null;
    } catch {
        return null;
    }
}

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

// Never rejects. Only the two validated integers are kept; the rest of Discord's reply is dropped.
const refreshDiscordCounts = async (inviteCode: string): Promise<void> => {
    try {
        const response = await fetch(`${DISCORD_API_URL}/invites/${inviteCode}?with_counts=true`, {
            signal: AbortSignal.timeout(5000),
            redirect: 'error',
        });
        if (!response.ok) throw new Error(`Discord responded ${String(response.status)}`);
        const body = await response.json() as { approximate_presence_count?: unknown; approximate_member_count?: unknown } | null;
        const online = body?.approximate_presence_count;
        const members = body?.approximate_member_count;
        if (!isCount(online) || !isCount(members)) throw new Error('Discord reply has no usable counts');
        discordCounts = { data: { online, members }, fetchedAt: Date.now() };
    } catch (error) {
        logger.warn({ reason: error instanceof Error ? error.message : String(error) }, 'Discord counts refresh failed');
    }
};

const currentDiscordCounts = (): DiscordCounts | null =>
    discordCounts && discordCounts.fetchedAt > Date.now() - DISCORD_MAX_STALE_MS ? discordCounts.data : null;

// The pages carry the counts, so they are rendered again whenever the counts may have changed.
const renderPages = (): void => {
    const counts = currentDiscordCounts();
    brandingTokens.set('discordHeading', escapeHtml(discordHeading(counts)));
    brandingTokens.set('discordLine', escapeHtml(discordLine(counts)));
    brandingTokens.set('discordMembers', counts ? compactCount(counts.members) : '');
    brandingTokens.set('discordCountsMissing', counts ? '' : 'yes');
    renderedIndexHtml = renderBranding(indexTemplate);
    rendered404Html = renderBranding(notFoundTemplate);
};
renderPages();

const discordInviteCode = resolveDiscordInviteCode(discordLink);
if (discordInviteCode) {
    const refresh = async (): Promise<void> => {
        try {
            await refreshDiscordCounts(discordInviteCode);
        } finally {
            renderPages();
        }
    };
    void refresh();
    setInterval(() => { void refresh(); }, DISCORD_REFRESH_MS).unref();
}

// API Route for server status. Never blocks on a query: expired entries are served stale
// while they refresh, and entries with no recent result come back as 'pending' for the client
// to poll for. One unreachable server therefore cannot hold up the whole grid.
app.get('/api/status', (req, res) => {
    try {
        const now = Date.now();
        let pending = 0;

        const data = config.servers.map((server: ServerConfig): ServerStatusData => {
            const hit = statusCache.get(server.id);
            if (!hit || hit.expires <= now) { refreshServer(server); }
            if (hit && hit.expires > now - MAX_STALE_MS) { return hit.data; }

            pending++;
            return blankStatus(server, 'pending');
        });

        logger.debug({ serverCount: data.length, pending }, 'Server status served');
        // A pending payload is worthless in a minute, so keep proxies from pinning it.
        res.set('Cache-Control', pending > 0 ? 'no-store' : 'public, max-age=60, s-maxage=60');
        return res.json({ success: true, fromCache: pending === 0, pending, data, discord: currentDiscordCounts() });
    } catch (error) {
        logger.error({ err: error }, 'Server status error');
        // Use 'message' property instead of 'error' for API clarity
        return res.status(500).json({ success: false, message: 'Failed to fetch server status' });
    }
});

// Health check endpoint — restricted to localhost only
app.get('/health', (req, res) => {
    // The raw socket peer, never req.ip or a forwarded header: no proxy setting can open this up.
    const peer = req.socket.remoteAddress;
    if (peer !== '127.0.0.1' && peer !== '::1' && peer !== '::ffff:127.0.0.1') {
        return res.status(403).json({ success: false, message: 'Forbidden' });
    }
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// 404 handler: serve the branded HTML page to browsers, JSON to API/non-HTML clients
app.use((req, res) => {
    res.status(404);
    if (req.path.startsWith('/api/') || !req.accepts('html')) {
        res.json({ success: false, message: 'Not found' });
    } else {
        res.type('html').send(rendered404Html);
    }
});

// Express error handling middleware (4-argument signature)
app.use((error: Error, req: express.Request, res: express.Response, next: express.NextFunction) => {
    logger.error({ err: error }, 'Server error');
    if (!res.headersSent) {
        res.status(500).json({ success: false, message: 'Internal server error' });
    } else {
        next(error);
    }
});

const server = app.listen(PORT, '0.0.0.0', () => {
    logger.info({ port: PORT, pid: process.pid, env: process.env.NODE_ENV ?? 'development' }, "Sneak's Community Website running");

    // Signal readiness for process managers that support it (e.g., PM2 cluster mode)
    if (process.send) {
        process.send('ready');
    }
});

// Graceful shutdown: on docker stop / redeploy, stop accepting new connections and
// let in-flight requests (e.g. an active GameDig batch) finish before exiting.
let shuttingDown = false;
const shutdown = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Received shutdown signal, closing server');

    // Force-exit safety net below Docker's default 10s stop grace period, so a hung
    // keep-alive connection can't wedge server.close() and trigger SIGKILL instead.
    const forceExit = setTimeout(() => {
        logger.error('Shutdown timed out, forcing exit');
        process.exit(1);
    }, 8000);
    forceExit.unref();

    server.close((error) => {
        if (error) {
            logger.error({ err: error }, 'Error during server shutdown');
            process.exit(1);
        }
        logger.info('Server closed cleanly');
        process.exit(0);
    });

    // Close idle keep-alive sockets so shutdown doesn't wait on the force-exit timer.
    server.closeIdleConnections();
};

process.on('SIGTERM', () => { shutdown('SIGTERM'); });
process.on('SIGINT', () => { shutdown('SIGINT'); });
