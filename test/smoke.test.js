// Boots dist/index.js on a free port against a throwaway config and exercises every route.
// Requires npm run build first.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';

const root = path.join(import.meta.dirname, '..');
const COMMUNITY_NAME = 'Smoke Test Community';
// Loopback with nothing listening: no DNS, no live server. Costs GameDig's ~4s give-up time.
const TEST_CONFIG = {
    serversHeading: 'Smoke & Servers',
    joinHelp: { text: 'Install <the game>', link: { label: 'Get it', url: 'https://example.com/?a=1&b=2' } },
    modes: [
        { id: 'smoke-featured', icon: 'no-such-icon', title: 'Surf & Turf', description: 'Fast <b>maps</b>' },
        { id: 'smoke-plain', title: 'Retakes', description: 'Plain' },
    ],
    ruleGroups: [
        { icon: 'shield', title: 'Be <i>nice</i>', rules: [{ title: 'One', description: 'First & foremost' }, { title: 'Two', description: 'Second' }] },
        { icon: 'no-such-icon', title: 'Ignored icon', rules: [{ title: 'Only', description: 'Alone' }] },
    ],
    servers: [
        { id: 'smoke_test', host: '127.0.0.1', port: 1, type: 'csgo', name: 'Smoke & Test <Server>', mode: 'smoke-featured' },
        { id: 'smoke_unnamed', host: '127.0.0.1', port: 2, type: 'csgo', mode: 'smoke-plain' },
        { id: 'smoke_numeric', host: '127.0.0.1', port: 3, type: 'csgo', name: 2024 },
    ],
};

// Stands in for Discord's invite endpoint. The extra field is the kind of detail that must stay server-side.
const DISCORD_REPLY = { approximate_presence_count: 312, approximate_member_count: 4120, guild: { id: 'not-for-clients' } };
const discordRequests = [];
const discordStub = http.createServer((req, res) => {
    discordRequests.push(req.url);
    res.setHeader('Content-Type', 'application/json');
    if (req.url.startsWith('/invites/failing')) {
        res.statusCode = 500;
        res.end('{}');
        return;
    }
    res.end(JSON.stringify(DISCORD_REPLY));
});

// Stands in for Umami under a BASE_PATH, replying with headers the proxy must not pass on. Anything but the
// proxied endpoints answers 500, so a stray forward shows; an event's url picks a hostile reply.
const UMAMI_ID = '0b7c2a8e-4f1d-4c3b-9a6e-2d5f8c1b7e40';
const umamiRequests = [];
// Replies to '/upstream-hang' events, left open until a test answers them.
const umamiHeld = [];
let umamiConfigReply = { status: 200, type: 'application/json' };
const umamiStub = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => { chunks.push(chunk); });
    req.on('end', () => {
        umamiRequests.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
        if (req.method === 'POST' && req.url === '/base/api/send') {
            let url = '';
            try { url = new URL(JSON.parse(Buffer.concat(chunks).toString()).payload.url, 'http://stub').pathname; } catch { /* no page address */ }
            res.setHeader('Content-Type', url.startsWith('/upstream-') ? 'text/html; charset=utf-8' : 'application/json');
            res.setHeader('Cache-Control', 'public, max-age=999999');
            res.setHeader('Set-Cookie', 'umami=1');
            if (url === '/upstream-hang') { umamiHeld.push(res); return; }
            if (url === '/upstream-500') { res.statusCode = 500; res.end('<h1>boom</h1>'); return; }
            if (url === '/upstream-400') { res.statusCode = 400; res.end('<h1>bad</h1>'); return; }
            if (url === '/upstream-redirect') { res.writeHead(307, { Location: '/base/followed' }); res.end(); return; }
            if (url === '/upstream-drip') {
                res.setHeader('Content-Type', 'application/json');
                for (let byte = 0; byte < 60_000; byte++) { res.write('1'); }
                res.end();
                return;
            }
            if (url === '/upstream-huge') { res.setHeader('Content-Type', 'application/json'); res.end('x'.repeat(3 * 1024 * 1024)); return; }
            res.end(JSON.stringify({ cache: 'stub-token' }));
            return;
        }
        if ((req.method === 'GET' && req.url === `/base/api/websites/${UMAMI_ID}/recorder`) || (req.method === 'POST' && req.url === '/base/api/record')) {
            res.statusCode = umamiConfigReply.status;
            res.setHeader('Content-Type', umamiConfigReply.type);
            res.end(JSON.stringify({ enabled: false }));
            return;
        }
        res.statusCode = 500;
        res.end();
    });
});

// A second boot with one mode and no images, whose Discord invite always fails.
const PLAIN_CONFIG = {
    modes: [{ id: 'plain', title: 'Plain Mode', description: 'd' }],
    servers: [{ id: 'plain_one', host: '127.0.0.1', port: 4, type: 'csgo', mode: 'plain' }],
};

// The featured mode's image. Written for the run only, never over an operator's file.
const featuredImage = path.join(root, 'user-assets', 'modes', 'smoke-featured.svg');
const heroImage = path.join(root, 'user-assets', 'hero.svg');
const createdPaths = [];
const writeIfAbsent = (file, content) => {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixed paths under user-assets/
    if (fs.existsSync(file)) { return; }
    const directory = path.dirname(file);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixed paths under user-assets/
    if (!fs.existsSync(directory)) {
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixed paths under user-assets/
        fs.mkdirSync(directory, { recursive: true });
        createdPaths.push(directory);
    }
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixed paths under user-assets/
    fs.writeFileSync(file, content);
    createdPaths.push(file);
};

let main;
let plain;
let tracked;
let trackedEnv;
let everyLink;
let childEnv;
let base;
let plainBase;
let temporaryDirectory;

// Boots a second server with `env` and resolves once it exits; startup checks exit before listening.
const startup = (env) => new Promise((resolve) => {
    const proc = spawn(process.execPath, ['dist/index.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    proc.stdout.on('data', (chunk) => { log += chunk; });
    proc.stderr.on('data', (chunk) => { log += chunk; });
    const timer = setTimeout(() => { proc.kill('SIGKILL'); }, 10_000);
    proc.on('exit', (code) => { clearTimeout(timer); resolve({ code, log }); });
});

const freePort = () => new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
        const { port } = probe.address();
        probe.close(() => { resolve(port); });
    });
});

// Boots dist/index.js with `env` and `config`, resolving once /health answers.
const serve = async (env, config) => {
    const configPath = path.join(temporaryDirectory, `serve-${String(Date.now())}-${String(Math.random()).slice(2)}.json`);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- own temp dir
    fs.writeFileSync(configPath, JSON.stringify(config));
    const port = await freePort();
    const url = `http://127.0.0.1:${String(port)}`;
    const proc = spawn(process.execPath, ['dist/index.js'], { cwd: root, env: { ...env, PORT: String(port), CONFIG_PATH: configPath }, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    proc.stdout.on('data', (chunk) => { log += chunk; });
    proc.stderr.on('data', (chunk) => { log += chunk; });
    let exited = false;
    proc.on('exit', (code) => { exited = true; log += `\n[server exited early with code ${String(code)}]`; });

    // Poll rather than assume a fixed startup delay.
    const deadline = Date.now() + 20_000;
    for (;;) {
        assert.ok(!exited, `server did not stay up:\n${log}`);
        try {
            const res = await fetch(`${url}/health`);
            if (res.ok) { break; }
        } catch { /* not listening yet */ }
        assert.ok(Date.now() < deadline, `server did not become ready in 20s:\n${log}`);
        await new Promise((resolve) => setTimeout(resolve, 100));
    }

    const stop = async () => {
        if (proc.exitCode !== null || proc.signalCode !== null) { return; }
        const done = new Promise((resolve) => proc.once('exit', resolve));
        proc.kill('SIGTERM');
        const timer = setTimeout(() => { proc.kill('SIGKILL'); }, 10_000);
        await done;
        clearTimeout(timer);
    };
    return { base: url, stop, log: () => log };
};

before(async () => {
    temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'snksrv-smoke-'));
    const testSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 5"><rect width="8" height="5"/></svg>';
    writeIfAbsent(featuredImage, testSvg);
    writeIfAbsent(heroImage, testSvg);

    await new Promise((resolve) => { discordStub.listen(0, '127.0.0.1', resolve); });
    const discordApiUrl = `http://127.0.0.1:${String(discordStub.address().port)}`;

    const configPath = path.join(temporaryDirectory, 'config.json');
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- own temp dir
    fs.writeFileSync(configPath, JSON.stringify(TEST_CONFIG));
    childEnv = {
        ...process.env,
        CONFIG_PATH: configPath,
        COMMUNITY_NAME,
        COMMUNITY_ALIAS: 'smokey',
        COMMUNITY_ESTABLISHED: '2015',
        STEAM_LINK: 'https://steamcommunity.com/groups/smoke',
        // Unset on purpose: each of these must leave its markup out of the page.
        TWITCH_LINK: '',
        GITHUB_LINK: '',
        STATS_LINK: '',
        BANS_LINK: '',
        META_TITLE: '',
        META_DESCRIPTION: '',
        HERO_TAGLINE: '',
        CLIENT_IP_HEADER: '',
        ABOUT_PARAGRAPH_1: '',
        ABOUT_PARAGRAPH_2: '',
        SITE_URL: 'https://smoke.example',
        LOG_LEVEL: 'warn',
        NODE_ENV: 'production',
        DISCORD_LINK: 'https://discord.gg/smoketest',
        DISCORD_API_URL: discordApiUrl,
    };
    main = await serve(childEnv, TEST_CONFIG);
    base = main.base;
    plain = await serve({ ...childEnv, DISCORD_LINK: 'https://discord.gg/failing' }, PLAIN_CONFIG);
    plainBase = plain.base;

    await new Promise((resolve) => { umamiStub.listen(0, '127.0.0.1', resolve); });
    const umamiUrl = `http://127.0.0.1:${String(umamiStub.address().port)}/base/`;
    // No Discord link: the shared stub's request log belongs to the Discord test.
    trackedEnv = { ...childEnv, DISCORD_LINK: '', CLIENT_IP_HEADER: 'X-Forwarded-For', UMAMI_URL: umamiUrl, UMAMI_WEBSITE_ID: UMAMI_ID, UMAMI_RECORDER: 'true' };
    tracked = await serve(trackedEnv, TEST_CONFIG);
    // Every optional link, and a server id that needs escaping.
    const odd = { id: 'odd "&\'<id>', host: '127.0.0.1', port: 9, type: 'csgo', mode: 'smoke-plain' };
    everyLink = await serve({ ...trackedEnv, DISCORD_LINK: 'https://example.com/chat', TWITCH_LINK: 'https://twitch.tv/x', GITHUB_LINK: 'https://github.com/x', STATS_LINK: '/stats', BANS_LINK: '/bans', ABOUT_PARAGRAPH_1: 'About' }, { ...TEST_CONFIG, servers: [...TEST_CONFIG.servers, odd] });
});

after(async () => {
    await Promise.all([main?.stop(), plain?.stop(), tracked?.stop(), everyLink?.stop()]);
    if (temporaryDirectory) {
        fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
    for (const created of createdPaths.toReversed()) {
        fs.rmSync(created, { recursive: true, force: true });
    }
    discordStub.closeAllConnections();
    discordStub.close();
    umamiStub.closeAllConnections();
    umamiStub.close();
});

test('GET / serves the branded page with every token substituted', async () => {
    const res = await fetch(`${base}/`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/html/);
    const body = await res.text();
    assert.ok(body.includes(COMMUNITY_NAME), 'COMMUNITY_NAME was not injected into the page');
    assert.equal(body.includes('{{'), false, 'page still contains an unsubstituted {{token}}');
    // Rows are rendered whole on the server, so nothing below them moves when data lands.
    assert.equal([...body.matchAll(/class="server-row"/g)].length, TEST_CONFIG.servers.length, 'row count does not match configured servers');
    assert.equal(body.includes('animate-pulse'), false, 'pending rows must not pulse: nothing loops');
});

test('GET /icons.svg serves the sprite built from public/icons/', async () => {
    const res = await fetch(`${base}/icons.svg`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /image\/svg\+xml/);
    const body = await res.text();
    const symbols = [...body.matchAll(/<symbol id="icon-[a-z0-9-]+"/g)].length;
    const files = fs.readdirSync(path.join(root, 'public', 'icons')).filter((f) => f.endsWith('.svg')).length;
    assert.equal(symbols, files, 'sprite symbol count does not match public/icons/');

    // Pages link one hashed sprite URL, so new icons reach visitors without a cache purge.
    for (const page of ['/', '/missing-page']) {
        const html = await (await fetch(`${base}${page}`)).text();
        const urls = new Set([...html.matchAll(/href="(\/icons\.svg[^"#]*)#/g)].map((m) => m[1]));
        assert.equal(urls.size, 1, `${page} links ${String(urls.size)} sprite URLs`);
        const [url] = urls;
        assert.match(url, /^\/icons\.svg\?v=[\w-]+$/, `${page} links an unhashed sprite`);
        assert.match((await fetch(`${base}${url}`)).headers.get('cache-control'), /max-age=31536000, immutable/);
    }
    assert.equal(res.headers.get('cache-control'), 'public, max-age=300', 'the bare sprite URL must stay short-lived');
});

test('hashed asset URLs are served immutable, bare ones are not', async () => {
    const body = await (await fetch(`${base}/`)).text();
    const hashed = [...body.matchAll(/(?:src|href)="(\/[^"]+\?v=[\w-]+)"/g)].map((m) => m[1]);
    // theme-init.js, tailwind.css, common.js, script.js
    assert.equal(hashed.length, 4, `expected 4 hashed asset URLs, got ${String(hashed.length)}`);

    for (const url of hashed) {
        const res = await fetch(`${base}${url}`);
        assert.equal(res.status, 200, `${url} did not resolve`);
        assert.match(res.headers.get('cache-control'), /max-age=31536000, immutable/, `${url} is not immutable`);
    }

    // Without the hash the URL still means "whatever the current build is", so it must stay short.
    const bare = await fetch(`${base}/tailwind.css`);
    assert.equal(bare.status, 200);
    assert.equal(bare.headers.get('cache-control'), 'public, max-age=300');

    // A made-up hash vouches for nothing, so it must not pin the current file for a year.
    const wrong = await fetch(`${base}/tailwind.css?v=wrong`);
    assert.equal(wrong.status, 200);
    assert.equal(wrong.headers.get('cache-control'), 'public, max-age=300');
});

test('the page ships no animation library or decorative layers', async () => {
    const body = await (await fetch(`${base}/`)).text();
    assert.equal(/lib\/motion/.test(body), false, 'the page still loads the animation library');
    assert.equal(/class="[^"]*\b(glow|grain|bg-grid|aurora|ambient|seam-top|seam-bottom|reveal|btn-glow)\b/.test(body), false, 'a decorative layer is still in the page');
    assert.equal((await fetch(`${base}/lib/motion.js`)).status, 404, 'the animation library is still served');
});

test('GET /api/status answers without waiting for an unreachable server', async () => {
    const started = Date.now();
    const res = await fetch(`${base}/api/status`);
    const elapsed = Date.now() - started;
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /application\/json/);
    // The configured server is a dead port, so a blocking implementation would sit on
    // GameDig's ~4s give-up time here.
    assert.ok(elapsed < 2000, `status took ${String(elapsed)}ms; it must not block on the query`);

    const body = await res.json();
    assert.equal(body.success, true);
    assert.ok(Array.isArray(body.data), 'data is not an array');
    assert.equal(body.data.length, TEST_CONFIG.servers.length);
    assert.equal(body.pending, TEST_CONFIG.servers.length, 'unresolved servers should report as pending');
    assert.equal(body.data[0].status, 'pending');
    assert.match(res.headers.get('cache-control'), /no-store/, 'a pending payload must not be cacheable');
});

test('GET /api/status settles to offline and is then served from cache', async () => {
    const deadline = Date.now() + 20_000;
    let res;
    let body;
    for (;;) {
        res = await fetch(`${base}/api/status`);
        body = await res.json();
        if (body.pending === 0) { break; }
        assert.ok(Date.now() < deadline, 'status never settled within 20s');
        await new Promise((resolve) => setTimeout(resolve, 250));
    }

    const [server] = body.data;
    // What public/script.js renders; `ping` is absent when offline.
    for (const key of ['id', 'name', 'map', 'players', 'bots', 'maxplayers', 'status', 'host', 'port']) {
        assert.ok(Object.hasOwn(server, key), `payload entry is missing "${key}"`);
    }
    assert.equal(server.id, 'smoke_test');
    // Must degrade to offline, not throw or stay pending.
    assert.equal(server.status, 'offline');
    assert.equal(body.fromCache, true);
    assert.match(res.headers.get('cache-control'), /max-age=60/);
});

test('a failed query logs why it failed, down to the last attempt', async () => {
    // Written as the entry turns offline above, but the log line can trail the HTTP response.
    const reason = /"reason":"Failed all \d+ attempts \(last attempt: [^"]+\)"/;
    const deadline = Date.now() + 5000;
    while (!reason.test(main.log())) {
        assert.ok(Date.now() < deadline, `no query failure reason logged:\n${main.log()}`);
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
});

// RateLimit-Remaining is per limiter key, so a drop of one means both requests shared an address.
test('the rate limiter keys on the last forwarded address, and only when CLIENT_IP_HEADER is set', async () => {
    const remaining = async (target, forwardedFor) => {
        const res = await fetch(`${target}/api/status`, { headers: { 'X-Forwarded-For': forwardedFor } });
        return Number(res.headers.get('ratelimit-remaining'));
    };

    const unset = await remaining(base, '5.5.5.5');
    assert.equal(await remaining(base, '6.6.6.6'), unset - 1, 'the header was trusted without CLIENT_IP_HEADER');

    // No Discord link: the shared stub's request log belongs to the Discord test.
    const custom = await serve({ ...childEnv, CLIENT_IP_HEADER: 'X-Forwarded-For', DISCORD_LINK: '' }, TEST_CONFIG);
    try {
        const first = await remaining(custom.base, '1.1.1.1, 2.2.2.2');
        assert.ok(Number.isInteger(first) && first > 0, 'no RateLimit-Remaining header');
        assert.equal(await remaining(custom.base, '9.9.9.9, 2.2.2.2'), first - 1, 'a client-supplied entry changed the key');
        assert.equal(await remaining(custom.base, '2.2.2.2, 3.3.3.3'), first, 'the last entry is not the key');
        // Not an address: the socket address is the key, never the raw string.
        const fallback = await remaining(custom.base, 'not-an-ip');
        assert.equal(await remaining(custom.base, 'also-not-an-ip'), fallback - 1, 'an invalid header was used as the key');
    } finally {
        await custom.stop();
    }
});

test('unknown paths 404 as HTML for browsers and JSON for the API', async () => {
    const html = await fetch(`${base}/nope`, { headers: { Accept: 'text/html' } });
    assert.equal(html.status, 404);
    assert.match(html.headers.get('content-type'), /text\/html/);
    const notFound = await html.text();
    assert.ok(notFound.includes(COMMUNITY_NAME), '404 page is not the branded one');
    assert.ok(notFound.includes('href="/#servers"'), '404 page lost its way back to the servers');
    assert.ok(notFound.includes('data-theme-toggle'), '404 page has no theme toggle');

    const json = await fetch(`${base}/api/nope`);
    assert.equal(json.status, 404);
    assert.match(json.headers.get('content-type'), /application\/json/);
    assert.equal((await json.json()).success, false);
});

test('Discord counts reach clients as two numbers, fetched on the server\'s own schedule', async () => {
    const deadline = Date.now() + 5000;
    let body;
    for (;;) {
        body = await (await fetch(`${base}/api/status`)).json();
        if (body.discord) { break; }
        assert.ok(Date.now() < deadline, 'Discord counts never appeared in /api/status');
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    // Exact shape: nothing else from Discord's reply may leak through.
    assert.deepEqual(body.discord, { online: 312, members: 4120 });
    // Every test above hit the API, yet Discord was asked once: requests cannot trigger a fetch.
    assert.deepEqual(discordRequests.filter((url) => url.includes('smoketest')), ['/invites/smoketest?with_counts=true']);
});

test('the nav links only to sections that render', async () => {
    const body = await (await fetch(`${base}/`)).text();
    assert.equal(body.includes('href="#community"'), false, 'the nav still links to the community section');
    // Servers and Rules: the test config has rules but no About copy or resource links.
    assert.equal([...body.matchAll(/class="nav-link/g)].length, 2, 'nav links do not match the rendered sections');
    assert.equal([...body.matchAll(/data-theme-toggle/g)].length, 2, 'expected a desktop and a menu theme toggle');
});

test('Discord counts are in the page itself', async () => {
    const deadline = Date.now() + 5000;
    let body;
    for (;;) {
        body = await (await fetch(`${base}/`)).text();
        if (body.includes('312 people are in Discord right now.')) { break; }
        assert.ok(Date.now() < deadline, 'the page never carried the Discord counts');
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(body.includes('4,120 members. Find a squad, hang out, and jump into the action.'), 'the band line lacks the member count');
    assert.ok(body.includes('<span class="chip-count">4.1K</span>'), 'the member chip lacks its count');
    assert.equal(body.includes('data-discord-members hidden'), false, 'a member chip is hidden despite counts');
    assert.ok(body.includes('id="link-steam-band"'), 'the band lost its Steam link');
    assert.equal(body.includes('id="community"'), false, 'the community section is still in the page');
    assert.equal(body.includes('Hundreds of members online'), false, 'the page still makes a size claim');

    const plainBody = await (await fetch(`${plainBase}/`)).text();
    assert.ok(plainBody.includes('Join us on Discord.'), 'no neutral heading without counts');
    assert.ok(plainBody.includes('>Find a squad, hang out, and jump into the action.<'), 'the band line without counts is wrong');
    const chips = [...plainBody.matchAll(/data-discord-members(.{7})/g)].map((m) => m[1]);
    assert.ok(chips.length > 0 && chips.every((after) => after === ' hidden'), 'member chips must be hidden without counts');
});

test('GET /health answers on loopback', async () => {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).status, 'ok');
});

test('the shipped example config is loadable', () => {
    const example = JSON.parse(fs.readFileSync(path.join(root, 'config', 'config.json.example'), 'utf-8'));
    assert.ok(Array.isArray(example.servers) && example.servers.length > 0, 'example config has no servers');
    for (const { icon } of [...example.modes ?? [], ...example.ruleGroups ?? []]) {
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- icon names from the shipped example
        assert.ok(icon === undefined || fs.existsSync(path.join(root, 'public', 'icons', `${icon}.svg`)), `example icon "${icon}" does not exist`);
    }
    const modeIds = (example.modes ?? []).map((mode) => mode.id);
    for (const id of modeIds) { assert.match(id, /^[a-z0-9-]+$/, `example mode id "${id}" is not lowercase letters, digits and hyphens`); }
    assert.equal(new Set(modeIds).size, modeIds.length, 'example mode ids are not unique');
    for (const server of example.servers) {
        assert.ok(server.mode === undefined || modeIds.includes(server.mode), `example server "${server.id}" names an unknown mode`);
        assert.ok(server.id && server.host && server.type, 'example server entry is missing a required field');
        assert.ok(Number.isInteger(server.port) && server.port > 0 && server.port < 65_536, 'example server port is invalid');
    }
});

test('unset copy is left out and the title falls back to the community name', async () => {
    const body = await (await fetch(`${base}/`)).text();
    assert.ok(body.includes(`<title>${COMMUNITY_NAME}</title>`), 'title should fall back to the community name');
    assert.ok(body.includes(`<meta property="og:title" content="${COMMUNITY_NAME}">`), 'og:title differs from the title');
    for (const tag of ['name="description"', 'og:description', 'twitter:description']) {
        assert.equal(body.includes(tag), false, `${tag} should be left out without META_DESCRIPTION`);
    }
    // #copy-status is a live region and starts empty on purpose.
    assert.equal(/<p(?![^>]*\bid=)[^>]*>\s*<\/p>/.test(body), false, 'unset copy left an empty paragraph');
    assert.equal(/sneak|snksrv/i.test(body), false, 'the page still carries Sneak\'s Community defaults');
    // No ABOUT_PARAGRAPH_* and no globalReach: a bare heading would be all that's left.
    assert.equal(body.includes('id="about"'), false, 'About should be left out without any copy');
    assert.equal(body.includes('href="#about"'), false, 'the nav links to an About section that was left out');
    const notFound = await (await fetch(`${base}/nope`, { headers: { Accept: 'text/html' } })).text();
    assert.equal(notFound.includes('href="/#about"'), false, 'the 404 nav links to an About section that was left out');
});

test('unset links are left out of the page and the structured data', async () => {
    const body = await (await fetch(`${base}/`)).text();
    assert.ok(body.includes('href="https://steamcommunity.com/groups/smoke"'), 'a set link is missing');
    for (const id of ['link-twitch-band', 'link-twitch-footer', 'link-github-footer', 'resources']) {
        assert.equal(body.includes(`id="${id}"`), false, `#${id} should be left out when its link is unset`);
    }
    assert.equal(body.includes('href="#resources"'), false, 'the nav links to a section that was left out');
    assert.equal(body.includes('href=""'), false, 'an unset link left an empty href');
    const graph = JSON.parse(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(body)[1]);
    const org = graph.find((node) => node['@type'] === 'Organization');
    assert.deepEqual(org.sameAs, ['https://discord.gg/smoketest', 'https://steamcommunity.com/groups/smoke']);
    const notFound = await (await fetch(`${base}/nope`, { headers: { Accept: 'text/html' } })).text();
    assert.ok(notFound.includes('id="link-steam-footer"'), '404 page lost a set link');
    assert.equal(notFound.includes('id="link-twitch-footer"'), false, '404 page kept an unset link');
    assert.equal(notFound.includes('href="/#resources"'), false, 'the 404 nav links to a section that was left out');
});

const serversSection = (body) => /<section id="servers"[\s\S]*?<\/section>/.exec(body)[0];

test('server names and addresses are in the HTML before any script runs', async () => {
    const servers = serversSection(await (await fetch(`${base}/`)).text());
    assert.ok(servers.includes('Smoke &amp; Test &lt;Server&gt;'), 'configured name missing or unescaped');
    assert.equal(servers.includes('<Server>'), false, 'server name was injected as raw HTML');
    assert.ok(servers.includes('href="steam://connect/127.0.0.1:1"'), 'connect link missing');
    assert.ok(servers.includes('aria-label="Connect to Smoke &amp; Test &lt;Server&gt;"'), 'connect link has no accessible name');
    assert.ok(servers.includes('aria-label="Copy address of Smoke &amp; Test &lt;Server&gt;"'), 'copy button does not name its server');
    assert.ok(servers.includes('>smoke_unnamed</h4>'), 'a server without a name should show its id');
    assert.ok(servers.includes('>2024</h4>'), 'a numeric name should show as text');
    assert.equal([...servers.matchAll(/class="server-row"/g)].length, 3);
});

test('servers are grouped by featured mode', async () => {
    const servers = serversSection(await (await fetch(`${base}/`)).text());
    const featured = /id="mode-smoke-featured"[\s\S]*?(?=<div class="group|$)/.exec(servers)?.[0];
    assert.ok(featured, 'the featured mode has no group');
    assert.ok(featured.includes('src="/modes/smoke-featured.svg"') && featured.includes('loading="lazy"'), 'the featured group lacks its lazy image');
    assert.ok(featured.includes('Fast &lt;b&gt;maps&lt;/b&gt;'), 'mode description missing or unescaped');
    assert.ok(featured.includes('data-id="smoke_test"'), 'the featured server is not in its group');
    const more = /class="group group--more"[\s\S]*$/.exec(servers)?.[0];
    assert.ok(more, 'there is no More modes group');
    assert.ok(more.includes('>More modes</h3>') && more.includes('<p>Retakes</p>'), 'More modes lacks its label or mode list');
    assert.ok(more.includes('data-id="smoke_unnamed"') && more.includes('data-id="smoke_numeric"'), 'the other servers are not in More modes');
    assert.equal(servers.includes('id="mode-smoke-plain"'), false, 'a mode without an image got its own group');
});

test('the hero leads with the community name', async () => {
    const body = await (await fetch(`${base}/`)).text();
    const headings = [...body.matchAll(/<h1[^>]*>([\s\S]*?)<\/h1>/g)].map((m) => m[1].trim());
    assert.deepEqual(headings, [COMMUNITY_NAME], 'the page needs exactly one h1, the community name');
    assert.equal(body.includes('Welcome to'), false);
    assert.ok(body.includes('data-mode-maps="smoke-featured"'), 'the featured mode is not in the hero index');
    assert.ok(body.includes('<a class="also" href="#more-modes" data-umami-event="nav" data-umami-event-to="more-modes" data-umami-event-placement="hero-index">Also running<b>Retakes</b></a>'), 'the hero does not link to the other modes');
    assert.ok(body.includes('class="group group--more" id="more-modes"'), 'the More modes group has no anchor');
    assert.ok(body.includes('hero-art--svg'), 'the hero image is missing');
    assert.match(body, /<link rel="preload" as="image" href="\/hero\.svg" media="\(min-width: 901px\)"/, 'the hero preload must be desktop-only');
    const plainBody = await (await fetch(`${plainBase}/`)).text();
    assert.equal(plainBody.includes('class="mode-index"'), false, 'a hero index with no featured modes');
});

test('the More modes heading and line come from config.json when set', async () => {
    const custom = await serve(childEnv, { ...TEST_CONFIG, moreModes: { title: 'Other & more', description: 'Try <these> too' } });
    try {
        const more = /class="group group--more"[\s\S]*$/.exec(serversSection(await (await fetch(`${custom.base}/`)).text()))?.[0];
        assert.ok(more?.includes('>Other &amp; more</h3>'), 'custom More modes heading missing or unescaped');
        assert.ok(more.includes('<p>Try &lt;these&gt; too</p>'), 'custom More modes line missing or unescaped');
        assert.equal(more.includes('<p>Retakes</p>'), false, 'the generated list should give way to the custom line');
    } finally {
        await custom.stop();
    }
});

test('resource cards name the site they open', async () => {
    const custom = await serve({ ...childEnv, STATS_LINK: 'https://www.stats.example.com/player?id=1', BANS_LINK: '/bans' }, TEST_CONFIG);
    try {
        const body = await (await fetch(`${custom.base}/`)).text();
        assert.match(body, /id="resource-stats-card"[^]*?<span class="res-host">stats\.example\.com<\/span>/);
        assert.match(body, /id="resource-bans-card"[^]*?<span class="res-host"><\/span>/, 'a relative link has no host to show');
    } finally {
        await custom.stop();
    }
});

test('the server refuses to start on an empty More modes heading', async () => {
    const { code, log } = await startupWith('bad-more-modes', { moreModes: { title: ' ' } });
    assert.equal(code, 1);
    assert.match(log, /moreModes\.title/);
});

test('without mode images the servers form one plain list', async () => {
    const servers = serversSection(await (await fetch(`${plainBase}/`)).text());
    assert.equal([...servers.matchAll(/class="group group--plain"/g)].length, 1);
    assert.equal(servers.includes('More modes'), false);
    assert.equal(servers.includes('<img'), false);
});

test('structured data carries the logo, founding year and alias', async () => {
    const body = await (await fetch(`${base}/`)).text();
    const graph = JSON.parse(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(body)[1]);
    const org = graph.find((node) => node['@type'] === 'Organization');
    const site = graph.find((node) => node['@type'] === 'WebSite');
    assert.equal(org.foundingDate, '2015');
    assert.equal(org.alternateName, 'smokey');
    assert.equal(site.alternateName, 'smokey');
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixed filenames under the repo
    const logo = ['logo.svg', 'logo.webp', 'logo.png'].find((file) => fs.existsSync(path.join(root, 'user-assets', file))) ?? 'og-image.png';
    assert.equal(org.logo, `https://smoke.example/${logo}`);
});

test('pages and sitemap carry no tags search engines ignore', async () => {
    const body = await (await fetch(`${base}/`)).text();
    for (const tag of ['name="keywords"', 'name="robots"', 'twitter:url', 'twitter:image:width', 'twitter:image:height']) {
        assert.equal(body.includes(tag), false, `${tag} is still in the page`);
    }
    const notFound = await (await fetch(`${base}/nope`, { headers: { Accept: 'text/html' } })).text();
    assert.ok(notFound.includes('<meta name="robots" content="noindex, follow">'), 'the 404 page lost its noindex');
    const sitemap = await (await fetch(`${base}/sitemap.xml`)).text();
    assert.ok(sitemap.includes('<loc>https://smoke.example/</loc>'), 'sitemap lost its URL');
    assert.equal(/<changefreq>|<priority>/.test(sitemap), false, 'sitemap still has changefreq/priority');
});

test('the server refuses to start without a valid SITE_URL', async () => {
    const withoutSiteUrl = { ...childEnv };
    delete withoutSiteUrl.SITE_URL;
    const unset = await startup(withoutSiteUrl);
    assert.equal(unset.code, 1);
    assert.match(unset.log, /SITE_URL is required/);
    const invalid = await startup({ ...childEnv, SITE_URL: 'https://smoke.example/path' });
    assert.equal(invalid.code, 1);
    assert.match(invalid.log, /SITE_URL must be a bare http\(s\) origin/);
});

test('the server refuses to start without COMMUNITY_NAME', async () => {
    const { code, log } = await startup({ ...childEnv, COMMUNITY_NAME: ' ' });
    assert.equal(code, 1);
    assert.match(log, /COMMUNITY_NAME is required/);
});

test('the servers heading and join help come from config.json, and mode cards are gone', async () => {
    const body = await (await fetch(`${base}/`)).text();
    assert.match(body, />Smoke &amp; Servers<\/h2>/);
    assert.ok(body.includes('Install &lt;the game&gt; <a href="https://example.com/?a=1&amp;b=2"'), 'join help missing or unescaped');
    assert.equal(body.includes('id="modes-grid"'), false, 'the mode cards section is still in the page');
    assert.equal(body.includes('<b>maps</b>'), false, 'mode text was injected as raw HTML');
    assert.equal(body.includes('KZ Climb'), false, 'a built-in mode card is still in the page');
    assert.equal(body.includes('CS:GO'), false, 'the page still names a game nobody configured');
});

// Boots with TEST_CONFIG changed by `patch` and returns what startup() saw.
const startupWith = async (name, patch) => {
    const configPath = path.join(temporaryDirectory, `${name}.json`);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- own temp dir
    fs.writeFileSync(configPath, JSON.stringify({ ...TEST_CONFIG, ...patch }));
    return startup({ ...childEnv, CONFIG_PATH: configPath });
};

test('the server refuses to start on a mode without an id', async () => {
    const { code, log } = await startupWith('no-mode-id', { modes: [{ title: 'x', description: 'y' }], servers: [TEST_CONFIG.servers[2]] });
    assert.equal(code, 1);
    assert.match(log, /modes\[0\]\.id/);
});

test('the server refuses to start on two modes with the same id', async () => {
    const { code, log } = await startupWith('dup-mode-id', { modes: [{ id: 'a', title: 'x', description: 'y' }, { id: 'a', title: 'z', description: 'w' }], servers: [TEST_CONFIG.servers[2]] });
    assert.equal(code, 1);
    assert.match(log, /modes\[1\]\.id/);
});

test('the server refuses to start on a server naming a mode that does not exist', async () => {
    const { code, log } = await startupWith('bad-server-mode', { servers: [{ ...TEST_CONFIG.servers[0], mode: 'nope' }] });
    assert.equal(code, 1);
    assert.match(log, /servers\[0\]\.mode/);
});

test('the server refuses to start on a link it cannot open, naming the setting', async () => {
    const invalid = [
        ['STEAM_LINK', 'steamcommunity.com/groups/smoke'],
        ['DISCORD_LINK', 'javascript:alert(1)'],
        ['GITHUB_LINK', '/smoke'],
        ['STATS_LINK', '//elsewhere.example/stats'],
        ['BANS_LINK', 'ftp://bans.example/'],
    ];
    for (const [name, value] of invalid) {
        const { code, log } = await startup({ ...childEnv, [name]: value });
        assert.equal(code, 1, `${name}=${value} should stop startup`);
        assert.ok(log.includes(`${name} must be an absolute http(s) URL`), `${name} error missing:\n${log}`);
    }
    const join = await startupWith('bad-join-link', { joinHelp: { text: 'Join', link: { label: 'Get it', url: 'store.example/app' } } });
    assert.equal(join.code, 1);
    assert.match(join.log, /joinHelp\.link\.url must be an absolute http\(s\) URL or a path on this site/);
});

test('rule groups come from config.json, numbered and escaped', async () => {
    const body = await (await fetch(`${base}/`)).text();
    const rules = /<section id="rules"[\s\S]*?<\/section>/.exec(body)?.[0];
    assert.ok(rules, 'the Rules section is missing');
    assert.ok(rules.includes('Be &lt;i&gt;nice&lt;/i&gt;') && rules.includes('First &amp; foremost'), 'rule text missing or unescaped');
    assert.equal(rules.includes('<i>nice</i>'), false, 'rule text was injected as raw HTML');
    const lists = [...rules.matchAll(/<ol class="rules-list">([\s\S]*?)<\/ol>/g)].map((m) => m[1]);
    assert.equal(lists.length, 2, 'each group is one numbered list');
    assert.deepEqual(lists.map((list) => [...list.matchAll(/<li>/g)].length), [2, 1], 'each list holds its own rules');
    const groups = [...rules.matchAll(/<div class="rule-group">[\s\S]*?<\/ol><\/div>/g)].map((m) => m[0]).join('');
    assert.equal(groups.includes('/icons.svg'), false, 'rule groups show no icons');
    assert.equal(body.includes('Account Sharing'), false, 'a built-in rule is still in the page');
    assert.ok(body.includes('href="#rules"'), 'the nav lost its Rules link');
});

test('sections follow the approved order', async () => {
    const body = await (await fetch(`${base}/`)).text();
    const positions = ['home', 'discord', 'servers', 'rules'].map((id) => body.indexOf(`id="${id}"`));
    assert.ok(positions.every((position) => position >= 0), `a section is missing: ${String(positions)}`);
    assert.deepEqual(positions, positions.toSorted((a, b) => a - b), 'sections are out of order');
});

test('the server refuses to start on a rule with no description', async () => {
    const configPath = path.join(temporaryDirectory, 'bad-rule.json');
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- own temp dir
    fs.writeFileSync(configPath, JSON.stringify({ ...TEST_CONFIG, ruleGroups: [{ title: 'x', rules: [{ title: 'y' }] }] }));
    const { code, log } = await startup({ ...childEnv, CONFIG_PATH: configPath });
    assert.equal(code, 1);
    assert.match(log, /ruleGroups\[0\]\.rules\[0\]\.description/);
});

test('the server stops with an error when its port is taken', async () => {
    const { port } = new URL(base);
    const { code, log } = await startup({ ...childEnv, DISCORD_LINK: '', LOG_LEVEL: 'info', PORT: port });
    assert.equal(code, 1);
    assert.match(log, /EADDRINUSE/);
    assert.equal(log.includes('Website running'), false, 'it claimed to be running');
});

// A child's log line can arrive after the response it describes; absence checks wait for stragglers.
const logsSettle = () => new Promise((resolve) => setTimeout(resolve, 300));
const OTHER_ID = '11111111-2222-4333-8444-555555555555';
const umamiPost = (target, path, body, headers = {}) => fetch(`${target}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
});
const trackerEvent = (payload = {}) => ({ type: 'event', payload: { website: UMAMI_ID, hostname: 'smoke.example', url: '/', ...payload } });
// The same event as the server forwards it.
const forwardedEvent = (payload = {}) => ({ type: 'event', payload: { website: UMAMI_ID, hostname: 'smoke.example', url: 'https://smoke.example/', title: COMMUNITY_NAME, ...payload } });
const lastForwarded = () => JSON.parse(umamiRequests.at(-1).body);
const recording = (payload = {}) => ({ type: 'record', payload: { website: UMAMI_ID, events: [{ type: 2 }], ...payload } });

test('without UMAMI_* nothing is proxied under /a', async () => {
    for (const path of ['/a/api/send', '/a/api/record']) {
        assert.equal((await umamiPost(base, path, trackerEvent())).status, 404, `${path} was answered`);
    }
});

test('the tracker and recorder come from this site, never from Umami', async () => {
    const page = await (await fetch(`${tracked.base}/`)).text();
    const urls = [...page.matchAll(/src="(\/a\/[^"]+)"/g)].map((match) => match[1]);
    for (const name of ['script.js', 'recorder.js']) {
        const url = urls.find((candidate) => candidate.startsWith(`/a/${name}?v=`));
        assert.ok(url, `${name} is not linked by its content hash`);
        const res = await fetch(`${tracked.base}${url}`);
        assert.equal(res.status, 200);
        assert.match(res.headers.get('content-type'), /javascript/);
        assert.match(res.headers.get('cache-control'), /max-age=31536000, immutable/);
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- one of two fixed names
        assert.equal(await res.text(), fs.readFileSync(path.join(root, 'public', 'a', name), 'utf8'), `${name} is not this build's copy`);
    }
    assert.deepEqual(umamiRequests.filter((request) => request.url.endsWith('.js')), [], 'Umami was asked for code');
});

test('the proxy serves Umami\'s replies under its own type and cache rules', async () => {
    const sent = await umamiPost(tracked.base, '/a/api/send', trackerEvent());
    assert.equal(sent.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.equal(sent.headers.get('cache-control'), 'no-store');
    assert.ok(sent.headers.get('ratelimit-remaining'), 'the proxy has no rate limit');
    assert.deepEqual(await sent.json(), { cache: 'stub-token' });
    assert.equal(sent.headers.get('set-cookie'), null, 'Umami set a cookie on this origin');
});

test('events reach Umami with the visitor address, agent and session token, and nothing else', async () => {
    const res = await umamiPost(tracked.base, '/a/api/send', trackerEvent(), { Cookie: 'a=b', 'X-Forwarded-For': '9.9.9.9, 2.2.2.2', 'User-Agent': 'smoke-agent', 'x-umami-cache': 'aaa.bbb.ccc' });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { cache: 'stub-token' });
    const sent = umamiRequests.at(-1);
    assert.equal(sent.method, 'POST');
    assert.equal(sent.url, '/base/api/send');
    assert.deepEqual(JSON.parse(sent.body), forwardedEvent());
    assert.equal(sent.headers['x-forwarded-for'], '2.2.2.2', 'a client-supplied address reached Umami');
    assert.equal(sent.headers['user-agent'], 'smoke-agent');
    assert.equal(sent.headers['x-umami-cache'], 'aaa.bbb.ccc');
    assert.equal(sent.headers['content-type'], 'application/json');
    assert.equal(sent.headers.cookie, undefined, 'a cookie reached Umami');
});

test('only the ingest endpoints are proxied', async () => {
    const before = umamiRequests.length;
    const otherWebsite = '/a/api/websites/11111111-2222-4333-8444-555555555555/recorder';
    for (const [method, target] of [['GET', '/a/login'], ['GET', '/a/api/websites'], ['GET', '/a/api/send'], ['POST', '/a/script.js'], ['GET', otherWebsite]]) {
        const res = await fetch(`${tracked.base}${target}`, { method });
        assert.equal(res.status, 404, `${method} ${target} was answered`);
    }
    assert.equal(umamiRequests.length, before, 'a request reached Umami');
});

test('oversized event bodies are refused and never forwarded', async () => {
    const before = umamiRequests.length;
    const res = await fetch(`${tracked.base}/a/api/send`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: 'x'.repeat(64 * 1024 + 1) });
    assert.equal(res.status, 413);
    assert.equal(umamiRequests.length, before, 'the oversized body reached Umami');
    await logsSettle();
    assert.equal(/"statusCode":413/.test(tracked.log()), false, 'a client-paced 413 reached the default log');
});

test('an unreachable Umami answers 502 and the server stays up', async () => {
    const down = await serve({ ...childEnv, DISCORD_LINK: '', CLIENT_IP_HEADER: '', UMAMI_URL: `http://127.0.0.1:${String(await freePort())}`, UMAMI_WEBSITE_ID: UMAMI_ID }, TEST_CONFIG);
    try {
        for (let beacon = 0; beacon < 2; beacon++) {
            assert.equal((await umamiPost(down.base, '/a/api/send', trackerEvent())).status, 502);
        }
        assert.equal((await fetch(`${down.base}/health`)).status, 200);
        await logsSettle();
        assert.match(down.log(), /CLIENT_IP_HEADER is not set/);
        // Visitors set the pace of these failures, so an outage logs once, not once per beacon.
        assert.equal(down.log().match(/Umami proxy request failed/g)?.length, 1, 'the outage was not logged exactly once');
        assert.match(down.log(), /ECONNREFUSED/, 'the outage was logged without its cause');
        assert.equal(/"statusCode":502/.test(down.log()), false, 'each failed beacon wrote a request log line');
        assert.equal((await fetch(`${down.base}/a/script.js`)).status, 200, 'the tracker needs Umami to be up');
        // Recorder off: no tag, and no route (a mounted one would answer 502 here, not 404).
        assert.equal((await (await fetch(`${down.base}/`)).text()).includes('/a/recorder.js'), false, 'recorder tag without UMAMI_RECORDER');
        assert.equal((await umamiPost(down.base, '/a/api/record', recording())).status, 404);
    } finally {
        await down.stop();
    }
});

test('the server refuses to start on half or invalid Umami settings, naming the setting', async () => {
    const together = /UMAMI_URL and UMAMI_WEBSITE_ID must be set together/;
    const badUrl = /UMAMI_URL must be an http\(s\) URL/;
    const cases = [
        [{ UMAMI_URL: 'http://umami:3000' }, together],
        [{ UMAMI_WEBSITE_ID: UMAMI_ID }, together],
        [{ UMAMI_URL: 'umami:3000', UMAMI_WEBSITE_ID: UMAMI_ID }, badUrl],
        [{ UMAMI_URL: 'http://umami:3000/?x=1', UMAMI_WEBSITE_ID: UMAMI_ID }, badUrl],
        [{ UMAMI_URL: 'http://user:pw@umami:3000', UMAMI_WEBSITE_ID: UMAMI_ID }, badUrl],
        [{ UMAMI_URL: 'http://umami:3000', UMAMI_WEBSITE_ID: '"><script>' }, /UMAMI_WEBSITE_ID must be a UUID/],
        [{ UMAMI_URL: 'http://umami:3000', UMAMI_WEBSITE_ID: UMAMI_ID, UMAMI_RECORDER: 'yes' }, /UMAMI_RECORDER must be true or false/],
        [{ UMAMI_RECORDER: 'true' }, /UMAMI_RECORDER needs UMAMI_URL and UMAMI_WEBSITE_ID/],
    ];
    for (const [env, message] of cases) {
        const { code, log } = await startup({ ...childEnv, ...env });
        assert.equal(code, 1, `${JSON.stringify(env)} should stop startup`);
        assert.match(log, message);
        assert.equal(log.includes('user:pw'), false, 'a credential in UMAMI_URL reached the log');
    }
});

// Pages with the content hash cut from the analytics script URLs, so tags compare as fixed text.
const withoutHashes = (html) => html.replaceAll(/(\/a\/\w+\.js)\?v=[\w-]+/g, '$1');
const TRACKER_TAG = `<script async src="/a/script.js" data-website-id="${UMAMI_ID}" data-host-url="/a" data-exclude-hash="true" data-performance="true" data-errors="true"></script>`;

test('the tracker tag is on both pages only when Umami is configured', async () => {
    for (const page of ['/', '/nope']) {
        const on = await (await fetch(`${tracked.base}${page}`, { headers: { Accept: 'text/html' } })).text();
        assert.ok(withoutHashes(on).includes(TRACKER_TAG), `${page} lacks the tracker tag`);
        const off = await (await fetch(`${base}${page}`, { headers: { Accept: 'text/html' } })).text();
        assert.equal(off.includes('/a/script.js'), false, `${page} carries a tracker with Umami unset`);
    }
});

test('the CSP is the same with and without Umami', async () => {
    const csp = async (target) => (await fetch(`${target}/`)).headers.get('content-security-policy');
    assert.equal(await csp(tracked.base), await csp(base));
});

const anchors = (html, href) => [...html.matchAll(/<a\b[^>]*>/g)].map((m) => m[0]).filter((tag) => tag.includes(`href="${href}"`));
const placements = (tags) => tags.map((tag) => /data-umami-event-placement="([^"]+)"/.exec(tag)?.[1]).sort();
const pageHtml = async (page) => (await fetch(`${base}${page}`, { headers: { Accept: 'text/html' } })).text();

test('Connect carries the server id and mode as event data', async () => {
    const connects = [...(await pageHtml('/')).matchAll(/<a class="row-connect"[^>]*>/g)].map((m) => m[0]);
    for (const server of TEST_CONFIG.servers) {
        const tag = connects.find((candidate) => candidate.includes(`data-umami-event-server="${server.id}"`));
        assert.ok(tag, `no connect event names ${server.id}`);
        assert.ok(tag.includes('data-umami-event="connect"'), `${server.id}'s Connect is not an event`);
        assert.equal(/data-umami-event-mode=/.test(tag), Boolean(server.mode), `${server.id}'s mode data is wrong`);
        if (server.mode) { assert.ok(tag.includes(`data-umami-event-mode="${server.mode}"`)); }
    }
});

test('every Discord link is a join-discord event with its placement', async () => {
    for (const [page, expected] of [['/', ['band', 'footer', 'hero', 'menu', 'nav', 'report']], ['/nope', ['footer', 'menu', 'nav']]]) {
        const tags = anchors(await pageHtml(page), 'https://discord.gg/smoketest');
        assert.ok(tags.every((tag) => tag.includes('data-umami-event="join-discord"')), `${page} has a Discord link that is not an event`);
        assert.deepEqual(placements(tags), expected, `${page} Discord placements`);
    }
});

test('outbound links name where they lead', async () => {
    for (const [page, expected] of [['/', ['band', 'footer']], ['/nope', ['footer']]]) {
        const steam = anchors(await pageHtml(page), 'https://steamcommunity.com/groups/smoke');
        assert.ok(steam.every((tag) => tag.includes('data-umami-event="outbound"') && tag.includes('data-umami-event-link="steam"')), `${page} has a Steam link that is not an outbound event`);
        assert.deepEqual(placements(steam), expected, `${page} Steam placements`);
    }
    const [join] = anchors(await pageHtml('/'), 'https://example.com/?a=1&amp;b=2');
    assert.ok(join.includes('data-umami-event="outbound"') && join.includes('data-umami-event-link="join-help"'), 'the join-help link is not an outbound event');
    assert.deepEqual(placements([join]), ['servers']);
});

test('every outside link follows the page\'s one referrer rule', async () => {
    for (const page of ['/', '/nope']) {
        const html = await (await fetch(`${everyLink.base}${page}`, { headers: { Accept: 'text/html' } })).text();
        assert.ok(html.includes('<meta name="referrer" content="strict-origin-when-cross-origin">'), `${page} has no referrer rule`);
        const outside = [...html.matchAll(/<a\b[^>]*target="_blank"[^>]*>/g)].map((m) => m[0]);
        assert.ok(outside.length > 3, `${page} has only ${String(outside.length)} outside links`);
        for (const tag of outside) { assert.ok(tag.includes('rel="noopener"') && !tag.includes('referrerpolicy'), tag); }
    }
});

test('every in-page link is a nav event naming its target', async () => {
    const home = await pageHtml('/');
    const notFound = await pageHtml('/nope');
    for (const html of [home, notFound]) {
        const inPage = [...html.matchAll(/<a\b[^>]*href="#([^"]*)"[^>]*>/g)].filter((m) => !m[0].includes('skip-link'));
        assert.ok(inPage.length > 0, 'no in-page links found');
        for (const [tag, target] of inPage) {
            assert.ok(tag.includes('data-umami-event="nav"'), `${tag} is not a nav event`);
            assert.ok(tag.includes(`data-umami-event-to="${target}"`), `${tag} names the wrong target`);
        }
    }
    assert.deepEqual(placements(anchors(home, '#servers')), ['hero', 'menu', 'nav']);
    assert.deepEqual(placements(anchors(home, '#home').filter((tag) => !tag.includes('skip-link'))), ['brand', 'footer', 'totop']);
    assert.deepEqual(placements(anchors(home, '#mode-smoke-featured')), ['hero-index']);

    // The 404 page links back into the homepage.
    for (const tag of [...notFound.matchAll(/<a\b[^>]*>/g)].map((m) => m[0]).filter((candidate) => candidate.includes('href="/'))) {
        const target = /href="\/#?([^"]*)"/.exec(tag)[1] || 'home';
        assert.ok(tag.includes('data-umami-event="nav"'), `${tag} is not a nav event`);
        assert.ok(tag.includes(`data-umami-event-to="${target}"`), `${tag} names the wrong target`);
    }
    assert.deepEqual(placements(anchors(notFound, '/')), ['404', 'brand', 'footer']);
    assert.deepEqual(placements(anchors(notFound, '/#servers')), ['404', 'menu', 'nav']);
});

const RECORDER_TAG = `<script async src="/a/recorder.js" data-website-id="${UMAMI_ID}" data-host-url="/a"></script>`;

test('the recorder routes and tag exist only with UMAMI_RECORDER=true', async () => {
    const page = withoutHashes(await (await fetch(`${tracked.base}/`)).text());
    assert.ok(page.indexOf(RECORDER_TAG) > page.indexOf(TRACKER_TAG), 'the recorder tag is missing or before the tracker');

    const config = await fetch(`${tracked.base}/a/api/websites/${UMAMI_ID}/recorder`);
    assert.deepEqual(await config.json(), { enabled: false });

    const record = await umamiPost(tracked.base, '/a/api/record', recording(), { 'X-Forwarded-For': '9.9.9.9, 3.3.3.3', 'x-umami-cache': 'aaa.bbb.ccc' });
    assert.equal(record.status, 200);
    const sent = umamiRequests.at(-1);
    assert.equal(sent.url, '/base/api/record');
    assert.deepEqual(JSON.parse(sent.body), recording());
    assert.equal(sent.headers['x-forwarded-for'], '3.3.3.3');
    assert.equal(sent.headers['x-umami-cache'], 'aaa.bbb.ccc');

    const before = umamiRequests.length;
    const oversized = await umamiPost(tracked.base, '/a/api/record', 'x'.repeat(1_000_001));
    assert.equal(oversized.status, 413);
    assert.equal(umamiRequests.length, before, 'the oversized recording reached Umami');
});

test('recorder uploads have their own rate limit, so they never use up the tracker\'s', async () => {
    const remaining = async () => Number((await umamiPost(tracked.base, '/a/api/send', trackerEvent())).headers.get('ratelimit-remaining'));
    const first = await remaining();
    await umamiPost(tracked.base, '/a/api/record', recording());
    assert.equal(await remaining(), first - 1, 'a recorder upload counted against the tracker\'s limit');
});

test('each visitor has their own rate limits', async () => {
    const left = async (path, body, address) => {
        const { headers } = await umamiPost(tracked.base, path, body, { 'X-Forwarded-For': address });
        return [headers.get('ratelimit-limit'), headers.get('ratelimit-remaining')];
    };
    assert.deepEqual(await left('/a/api/send', trackerEvent(), '10.4.4.1'), ['300', '299']);
    assert.deepEqual(await left('/a/api/send', trackerEvent(), '10.4.4.1'), ['300', '298']);
    assert.deepEqual(await left('/a/api/send', trackerEvent(), '10.4.4.2'), ['300', '299'], 'one visitor used up another\'s budget');
    assert.deepEqual(await left('/a/api/record', recording(), '10.4.4.1'), ['3000', '2999']);
});

test('ingest forwards only the fields the tracker sends', async () => {
    const visit = { website: UMAMI_ID, hostname: 'smoke.example', language: 'en-US', referrer: '/from', screen: '1x1', title: COMMUNITY_NAME, url: 'https://smoke.example/' };
    const spoofed = { ip: '1.2.3.4', userAgent: 'evil', browser: 'b', os: 'o', device: 'd', timestamp: 1, id: 'distinct', salt: 's', link: OTHER_ID, pixel: OTHER_ID, tag: 't', extra: 'x' };
    for (const [type, own] of [
        ['event', { name: 'connect', data: { server: 'smoke_test' } }],
        ['identify', { data: { theme: 'dark', reducedMotion: true } }],
        ['performance', { lcp: 1, inp: 2, cls: 0.1, fcp: 3, ttfb: 4 }],
    ]) {
        const res = await umamiPost(tracked.base, '/a/api/send', { type, payload: { ...visit, ...own, ...spoofed } });
        assert.equal(res.status, 200, `${type} was refused`);
        assert.deepEqual(lastForwarded(), { type, payload: { ...visit, ...own } });
    }
});

test('ingest refuses events this site never sends', async () => {
    const before = umamiRequests.length;
    for (const name of ['buy-now', '', 'Connect', 'connect" data-x="', 7, null, ['connect']]) {
        assert.equal((await umamiPost(tracked.base, '/a/api/send', trackerEvent({ name }))).status, 400, `an event named ${JSON.stringify(name)} was taken`);
    }
    for (const url of [undefined, 7, 'javascript:alert(1)', 'data:text/html,x', 'http://']) {
        assert.equal((await umamiPost(tracked.base, '/a/api/send', trackerEvent({ url }))).status, 400, `a page view of ${String(url)} was taken`);
    }
    const report = { version: 1, website: UMAMI_ID, eventId: OTHER_ID, name: 'Error', message: 'boom', url: '/' };
    for (const broken of [{ eventId: 'x' }, { name: '' }, { message: undefined }, { version: 2 }]) {
        assert.equal((await umamiPost(tracked.base, '/a/api/send', { type: 'error', payload: { ...report, ...broken } })).status, 400, `an error report with ${JSON.stringify(broken)} was taken`);
    }
    assert.equal(umamiRequests.length, before, 'a made-up event reached Umami');
});

test('made-up details are dropped and the event still counts', async () => {
    const fake = { server: 'nope', mode: ['smoke-featured'], placement: { nav: 1 }, link: 'nope', to: 'nope', section: 'nope', state: null, players: 'lots', result: 'nope', theme: 'nope', colorScheme: 'nope', reducedMotion: 'nope', reason: 'x'.repeat(501), extra: 'x' };
    assert.equal((await umamiPost(tracked.base, '/a/api/send', trackerEvent({ name: 'connect', data: fake, hostname: 'evil.example', title: 'Buy now', language: '<b>', screen: 'huge', referrer: 'javascript:alert(1)' }))).status, 200);
    assert.deepEqual(lastForwarded(), forwardedEvent({ name: 'connect', data: {} }));
    // One bad detail does not take the good ones with it, e.g. from a tab older than a config change.
    await umamiPost(tracked.base, '/a/api/send', trackerEvent({ name: 'connect', data: { server: 'removed_server', mode: 'smoke-featured', state: 'online', players: '12' } }));
    assert.deepEqual(lastForwarded().payload.data, { mode: 'smoke-featured', state: 'online', players: '12' });
    await umamiPost(tracked.base, '/a/api/send', { type: 'performance', payload: { ...trackerEvent().payload, lcp: 1e300, inp: -1, cls: 'x', fcp: 0, ttfb: 12.5 } });
    assert.deepEqual(lastForwarded(), { ...forwardedEvent({ fcp: 0, ttfb: 12.5 }), type: 'performance' });
});

test('real visits with unusual details arrive as they were', async () => {
    const { hostname: address, origin } = new URL(tracked.base);
    const cases = {
        'the www address': { hostname: 'www.smoke.example', url: 'https://www.smoke.example/' },
        'the address the request used': { hostname: address, url: `${origin}/` },
        'campaign tags': { url: 'https://smoke.example/?utm_source=discord&utm_campaign=caf%C3%A9%20%26%20more&fbclid=IwAR0' },
        'a broken link': { url: 'https://smoke.example//old%20page/x.php?id=1', title: `Page Not Found | ${COMMUNITY_NAME}` },
        'the index by name': { url: 'https://smoke.example/index.html' },
        'an Android app': { referrer: 'android-app://com.google.android.gm/' },
        'a search engine': { referrer: 'https://www.google.com/' },
        'no referrer': { referrer: '' },
        'a language with a script': { language: 'zh-Hant-TW' },
        'a language with a region number': { language: 'es-419' },
        'a language with extensions': { language: 'ar-EG-u-nu-latn' },
        'a Linux language': { language: 'en-US@posix' },
        'an empty screen': { screen: '0x0' },
        'an ultrawide screen': { screen: '10240x4320' },
        'no optional details': {},
    };
    for (const [name, details] of Object.entries(cases)) {
        const sent = forwardedEvent(details);
        const res = await umamiPost(tracked.base, '/a/api/send', sent);
        assert.equal(res.status, 200, `${name} was refused`);
        assert.deepEqual(lastForwarded(), sent, name);
    }
});

test('details a browser changed are put right, not refused', async () => {
    const cases = {
        'Google Translate': [
            { hostname: 'smoke-example.translate.goog', url: 'https://smoke-example.translate.goog/?_x_tr_sl=en&_x_tr_tl=fr', title: 'Communauté de test', language: 'fr' },
            { url: 'https://smoke.example/?_x_tr_sl=en&_x_tr_tl=fr', language: 'fr' },
        ],
        'a translated 404 title': [{ url: 'https://smoke.example/nope', title: 'Seite nicht gefunden' }, { url: 'https://smoke.example/nope', title: `Page Not Found | ${COMMUNITY_NAME}` }],
        'an anchor': [{ url: 'https://smoke.example/#rules' }, {}],
        'a language tag Umami would reject': [{ language: `en-${'x'.repeat(40)}` }, {}],
        'a fractional screen': [{ screen: '1920.5x1080' }, {}],
        'details of the wrong type': [{ language: null, screen: 5, referrer: {}, title: [], hostname: 9, data: 'x' }, {}],
    };
    for (const [name, [sent, expected]] of Object.entries(cases)) {
        const res = await umamiPost(tracked.base, '/a/api/send', trackerEvent(sent));
        assert.equal(res.status, 200, `${name} was refused`);
        assert.deepEqual(lastForwarded(), forwardedEvent(expected), name);
    }
});

test('event titles match the pages', async () => {
    for (const path of ['/', '/index.html', '/nope']) {
        const html = await (await fetch(`${tracked.base}${path}`, { headers: { Accept: 'text/html' } })).text();
        await umamiPost(tracked.base, '/a/api/send', trackerEvent({ url: path }));
        assert.equal(lastForwarded().payload.title, /<title>([^<]*)</.exec(html)[1], path);
    }
});

test('Connect and Discord clicks have a lower limit of their own', async () => {
    const send = async (name, address) => (await umamiPost(everyLink.base, '/a/api/send', trackerEvent({ name }), { 'X-Forwarded-For': address })).status;
    for (let click = 0; click < 60; click++) { assert.equal(await send(click % 2 ? 'connect' : 'join-discord', '10.7.7.1'), 200, `click ${String(click + 1)}`); }
    const before = umamiRequests.length;
    assert.equal(await send('connect', '10.7.7.1'), 429);
    assert.equal(umamiRequests.length, before, 'a click over the limit reached Umami');
    assert.equal(await send('nav', '10.7.7.1'), 200, 'other events were limited too');
    assert.equal(await send('connect', '10.7.7.2'), 200, 'another visitor was limited');
});

test('ingest refuses events for another website', async () => {
    const before = umamiRequests.length;
    assert.equal((await umamiPost(tracked.base, '/a/api/send', trackerEvent({ website: OTHER_ID }))).status, 400);
    assert.equal((await umamiPost(tracked.base, '/a/api/send', { type: 'event', payload: { url: '/', pixel: OTHER_ID } })).status, 400);
    assert.equal(umamiRequests.length, before, 'an event for another website reached Umami');
});

test('ingest takes only JSON tracker payloads of known types', async () => {
    const before = umamiRequests.length;
    assert.equal((await umamiPost(tracked.base, '/a/api/send', JSON.stringify(trackerEvent()), { 'Content-Type': 'text/plain' })).status, 415);
    for (const body of ['not json', 'null', '[]', JSON.stringify({ type: 'event', payload: [] }), JSON.stringify({ ...trackerEvent(), type: 'batch' }), JSON.stringify({ ...recording(), type: 'record' })]) {
        assert.equal((await umamiPost(tracked.base, '/a/api/send', body)).status, 400, `${body} was accepted`);
    }
    assert.equal((await umamiPost(tracked.base, '/a/api/record', trackerEvent())).status, 400, 'the recorder endpoint took an event');
    assert.equal(umamiRequests.length, before, 'a malformed payload reached Umami');
});

test('ingest refuses cross-site posts', async () => {
    const before = umamiRequests.length;
    for (const site of ['cross-site', 'same-site', 'none']) {
        assert.equal((await umamiPost(tracked.base, '/a/api/send', trackerEvent(), { 'Sec-Fetch-Site': site })).status, 403, `Sec-Fetch-Site: ${site} was accepted`);
    }
    assert.equal(umamiRequests.length, before, 'a cross-site post reached Umami');
    assert.equal((await umamiPost(tracked.base, '/a/api/send', trackerEvent(), { 'Sec-Fetch-Site': 'same-origin' })).status, 200);
});

test('error reports get the server\'s timestamp', async () => {
    const report = { version: 1, website: UMAMI_ID, eventId: OTHER_ID, timestamp: 1, name: 'Error', message: 'boom', stack: '', handled: false, url: '/', language: 'en', screen: '1x1' };
    const res = await umamiPost(tracked.base, '/a/api/send', { type: 'error', payload: { ...report, id: 'distinct', salt: 's', ip: '1.2.3.4', release: 'r', environment: 'e', tags: { a: 'b' }, fingerprint: ['f'] } });
    assert.equal(res.status, 200);
    const { payload } = JSON.parse(umamiRequests.at(-1).body);
    assert.ok(Math.abs(payload.timestamp - Date.now()) < 60_000, `the client's timestamp ${String(payload.timestamp)} reached Umami`);
    assert.deepEqual({ ...payload, timestamp: 1 }, report);
});

test('recorder uploads are held to the configured website', async () => {
    const before = umamiRequests.length;
    assert.equal((await umamiPost(tracked.base, '/a/api/record', recording({ website: OTHER_ID }))).status, 400);
    for (const events of [undefined, {}, 'x']) {
        assert.equal((await umamiPost(tracked.base, '/a/api/record', recording({ events }))).status, 400, `events of ${JSON.stringify(events)} were taken`);
    }
    assert.equal(umamiRequests.length, before, 'a recording for another website, or with no events, reached Umami');
    for (const type of ['record', 'heatmap']) {
        assert.equal((await umamiPost(tracked.base, '/a/api/record', { ...recording({ timestamp: 5, extra: 'x' }), type })).status, 200);
        assert.deepEqual(JSON.parse(umamiRequests.at(-1).body), { ...recording(), type });
    }
});

// Sends raw bytes on one connection and resolves with the reply once either side closes it.
const rawExchange = (target, request, waitMs = 10_000) => new Promise((resolve) => {
    const { hostname, port } = new URL(target);
    const socket = net.connect(Number(port), hostname);
    const started = Date.now();
    let response = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => { response += chunk; });
    socket.on('error', () => {});
    const timer = setTimeout(() => { socket.destroy(); }, waitMs);
    socket.on('close', () => { clearTimeout(timer); resolve({ response, elapsedMs: Date.now() - started }); });
    socket.write(request);
});
const postHead = (path, extra) => [`POST ${path} HTTP/1.1`, 'Host: 127.0.0.1', 'Content-Type: application/json', ...extra, '', ''].join('\r\n');

test('a declared oversized body is refused before it is read', async () => {
    const { response, elapsedMs } = await rawExchange(tracked.base, postHead('/a/api/send', ['Content-Length: 10000000']));
    assert.match(response, /^HTTP\/1\.1 413/);
    assert.match(response, /\r\nconnection: close\r\n/i);
    assert.ok(elapsedMs < 1000, `took ${String(elapsedMs)} ms`);
});

test('a stalled body and a hanging Umami are both cut off', { timeout: 15_000 }, async () => {
    const started = Date.now();
    const hanging = umamiPost(tracked.base, '/a/api/send', trackerEvent({ url: '/upstream-hang' }))
        .then((res) => ({ status: res.status, elapsedMs: Date.now() - started }));
    const { response, elapsedMs } = await rawExchange(tracked.base, `${postHead('/a/api/send', ['Content-Length: 100'])}{"type":"e`);
    assert.match(response, /^HTTP\/1\.1 408/);
    assert.match(response, /\r\nconnection: close\r\n/i);
    assert.ok(elapsedMs >= 4500 && elapsedMs < 7000, `cut off after ${String(elapsedMs)} ms`);
    const hung = await hanging;
    for (const reply of umamiHeld.splice(0)) { reply.end(); }
    assert.equal(hung.status, 502);
    assert.ok(hung.elapsedMs >= 4500 && hung.elapsedMs < 7000, `gave up after ${String(hung.elapsedMs)} ms`);
});

test('a chunked body over the cap is refused', async () => {
    const chunk = 'x'.repeat(70_000);
    const { response } = await rawExchange(tracked.base, `${postHead('/a/api/send', ['Transfer-Encoding: chunked'])}${chunk.length.toString(16)}\r\n${chunk}\r\n`);
    assert.match(response, /^HTTP\/1\.1 413/);
});

// Opens one connection per address and sends each the same bytes.
const openFrom = (addresses, extra, body, { target = tracked.base, path: route = '/a/api/send' } = {}) => addresses.map((address) => {
    const { hostname, port } = new URL(target);
    const socket = net.connect(Number(port), hostname);
    socket.on('error', () => {});
    socket.write(`${postHead(route, [`X-Forwarded-For: ${address}`, ...extra])}${body}`);
    return socket;
});
const addressRange = (prefix, count) => Array.from({ length: count }, (_, i) => `${prefix}.${String(i + 1)}`);
const slotsFree = async (headers) => {
    const deadline = Date.now() + 3000;
    while ((await umamiPost(tracked.base, '/a/api/send', trackerEvent(), headers)).status !== 200) {
        assert.ok(Date.now() < deadline, 'in-flight slots were not released');
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
};

test('uploads beyond the in-flight cap get 503', async () => {
    const stalled = openFrom(addressRange('10.1.1', 64), ['Content-Length: 100'], '{');
    try {
        await new Promise((resolve) => setTimeout(resolve, 500));
        assert.equal((await umamiPost(tracked.base, '/a/api/send', trackerEvent())).status, 503);
    } finally {
        for (const socket of stalled) { socket.destroy(); }
    }
    await slotsFree();
});

test('one client cannot take every in-flight slot', async () => {
    const own = { 'X-Forwarded-For': '10.2.2.2' };
    const stalled = openFrom(Array.from({ length: 16 }, () => '10.2.2.2'), ['Content-Length: 100'], '{');
    try {
        await new Promise((resolve) => setTimeout(resolve, 500));
        assert.equal((await umamiPost(tracked.base, '/a/api/send', trackerEvent(), own)).status, 503, 'a 17th upload from one address was taken');
        assert.equal((await umamiPost(tracked.base, '/a/api/send', trackerEvent(), { 'X-Forwarded-For': '10.2.2.3' })).status, 200, 'another visitor was shut out');
    } finally {
        for (const socket of stalled) { socket.destroy(); }
    }
    await slotsFree(own);
});

test('recordings are capped at 8 at once, 4 per visitor', async () => {
    const record = async (address) => (await umamiPost(tracked.base, '/a/api/record', recording(), { 'X-Forwarded-For': address })).status;
    const stall = (addresses) => openFrom(addresses, ['Content-Length: 100'], '{', { path: '/a/api/record' });
    const stalled = stall(Array.from({ length: 4 }, () => '10.5.5.1'));
    try {
        await new Promise((resolve) => setTimeout(resolve, 300));
        assert.equal(await record('10.5.5.1'), 503, 'a 5th recording from one address was taken');
        assert.equal(await record('10.5.5.2'), 200, 'another visitor was shut out');
        stalled.push(...stall(Array.from({ length: 4 }, () => '10.5.5.3')));
        await new Promise((resolve) => setTimeout(resolve, 300));
        assert.equal(await record('10.5.5.4'), 503, 'a 9th recording was taken');
    } finally {
        for (const socket of stalled) { socket.destroy(); }
    }
});

test('bodies and replies sent a byte at a time cannot exhaust memory', async () => {
    const small = await serve({ ...trackedEnv, NODE_OPTIONS: '--max-old-space-size=128' }, TEST_CONFIG);
    const alive = async (after) => {
        const health = await fetch(`${small.base}/health`).catch(() => null);
        assert.equal(health?.status, 200, `the server died after ${after}:\n${small.log().slice(-300)}`);
    };
    const bytes = (count) => '1\r\n1\r\n'.repeat(count);
    const sockets = [];
    try {
        sockets.push(...openFrom(Array.from({ length: 16 }, () => '10.6.6.1'), ['Transfer-Encoding: chunked'], bytes(65_000), { target: small.base }));
        sockets.push(...openFrom(['10.6.6.1'], ['Transfer-Encoding: chunked'], bytes(900_000), { target: small.base, path: '/a/api/record' }));
        await new Promise((resolve) => setTimeout(resolve, 3000));
        await alive('tiny request chunks');
        const replies = await Promise.all(Array.from({ length: 16 }, () =>
            umamiPost(small.base, '/a/api/send', trackerEvent({ url: '/upstream-drip' }), { 'X-Forwarded-For': '10.6.6.2' }).then((res) => res.text(), () => '')));
        await alive('tiny reply chunks');
        assert.ok(replies.every((reply) => reply === '1'.repeat(60_000)), 'a reply sent in pieces was not put back together');
    } finally {
        for (const socket of sockets) { socket.destroy(); }
        await small.stop();
    }
});

test('a body nested too deeply to forward is refused without an error log', async () => {
    const nested = `[${'{"0":'.repeat(3000)}1${'}'.repeat(3000)}]`;
    for (const [path, type, field] of [['/a/api/send', 'event', 'url'], ['/a/api/record', 'record', 'events']]) {
        assert.equal((await umamiPost(tracked.base, path, `{"type":"${type}","payload":{"website":"${UMAMI_ID}","${field}":${nested}}}`)).status, 400, path);
    }
    await logsSettle();
    assert.equal(/"level":"ERROR"/.test(tracked.log()), false, 'a visitor wrote an error to the log');
});

test('Umami refusing events is logged once, with the status', async () => {
    const refused = await serve(trackedEnv, TEST_CONFIG);
    try {
        for (let beacon = 0; beacon < 2; beacon++) {
            assert.equal((await umamiPost(refused.base, '/a/api/send', trackerEvent({ url: '/upstream-400' }))).status, 400);
        }
        await logsSettle();
        assert.equal(refused.log().match(/refused with status 400/g)?.length, 1, 'the refusal was not logged exactly once');
    } finally {
        await refused.stop();
    }
});

test('a redirect from Umami is not followed', async () => {
    assert.equal((await umamiPost(tracked.base, '/a/api/send', trackerEvent({ url: '/upstream-redirect' }))).status, 502);
    assert.equal(umamiRequests.some((request) => request.url === '/base/followed'), false, 'the event was sent on to another address');
});

test('hanging up does not free a slot while Umami still holds the request', async () => {
    const body = JSON.stringify(trackerEvent({ url: '/upstream-hang' }));
    try {
        for (const prefix of ['10.3.1', '10.3.2', '10.3.3']) {
            const sockets = openFrom(addressRange(prefix, 40), [`Content-Length: ${String(body.length)}`], body);
            await new Promise((resolve) => setTimeout(resolve, 300));
            for (const socket of sockets) { socket.destroy(); }
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
        assert.equal(umamiHeld.length, 64, 'dropped connections let more requests through than the cap');
    } finally {
        for (const reply of umamiHeld.splice(0)) { reply.setHeader('Content-Type', 'application/json'); reply.end('{}'); }
    }
    await slotsFree();
});

test('upstream errors are not passed through', async () => {
    const failed = await umamiPost(tracked.base, '/a/api/send', trackerEvent({ url: '/upstream-500' }));
    assert.equal(failed.status, 502);
    assert.equal((await failed.text()).includes('boom'), false, 'Umami\'s error page reached the visitor');
    const refused = await umamiPost(tracked.base, '/a/api/send', trackerEvent({ url: '/upstream-400' }));
    assert.equal(refused.status, 400);
    assert.equal(refused.headers.get('cache-control'), 'no-store');
    assert.equal((await refused.text()).includes('bad'), false, 'Umami\'s error body reached the visitor');
    assert.notEqual(refused.headers.get('content-type'), 'text/html; charset=utf-8');
});

test('an oversized upstream reply is refused', async () => {
    assert.equal((await umamiPost(tracked.base, '/a/api/send', trackerEvent({ url: '/upstream-huge' }))).status, 502);
});

test('a reply that is not what Umami sends is neither served nor cached', async () => {
    assert.equal((await umamiPost(tracked.base, '/a/api/send', trackerEvent({ url: '/upstream-html' }))).status, 502);
    const usual = umamiConfigReply;
    try {
        for (const reply of [{ status: 200, type: 'text/html' }, { status: 200, type: 'application/javascript' }, { status: 204, type: usual.type }, { status: 404, type: usual.type }]) {
            umamiConfigReply = reply;
            const res = await fetch(`${tracked.base}/a/api/websites/${UMAMI_ID}/recorder`);
            assert.equal(res.status, 502, `${JSON.stringify(reply)} was served as the recorder's settings`);
            assert.equal(res.headers.get('cache-control'), 'no-store');
        }
    } finally {
        umamiConfigReply = usual;
    }
});

test('an Umami that fails on and off logs at most one warning a minute', async () => {
    const warnings = () => tracked.log().match(/Umami proxy request failed/g)?.length ?? 0;
    await logsSettle();
    const before = warnings();
    for (let round = 0; round < 3; round++) {
        await umamiPost(tracked.base, '/a/api/send', trackerEvent({ url: '/upstream-huge' }));
        await umamiPost(tracked.base, '/a/api/send', trackerEvent());
    }
    await logsSettle();
    assert.ok(warnings() - before <= 1, `${String(warnings() - before)} warnings for 3 failures`);
});

test('no spelling of a proxy path puts its refusals in the default log', async () => {
    const plain = { 'Content-Type': 'text/plain' };
    assert.equal((await umamiPost(tracked.base, '/A/api/send', 'x', plain)).status, 415);
    assert.equal((await umamiPost(tracked.base, '/a/api/send/', 'x', plain)).status, 415);
    // A request line may carry a full URL; Express routes it by its path.
    const { response } = await rawExchange(tracked.base, 'POST http://smoke.example/a/api/send HTTP/1.1\r\nHost: smoke.example\r\nContent-Length: 0\r\n\r\n');
    assert.match(response, /^HTTP\/1\.1 415/);
    await logsSettle();
    assert.equal(/"statusCode":415/.test(tracked.log()), false, 'a client-paced 415 reached the default log');
});

test('every event in the markup is accepted with all its data', async () => {
    const unescape = (text) => text.replaceAll('&quot;', '"').replaceAll('&#39;', "'").replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
    let count = 0;
    for (const target of [tracked.base, everyLink.base]) {
        for (const page of ['/', '/nope']) {
            const html = await (await fetch(`${target}${page}`, { headers: { Accept: 'text/html' } })).text();
            for (const [tag, name] of html.matchAll(/<[^>]* data-umami-event="([^"]*)"[^>]*>/g)) {
                // Built as Umami's tracker builds it.
                const data = Object.fromEntries([...tag.matchAll(/ data-umami-event-([\w-]+)="([^"]*)"/g)].map(([, key, value]) => [key, unescape(value)]));
                count++;
                const res = await umamiPost(target, '/a/api/send', trackerEvent({ name, data }), { 'X-Forwarded-For': `10.20.${String(count >> 8)}.${String(count & 255)}` });
                assert.equal(res.status, 200, `${tag} was refused`);
                assert.deepEqual([lastForwarded().payload.name, lastForwarded().payload.data], [name, data], tag);
            }
        }
    }
    assert.ok(count > 40, `only ${String(count)} events found`);
});

test('every event the page scripts send is accepted with all its data', async () => {
    for (const [name, data] of [
        ['copy-address', { server: 'smoke_test', result: 'copied' }], ['copy-address', { server: 'smoke_test', result: 'failed' }],
        ['section', { section: 'servers' }], ['section', { section: 'mode-smoke-featured' }], ['section', { section: 'rules' }],
        ['theme', { theme: 'device' }], ['theme', { theme: 'light' }], ['theme', { theme: 'dark' }], ['menu-open', undefined],
        ['status-error', { reason: 'API responded 502' }], ['status-error', { reason: 'NetworkError when attempting to fetch resource.' }], ['status-error', { reason: 'Délai dépassé 時間切れ' }],
        ...['online', 'offline', 'pending', 'unknown'].map((state) => ['connect', { server: 'smoke_test', state, players: '0' }]),
    ]) {
        assert.equal((await umamiPost(tracked.base, '/a/api/send', trackerEvent({ name, data }))).status, 200, name);
        assert.deepEqual([lastForwarded().payload.name, lastForwarded().payload.data], [name, data]);
    }
});

test('a malformed session token is dropped', async () => {
    for (const token of ['not a token', 'a.b', `${'a'.repeat(5000)}.b.c`]) {
        await umamiPost(tracked.base, '/a/api/send', trackerEvent(), { 'x-umami-cache': token });
        assert.equal(umamiRequests.at(-1).headers['x-umami-cache'], undefined, `${token.slice(0, 20)} was forwarded`);
    }
});
