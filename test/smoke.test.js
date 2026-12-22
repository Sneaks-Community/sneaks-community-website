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
        if (proc.exitCode !== null) { return; }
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
});

after(async () => {
    await Promise.all([main?.stop(), plain?.stop()]);
    if (temporaryDirectory) {
        fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
    for (const created of createdPaths.toReversed()) {
        fs.rmSync(created, { recursive: true, force: true });
    }
    discordStub.closeAllConnections();
    discordStub.close();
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
    assert.ok(body.includes('<a class="also" href="#more-modes">Also running<b>Retakes</b></a>'), 'the hero does not link to the other modes');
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
