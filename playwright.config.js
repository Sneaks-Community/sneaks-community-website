import { defineConfig, devices } from '@playwright/test';

import { SITE_PORT, UMAMI_ID, UMAMI_PORT } from './e2e/site.mjs';

// Browser tests against the built site (npm run build first) and a stand-in Umami; README "Tests".
// CI runs them in mcr.microsoft.com/playwright:v1.66.1-noble: keep that tag equal to @playwright/test.
export default defineConfig({
    testDir: 'e2e',
    // One stub records every test's events, so tests run one at a time.
    workers: 1,
    forbidOnly: Boolean(process.env.CI),
    retries: process.env.CI ? 1 : 0,
    reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
    use: {
        ...devices['Desktop Chrome'],
        baseURL: `http://127.0.0.1:${String(SITE_PORT)}`,
        viewport: { width: 1280, height: 900 },
        trace: 'retain-on-failure',
    },
    webServer: [
        {
            command: 'node e2e/umami-stub.mjs',
            url: `http://127.0.0.1:${String(UMAMI_PORT)}/__requests`,
            reuseExistingServer: !process.env.CI,
        },
        {
            command: 'node dist/index.js',
            url: `http://127.0.0.1:${String(SITE_PORT)}/health`,
            reuseExistingServer: !process.env.CI,
            // The site logs startup failures to stdout, which Playwright hides by default.
            stdout: 'pipe',
            env: {
                NODE_ENV: 'production',
                PORT: String(SITE_PORT),
                LOG_LEVEL: 'warn',
                CONFIG_PATH: 'e2e/config.json',
                COMMUNITY_NAME: 'E2E Community',
                SITE_URL: `http://127.0.0.1:${String(SITE_PORT)}`,
                DISCORD_LINK: 'https://discord.gg/e2etest',
                STEAM_LINK: 'https://steamcommunity.com/groups/e2e',
                // Nothing listens there, so the tests never reach Discord.
                DISCORD_API_URL: 'http://127.0.0.1:9',
                UMAMI_URL: `http://127.0.0.1:${String(UMAMI_PORT)}`,
                UMAMI_WEBSITE_ID: UMAMI_ID,
            },
        },
    ],
});
