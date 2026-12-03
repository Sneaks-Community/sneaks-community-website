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
        { title: 'No icon', rules: [{ title: 'Only', description: 'Alone' }] },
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
    res.end(JSON.stringify(DISCORD_REPLY));
});

let child;
let childEnv;
let base;
let temporaryDirectory;
let output = '';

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

before(async () => {
    temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'snksrv-smoke-'));
    const configPath = path.join(temporaryDirectory, 'config.json');
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- own temp dir
    fs.writeFileSync(configPath, JSON.stringify(TEST_CONFIG));

    await new Promise((resolve) => { discordStub.listen(0, '127.0.0.1', resolve); });
    const discordApiUrl = `http://127.0.0.1:${String(discordStub.address().port)}`;

    const port = await freePort();
    base = `http://127.0.0.1:${String(port)}`;
    childEnv = {
        ...process.env,
        PORT: String(port),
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
        ABOUT_PARAGRAPH_1: '',
        ABOUT_PARAGRAPH_2: '',
        SITE_URL: 'https://smoke.example',
        LOG_LEVEL: 'warn',
        NODE_ENV: 'production',
        DISCORD_LINK: 'https://discord.gg/smoketest',
        DISCORD_API_URL: discordApiUrl,
    };
    child = spawn(process.execPath, ['dist/index.js'], { cwd: root, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });

    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });

    let exited = false;
    child.on('exit', (code) => { exited = true; output += `\n[server exited early with code ${String(code)}]`; });

    // Poll rather than assume a fixed startup delay.
    const deadline = Date.now() + 20_000;
    for (;;) {
        assert.ok(!exited, `server did not stay up:\n${output}`);
        try {
            const res = await fetch(`${base}/health`);
            if (res.ok) { break; }
        } catch { /* not listening yet */ }
        assert.ok(Date.now() < deadline, `server did not become ready in 20s:\n${output}`);
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
});

after(async () => {
    if (child && child.exitCode === null) {
        const exited = new Promise((resolve) => child.once('exit', resolve));
        child.kill('SIGTERM');
        const timer = setTimeout(() => { child.kill('SIGKILL'); }, 10_000);
        await exited;
        clearTimeout(timer);
    }
    if (temporaryDirectory) {
        fs.rmSync(temporaryDirectory, { recursive: true, force: true });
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
    // A short grid grows when the cards arrive, pushing every #fragment below it out of reach.
    const skeletons = [...body.matchAll(/animate-pulse/g)].length;
    assert.equal(skeletons, TEST_CONFIG.servers.length, 'skeleton count does not match configured servers');
});

test('GET /icons.svg serves the sprite built from public/icons/', async () => {
    const res = await fetch(`${base}/icons.svg`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /image\/svg\+xml/);
    const body = await res.text();
    const symbols = [...body.matchAll(/<symbol id="icon-[a-z0-9-]+"/g)].length;
    const files = fs.readdirSync(path.join(root, 'public', 'icons')).filter((f) => f.endsWith('.svg')).length;
    assert.equal(symbols, files, 'sprite symbol count does not match public/icons/');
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
    for (const key of ['id', 'name', 'map', 'players', 'maxplayers', 'status', 'host', 'port']) {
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
    while (!reason.test(output)) {
        assert.ok(Date.now() < deadline, `no query failure reason logged:\n${output}`);
        await new Promise((resolve) => setTimeout(resolve, 100));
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
    assert.deepEqual(discordRequests, ['/invites/smoketest?with_counts=true']);
});

test('the nav links only to sections that render', async () => {
    const body = await (await fetch(`${base}/`)).text();
    assert.equal(body.includes('href="#community"'), false, 'the nav still links to the community section');
    // Servers and Rules: the test config has rules but no About copy or resource links.
    assert.equal([...body.matchAll(/class="nav-link/g)].length, 2, 'nav links do not match the rendered sections');
    assert.equal([...body.matchAll(/data-theme-toggle/g)].length, 2, 'expected a desktop and a menu theme toggle');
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
    for (const id of ['link-twitch-community', 'link-github-community', 'link-twitch-footer', 'link-github-footer', 'resources']) {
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

test('server names and addresses are in the HTML before any script runs', async () => {
    const body = await (await fetch(`${base}/`)).text();
    const grid = /<div id="server-grid"[^>]*>([\s\S]*?)<\/div>\s*<p id="copy-status"/.exec(body)[1];
    assert.ok(grid.includes('Smoke &amp; Test &lt;Server&gt;'), 'configured name missing or unescaped');
    assert.equal(grid.includes('<Server>'), false, 'server name was injected as raw HTML');
    assert.ok(grid.includes('127.0.0.1:1') && grid.includes('127.0.0.1:2'), 'connect address missing');
    assert.ok(grid.includes('smoke_unnamed'), 'a server without a name should show its id');
    assert.ok(grid.includes('>2024</p>'), 'a numeric name should show as text');
    assert.ok(grid.includes('data-name="Smoke &amp; Test &lt;Server&gt;" data-host="127.0.0.1" data-port="1"'), 'placeholders must carry what the status-failure fallback renders from');
    assert.equal([...grid.matchAll(/motion-safe:animate-pulse/g)].length, TEST_CONFIG.servers.length, 'placeholders must pulse only when motion is allowed');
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

test('rule groups come from config.json, numbered and escaped', async () => {
    const body = await (await fetch(`${base}/`)).text();
    const rules = /<section id="rules"[\s\S]*?<\/section>/.exec(body)?.[0];
    assert.ok(rules, 'the Rules section is missing');
    assert.ok(rules.includes('Be &lt;i&gt;nice&lt;/i&gt;') && rules.includes('First &amp; foremost'), 'rule text missing or unescaped');
    assert.equal(rules.includes('<i>nice</i>'), false, 'rule text was injected as raw HTML');
    assert.deepEqual([...rules.matchAll(/>(\d+)<\/div>/g)].map((m) => m[1]), ['1', '2', '1'], 'each group numbers its own rules from 1');
    assert.equal([...rules.matchAll(/icons\.svg#icon-/g)].length, 2, 'only the group with an icon (plus the report link) shows one');
    assert.equal(body.includes('Account Sharing'), false, 'a built-in rule is still in the page');
    assert.ok(body.includes('href="#rules"'), 'the nav lost its Rules link');
});

test('the server refuses to start on a rule with no description', async () => {
    const configPath = path.join(temporaryDirectory, 'bad-rule.json');
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- own temp dir
    fs.writeFileSync(configPath, JSON.stringify({ ...TEST_CONFIG, ruleGroups: [{ title: 'x', rules: [{ title: 'y' }] }] }));
    const { code, log } = await startup({ ...childEnv, CONFIG_PATH: configPath });
    assert.equal(code, 1);
    assert.match(log, /ruleGroups\[0\]\.rules\[0\]\.description/);
});
