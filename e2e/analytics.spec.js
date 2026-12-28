import { expect, test } from '@playwright/test';

import { UMAMI_ID, UMAMI_PORT } from './site.mjs';

// What the site forwarded to Umami, oldest first. Each beacon has passed the proxy's ingest policy.
const STUB = `http://127.0.0.1:${String(UMAMI_PORT)}/__requests`;
const forwarded = async () => (await (await fetch(STUB)).json()).map((request) => request.body);
const events = async (name) => (await forwarded()).filter((beacon) => beacon.type === 'event' && beacon.payload.name === name);
const eventData = async (name) => (await events(name)).map((beacon) => beacon.payload.data);
const pageviews = async () => (await forwarded()).filter((beacon) => beacon.type === 'event' && beacon.payload.name === undefined);

// Scrolls to the bottom and back in steps, so the scroll spy passes every section.
const scrollThrough = async (page) => {
    const height = await page.evaluate(() => document.documentElement.scrollHeight);
    for (let top = 0; top <= height; top += 250) {
        await page.evaluate((y) => { window.scrollTo(0, y); }, top);
        await page.waitForTimeout(80);
    }
    for (let top = height; top >= 0; top -= 500) {
        await page.evaluate((y) => { window.scrollTo(0, y); }, top);
        await page.waitForTimeout(80);
    }
};

test.beforeEach(async ({ context, baseURL }) => {
    await fetch(STUB, { method: 'DELETE' });
    // Only this site loads; the Discord and Steam links open popups that go nowhere.
    await context.route((url) => !url.href.startsWith(baseURL), (route) => route.abort());
});

test('scrolling the whole page records one pageview', async ({ page }) => {
    await page.goto('/');
    await expect.poll(async () => (await pageviews()).length).toBe(1);
    await scrollThrough(page);
    await page.waitForTimeout(1000);
    const views = await pageviews();
    expect(views).toHaveLength(1);
    expect(views[0].payload.website).toBe(UMAMI_ID);
    expect(new URL(views[0].payload.url).hash).toBe('');
});

test('clicks carry their event data', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.goto('/');
    const connect = page.locator('.row-connect').first();
    await expect(connect).toHaveAttribute('data-umami-event-state', /.+/);
    // Umami records the click first; stopping steam:// keeps Chrome's open-app prompt off the tab.
    await connect.evaluate((link) => {
        link.addEventListener('click', (event) => { event.preventDefault(); }, { once: true });
        link.click();
    });
    await page.locator('.copy-ip').first().click();
    await page.locator('a.nav-cta').click();
    await page.locator('#link-steam-footer').click();
    await page.locator('a.nav-link[href="#rules"]').click();

    await expect.poll(() => eventData('connect')).toEqual([{ server: 'e2e_one', mode: 'surf', state: expect.any(String), players: expect.any(String) }]);
    await expect.poll(() => eventData('copy-address')).toEqual([{ server: 'e2e_one', result: 'copied' }]);
    await expect.poll(() => eventData('join-discord')).toEqual([{ placement: 'nav' }]);
    await expect.poll(() => eventData('outbound')).toEqual([{ link: 'steam', placement: 'footer' }]);
    await expect.poll(() => eventData('nav')).toEqual([{ to: 'rules', placement: 'nav' }]);
});

test('each section counts once per page view', async ({ page }) => {
    await page.goto('/');
    await scrollThrough(page);
    await scrollThrough(page);
    await page.waitForTimeout(1000);
    const reached = (await eventData('section')).map((data) => data.section);
    expect(reached).toContain('servers');
    expect(new Set(reached).size).toBe(reached.length);
    const ids = await page.evaluate(() => [...document.querySelectorAll('header[id], section[id], .group[id]')].map((el) => el.id));
    for (const id of reached) { expect(ids).toContain(id); }
});

test('theme presses and the phone menu are events', async ({ page }) => {
    await page.goto('/');
    await page.locator('button.theme-desk').click();
    await expect.poll(() => eventData('theme')).toEqual([{ theme: 'light' }]);
    await page.setViewportSize({ width: 400, height: 800 });
    await page.locator('#mobileMenuBtn').click();
    await expect.poll(async () => (await events('menu-open')).length).toBe(1);
});

test('visit properties go out once the page has loaded', async ({ page }) => {
    await page.goto('/');
    await expect.poll(async () => (await forwarded()).filter((beacon) => beacon.type === 'identify').map((beacon) => beacon.payload.data))
        .toEqual([{ theme: 'device', colorScheme: 'light', reducedMotion: false }]);
});

test('a live-status outage sends one status-error', async ({ page }) => {
    await page.route('**/api/status', (route) => route.abort());
    await page.goto('/');
    await expect.poll(async () => (await events('status-error')).length, { timeout: 10_000 }).toBe(1);
    // Retries follow every 5 s; none of them sends another.
    await page.waitForTimeout(6000);
    const reports = await eventData('status-error');
    expect(reports).toHaveLength(1);
    expect(reports[0].reason).toEqual(expect.any(String));
});

test('page scripts start while the tracker hangs', async ({ page }) => {
    // Never answered, as with an Umami that stopped responding.
    await page.route('**/a/script.js', () => {});
    await page.goto('/', { waitUntil: 'commit' });
    await expect(page.locator('button.theme-desk')).toHaveAttribute('aria-label', 'Switch to light theme', { timeout: 2000 });
    await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('every request stays on this site, and events reach Umami through the proxy', async ({ page, baseURL }) => {
    const requested = [];
    page.on('request', (request) => { requested.push(request.url()); });
    await page.goto('/');
    await scrollThrough(page);
    await expect.poll(async () => (await pageviews()).length).toBe(1);
    expect(requested.filter((url) => !url.startsWith(baseURL))).toEqual([]);
    expect(requested).toContain(`${baseURL}/a/api/send`);
    expect(requested.some((url) => url.startsWith(`${baseURL}/a/script.js`))).toBe(true);
});

test('an outage that starts before the tracker loads is still reported', async ({ page }) => {
    await page.route('**/api/status', (route) => route.abort());
    // The tracker arrives late, after the first status request has already failed.
    await page.route('**/a/script.js', async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        await route.continue();
    });
    await page.goto('/');
    await expect.poll(async () => (await events('status-error')).length, { timeout: 12_000 }).toBe(1);
});

test('what a browser sends reaches Umami unchanged', async ({ page, baseURL }) => {
    const sent = [];
    page.on('request', (request) => {
        if (request.url() === `${baseURL}/a/api/send`) { sent.push(request.postDataJSON()); }
    });
    await page.goto('/?utm_source=discord&utm_campaign=caf%C3%A9', { referer: 'https://www.google.com/' });
    await expect.poll(() => sent.length).toBeGreaterThan(1);
    await scrollThrough(page);
    await page.locator('.copy-ip').first().click();
    await page.evaluate(() => { setTimeout(() => { throw new Error('e2e error'); }); });
    await expect.poll(async () => (await forwarded()).some((beacon) => beacon.type === 'error')).toBe(true);
    // The first page's Web Vitals go out as it is left.
    await page.goto('/old%20page?x=1');
    await expect.poll(async () => (await pageviews()).length).toBe(2);
    await page.waitForTimeout(500);

    // The proxy leaves these out (tags to environment are unused here) or, for the time, sets its own.
    const leftOut = ['duration', 'timestamp', 'tags', 'release', 'environment'];
    const comparable = ({ type, payload }) => ({ type, payload: Object.fromEntries(Object.entries(payload).filter(([key]) => !leftOut.includes(key))) });
    expect(sent.map((beacon) => beacon.type)).toEqual(expect.arrayContaining(['event', 'identify', 'error']));
    expect((await forwarded()).map(comparable)).toEqual(expect.arrayContaining(sent.map(comparable)));
});

test('outside sites learn this site\'s address and nothing more', async ({ page, context, baseURL }) => {
    await page.goto('/?private=1');
    const visit = context.waitForEvent('request', (request) => request.url().startsWith('https://discord.gg/'));
    await page.locator('a.nav-cta').click();
    expect((await visit).headers().referer).toBe(`${baseURL}/`);
});
