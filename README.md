# Sneak's Community Website

A highly configurable & lightweight static landing page designed for [Sneak's Community](https://snksrv.com), open sourced for anyone interested. Features live server status fetching, theming (light/dark mode), responsive layout, and Discord community link.

![Homepage hero](docs/images/hero-split.webp)
![Live server list](docs/images/servers-split.webp)

## Features

- **Server Status Dashboard:** Automatically pings a list of configurable servers via GameDig ([supported games](https://github.com/gamedig/node-gamedig/blob/master/GAMES_LIST.md)) to query live status, player counts, and maps.
- **Configurable External Links:** Manage social media, community platforms, and the Discord invite link through environment variables.
- **Dark/Light Mode Theme:** Follows the device's light or dark setting; one button cycles through light, dark and back to the device.
- **Caching Mechanism:** Implements data caching to avoid spamming server queries.
- **JSON Status Endpoint:** Exposes a `/api/status` JSON endpoint for live server status queries.

## Getting Started

### Prerequisites

- Node.js (v26+)

### Environment Variables

Configure your environment by setting properties in your `.env` file (see `.env.example`).

> [!NOTE]
> These values are read **at container start** and injected into the page templates — so on a
> precompiled Docker image you only need to change the env and restart (`docker compose up -d`),
> **no rebuild required**. `COMMUNITY_NAME` and `SITE_URL` are required. Nothing else defaults to
> another community's identity: an unset link hides its buttons, and unset copy is left out of the page.

| Variable | Purpose | Default |
| --- | --- | --- |
| `NODE_ENV` | Node environment (`production` / `development`) | *unset* (anything but `development` behaves as production) |
| `PORT` | Port to listen on | `3000` |
| `CONFIG_PATH` | Path to the server list JSON | `config/config.json` |
| `LOG_LEVEL` | Pino log level | `info` (`debug` when `NODE_ENV=development`) |
| `COMMUNITY_NAME` | Community name used in the title, headings and footer | *required* |
| `COMMUNITY_ESTABLISHED` | Founding year used in the OG image alt text and as `foundingDate` in structured data | *unset* (omitted) |
| `COMMUNITY_ALIAS` | Short name people use for the community (e.g. `snksrv`); given to search engines as `alternateName` in structured data | *unset* (omitted) |
| `META_TITLE` | Page title, also used as the OpenGraph/Twitter title | `COMMUNITY_NAME` |
| `SITE_URL` | Canonical site origin (no trailing slash); fills canonical/OpenGraph/Twitter URLs, the absolute `og:image`, and `robots.txt` / `sitemap.xml` | *required* (the app won't start without it) |
| `META_DESCRIPTION` | SEO meta description (also OpenGraph/Twitter description and the structured data `description`) | *unset* (tags omitted) |
| `HERO_TAGLINE` | The line under the community name at the top of the page | *unset* (omitted) |
| `ABOUT_PARAGRAPH_1` / `ABOUT_PARAGRAPH_2` | The first two paragraphs of the About section | *unset* (omitted; the whole section too if `globalReach` is also unset) |
| `STEAM_LINK` | Steam group/community link | *unset* (hidden) |
| `TWITCH_LINK` | Twitch channel link | *unset* (hidden) |
| `GITHUB_LINK` | GitHub organization/repo link | *unset* (hidden) |
| `DISCORD_LINK` | Discord invite used by the Join Discord buttons and the Discord band. An invite link (`discord.gg/<code>`) also enables [live member counts](#live-discord-member-counts) | *unset* (Discord buttons and band hidden) |
| `DISCORD_API_URL` | Base URL the member counts are fetched from; only the tests change it | `https://discord.com/api/v10` |
| `STATS_LINK` | "Player statistics" resource link | *unset* (link hidden; the Resources section too if `BANS_LINK` is also unset) |
| `BANS_LINK` | "Ban list" resource link | *unset* (link hidden) |
| `STATS_DESCRIPTION` / `BANS_DESCRIPTION` | Text under the "Player statistics" / "Ban list" link title | *unset* (title only) |
| `ALLOWED_ORIGINS` | Comma-separated CORS allow-list | `http://localhost:3000` |
| `CLIENT_IP_HEADER` | Name of the header your proxy puts the real client IP in; see [Client IP resolution](#client-ip-resolution) | *unset* (TCP peer address) |

Every `*_LINK` must be an absolute `http://` or `https://` URL. `STATS_LINK` and `BANS_LINK` (and `joinHelp.link.url` in
`config.json`) may also be a path on this site, such as `/stats`. Anything else stops the app at startup with an error naming the setting.

### Client IP resolution

`CLIENT_IP_HEADER` names the header the rate limiter reads the visitor's
address from:

| Value | Use it when |
| --- | --- |
| *unset* (default) | Nothing fronts the app, so the TCP peer address is used and no header is consulted. |
| `X-Forwarded-For` | A reverse proxy (nginx, Caddy, Traefik, HAProxy) appends to this chain, which is read from the right. |
| `X-Real-IP` | Your proxy publishes a single-IP header, which is unambiguous and preferable where available. |
| `CF-Connecting-IP` | Cloudflare fronts the app and overwrites this header at its edge. |

> [!WARNING]
> Whichever header you name, the app must be reachable only through the upstream that sets it, or a
> visitor can send it themselves. Values that are not a single IP address are ignored and the peer
> address is used instead.

### Live Discord member counts

When `DISCORD_LINK` is an invite link (`discord.gg/<code>` or `discord.com/invite/<code>`), two
live numbers appear. The Discord band's heading says how many people are online ("312 people are in
Discord right now."), the line under it gives the member total, and the Join Discord buttons carry the
total as a small chip. The numbers are part of the page when it is served, so they show without
waiting for any script. Without them the band reads "Join us on Discord." and the chips are left out.
Use an invite that never expires.

The server asks Discord's public invite endpoint every 10 minutes, on its own timer; no token is
needed. Visitors' browsers never contact Discord, and no request to this app can trigger or alter
that call. `/api/status` exposes only those two numbers, as `discord: { online, members }`, or
`discord: null` when the link is not an invite or Discord has been unreachable for an hour.

### Server Configuration

> [!WARNING]
> HTTPS IS REQUIRED TO RUN THIS WEB APP PROPERLY

Game servers are configured in `config/config.json`. Copy the `config.json.example` file and update with your actual server(s) details. **This file is required for the web app to run!**

```bash
cp config/config.json.example config/config.json
```

Example `config/config.json`:

```json
{
  "serversHeading": "CS:GO SERVERS",
  "joinHelp": {
    "text": "These servers run CS:GO. Install it free on Steam, then click a server to join.",
    "link": { "label": "Get it on Steam", "url": "https://store.steampowered.com/app/4465480/" }
  },
  "aboutHeading": "OVER A DECADE OF GAMING.",
  "globalReach": "Servers in the US with an international community.",
  "modes": [
    { "id": "surf", "title": "Surf", "description": "Surf triangles on over 1000 maps. Tiers 1-6." }
  ],
  "ruleGroups": [
    {
      "title": "Community Rules",
      "rules": [
        { "title": "Respect", "description": "Be considerate. Friendly banter is normal, but abuse is not tolerated." }
      ]
    }
  ],
  "servers": [
    {
      "id": "surf_tier1",
      "host": "127.0.0.1",
      "port": 27015,
      "type": "csgo",
      "name": "Tier 1 Surf",
      "mode": "surf"
    }
  ]
}
```

Only `servers` is required. The other keys fill parts of the page and are left out when absent:

| Key | Fills | When absent |
| --- | --- | --- |
| `serversHeading` | The heading above the server list | `SERVERS` |
| `joinHelp` | A line under the servers heading on how to join: `text`, plus an optional `link` with a `label` and `url` shown after it | Omitted |
| `aboutHeading` | The heading of the About section | `ABOUT` |
| `globalReach` | The last paragraph of the About section | Omitted |
| `modes` | The game modes. Each has an `id` (lowercase letters, digits and hyphens, unique), a `title` and a `description`. A server joins a mode by naming its `id` in the server's `mode`. Modes with an image (see [Images](#images)) get their own server group. An `icon` key is accepted and ignored | One plain server list |
| `moreModes` | The group holding servers whose mode has no image: an optional `title` (the heading) and `description` (the line under it) | `More modes`, over a list of those modes' titles |
| `ruleGroups` | The Rules section: each group has a `title` and a numbered list of `rules`, each with a `title` and `description`. An `icon` from older configs is accepted and ignored | Rules section and its nav links hidden |

`config/config.json.example` has the full set used on snksrv.com.

> [!IMPORTANT]
> Upgrading from 2.x: every entry in `modes` now needs an `id`, and the app refuses to start without one (the error names the entry, e.g. `modes[0].id`). Add an `id` to each mode, then a `mode` to each server that belongs to one.

#### Images

Images are optional and found by file name in `user-assets/` when the app starts; restart it after adding or removing one. There are no config keys for them.

| File | Shows |
| --- | --- |
| `modes/<id>.svg`, or `modes/<id>-800.webp`, `-1600.webp`, `-2560.webp` | The panel beside that mode's servers. Any of the WebP widths may be present; browsers pick the best fit. The caption covers the bottom quarter; below 901 px wide it becomes a short strip above the servers, the caption over a band of image |
| `hero.svg`, or `hero-1600.webp` with an optional `hero-2560.webp` | The large image beside the community name, on desktop only. Phones never download it. Shows a roughly square center crop that fades out on the left and bottom (dark theme) or from the top-right corner outward (light theme) |

A mode with an image is featured: its servers get their own group with the image, and its title appears in the hero. Servers of every other mode go in a last group named More modes. With no mode images the servers form one plain list. Every featured mode adds a word to the hero, and about 3 to 4 fit. An SVG wins over WebP files of the same name.

Keep WebP files small, since they load on every desktop visit: at most 50 KB at 800 px wide, 150 KB at 1600 px and 300 KB at 2560 px (quality around 75 is usually enough). Encode them from a lossless screenshot (PNG, 2560 px wide or more).

### Docker Deployment

When running with Docker Compose, `config/config.json` is mounted as a read-only volume:

```bash
docker compose up -d --build
```

Update `config/config.json` directly (not the `.example` file) and restart the container:

```bash
docker compose restart web
```

#### Container Image

The [`Dockerfile`](Dockerfile) is a distroless (`gcr.io/distroless/nodejs`) multi-stage build. The image runs as the built-in non-root user (uid 65532) and is published as `latest`, `<version>` and `dev`. The `-nonroot` tags (`latest-nonroot`, `<version>-nonroot`, `dev-nonroot`) point at the same image and are kept for existing deployments.

Build it locally with:

```bash
docker build -t sneaks-community-website .
```

The mounted `config/` and `user-assets/` must be readable by uid 65532. If you need the container to run as root, set `user: "0"` in [`docker-compose.yml`](docker-compose.yml) or pass `--user 0` to `docker run`.

#### Hot-Loading Custom Assets

The Docker Compose setup includes a `user-assets/` volume mount that allows you to add, remove, or modify static assets without rebuilding the Docker image. Files in `user-assets/` take precedence over built-in files in the `public/` directory.

#### Custom Logo

To replace the default crosshair icon in the header with your own logo, place an image file named `logo.svg`, `logo.webp`, or `logo.png` in the `user-assets/` directory. The site will automatically detect and use your logo on page load. It is also the logo search engines see in the page's structured data; without one, `og-image.png` is used.

Recommended size: 64x64 pixels or larger. Transparent backgrounds work best.

To comply with Open Graph Protocol standards, and to have a nice looking embed, including your desired logo in `user-assets/` folder as `/og-image.png` at 1200x630 px is also recommended.

#### Icons

Icons live one per file in `public/icons/` as plain, renderable SVGs. At startup they are
concatenated into a single sprite served at `/icons.svg` and referenced from the markup as
`<use href="/icons.svg#icon-<filename>"/>`. The server adds a content hash (`/icons.svg?v=<hash>#...`)
when it renders the page, so the sprite is cached for a year and a changed icon needs no cache purge. To add an icon, drop `name.svg` into
`public/icons/` and reference `#icon-name`; no build step is involved. `npm test` checks that every
reference resolves to a file.

### Tests

`npm test` runs the Node built-in test runner: a smoke test that boots the built server on a free
port against a throwaway config (via `CONFIG_PATH`, so your own `config/config.json` is untouched)
and checks `/`, `/icons.svg`, `/api/status`, the Discord counts (against a local stand-in, never
Discord itself), the HTML/JSON 404 split and `/health`, plus a check
that every icon reference resolves to a file. Run `npm run build` first, since the smoke test
executes `dist/index.js`. Takes ~10 s, most of it GameDig timing out against the unreachable test
server on purpose.

### Build & Run

1. Build the backend using esbuild.
```bash
npm run build
```

2. Start the production backend server.
```bash
npm run start
```
