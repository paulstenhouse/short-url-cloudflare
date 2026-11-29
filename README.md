# Short URL Service with Admin Panel

A Cloudflare-powered short URL service with D1 database, analytics tracking, and an admin panel. Built for self-hosting with serverless infrastructure.

## Features

- **URL Shortening**: Convert long URLs to short, memorable codes
- **Admin Panel**: Served by the Worker at `/admin`, protected by an admin key sent as an `Authorization: Bearer` header
- **Analytics**: Click tracking with country/region/city-level location, privacy-preserving IP handling and automatic retention
- **Pagination & Filtering**: Efficient data browsing with search and filters
- **Optional React SPA**: `src/` also contains a React + shadcn/ui admin that talks to the same API

## Project Structure

```
├── src/
│   ├── worker.js            # Cloudflare Worker entry (redirects, API, auth, cron)
│   ├── worker/
│   │   ├── security.js      # escaping, validation, auth and privacy helpers
│   │   └── pages.js         # /admin and /analytics HTML, CSS and client JS
│   ├── components/          # React SPA components
│   ├── lib/api.ts           # React SPA API client
│   └── App.tsx              # React SPA entry
├── test/                    # Worker tests (vitest + Workers runtime)
├── migrations/              # D1 database migrations
├── .dev.vars.example        # Local secrets template
└── wrangler.toml            # Cloudflare configuration (no secrets)
```

## Installation & Setup

### One-Command Setup (Recommended)

```bash
git clone [your-repo-url]
cd short-url-cloudflare
npm install
npm run setup
```

**Prerequisites:** Node.js 20+ and a Cloudflare account (the CLI handles authentication).

The CLI creates the D1 database, applies migrations, deploys the Worker, generates a random 32-byte admin key and stores it with `wrangler secret put ADMIN_KEY` (plus a random `IP_HASH_SALT`). The key is printed **once** in the terminal; it is not written to `wrangler.toml` or `SETUP_COMPLETE.md`, so save it in a password manager.

### Manual Setup

#### 1. Install dependencies
```bash
npm install
```

#### 2. Create the D1 database
```bash
npm run db:create            # copy the printed database_id into wrangler.toml
npm run db:migrate:remote    # apply migrations to the remote database
```

#### 3. Configure
Edit `wrangler.toml`:
- `name`, `database_name` and `database_id`
- `DEFAULT_REDIRECT`, `DEFAULT_TIMEZONE`, `ANALYTICS_RETENTION_DAYS`
- the rate-limit values and the `[[ratelimits]]` binding

#### 4. Set secrets
Secrets are never stored in `wrangler.toml`.

```bash
# Generate a key (32 random bytes)
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"

npx wrangler secret put ADMIN_KEY      # required, at least 32 characters
npx wrangler secret put IP_HASH_SALT   # recommended, any random string
```

Admin routes return `503 ADMIN_KEY_NOT_CONFIGURED` until `ADMIN_KEY` is set to at least 32 characters.

#### 5. Deploy
```bash
npm run deploy               # deploys the Worker (wrangler deploy)
```

`npm run deploy:pages` builds and deploys the optional React SPA to Cloudflare Pages. It does **not** deploy the Worker, and the SPA only works when it is served from the same origin as the Worker's `/api/admin` routes.

## Local Development

```bash
cp .dev.vars.example .dev.vars   # then put real random values in it
npm run db:migrate:local         # apply migrations to the local D1
npm run dev:worker               # wrangler dev on http://localhost:8787
npm test                         # Worker tests
npm run dev                      # optional: React SPA on Vite, proxies /api to :8787
npm run build                    # type-check and build the SPA
```

## Usage

### Admin panel

Open `https://your-domain.com/admin` and enter the admin key. The key is kept in `sessionStorage` for that tab and sent only in the `Authorization` header. It is never put in a URL; old `?key=` links are stripped from the address bar and ignored.

### API

Every admin endpoint requires `Authorization: Bearer <ADMIN_KEY>`. The key is **not** accepted in the query string.

```bash
curl -H "Authorization: Bearer $ADMIN_KEY" https://your-domain.com/api/admin/links
```

- `GET /api/admin/links` - List links (`page`, `limit`, `search`)
- `POST /api/admin/links` - Create link (`shortCode`, `destinationUrl`, optional `notes`)
- `PUT /api/admin/links/:id` - Update link
- `DELETE /api/admin/links/:id` - Delete link and its analytics
- `POST /api/admin/links/:id/reset` - Reset click count and analytics
- `GET /api/admin/analytics` - Analytics (`linkId`, `country`, `dateFrom`, `dateTo`, `page`, `limit`)
- `GET /analytics/:shortCode` - Server-rendered analytics page (HTML; the admin panel loads it for you)

Short codes must match `^[A-Za-z0-9_-]{1,64}$`; `admin`, `api`, `analytics` and `health` are reserved. Destinations must be public `https://` URLs without embedded credentials.

### Redirects

`https://your-domain.com/github` answers `302` with `Cache-Control: private, no-store`, so edits to a link take effect immediately and every click is counted. Clicks are recorded after the response is sent (`ctx.waitUntil`).

### Analytics and privacy

Each click records country, region, city, ASN/organisation, Cloudflare colo, protocol, device type, user agent and referer. To limit personal data:

- The full IP is never stored. With `IP_HASH_SALT` set, a salted SHA-256 hash is stored (used for "unique visitors"); without it, only the /24 (IPv4) or /48 (IPv6) network.
- Latitude, longitude and postal code are not stored.
- Referers are stored as origin + path; query strings and fragments are dropped.
- A daily cron (`[triggers]` in `wrangler.toml`) deletes analytics older than `ANALYTICS_RETENTION_DAYS` (default 90; `"0"` keeps them forever).
- Timestamps are stored in UTC. `DEFAULT_TIMEZONE` only affects how the server-rendered analytics page labels times; the browser then shows them in local time.

## Configuration

```toml
[vars]
DEFAULT_REDIRECT = "https://your-site.com"   # where / redirects
DEFAULT_TIMEZONE = "America/New_York"        # display only; storage is UTC
ANALYTICS_RETENTION_DAYS = "90"
RATE_LIMIT_MAX_ATTEMPTS = "20"
RATE_LIMIT_WINDOW_MINUTES = "15"
RATE_LIMIT_BLOCK_DURATION_MINUTES = "30"
```

Secrets: `ADMIN_KEY` (required) and `IP_HASH_SALT` (recommended), set with `wrangler secret put` or `.dev.vars` locally.

### Rate limiting

Admin and analytics routes are protected in two layers:

1. **Workers Rate Limiting binding** (`AUTH_RATE_LIMITER` in `wrangler.toml`): caps all admin requests per client IP (default 60 per 60 s). Remove the `[[ratelimits]]` block to disable it.
2. **D1 lockout**: after `RATE_LIMIT_MAX_ATTEMPTS` wrong keys within `RATE_LIMIT_WINDOW_MINUTES`, the IP is blocked for `RATE_LIMIT_BLOCK_DURATION_MINUTES`. The counter is updated with a single atomic UPSERT, so concurrent guesses cannot race past it.

Both fail closed: if the limiter or D1 errors, the request is refused. Requests without `CF-Connecting-IP` are refused rather than sharing one bucket. The daily cron prunes expired `rate_limit` rows.

## Database

Apply migrations with `npm run db:migrate:local` or `npm run db:migrate:remote`:

- `000_initial_schema.sql` - links and analytics tables
- `001_rate_limiting.sql` - rate_limit table
- `002_purge_admin_key_referers.sql` - one-off: deletes analytics rows whose referer contains `key=` (left by the old `?key=` admin URLs)
- `003_analytics_privacy.sql` - drops latitude/longitude/postal_code, clears stored IPs, strips referer query strings

## Security

- Admin key is a Wrangler secret, compared in constant time (SHA-256 + `timingSafeEqual`), sent only as a Bearer header
- All values in server-rendered HTML are escaped; the admin panel builds the DOM with `textContent`
- `/admin` and `/analytics` send a strict CSP (`script-src 'self'; style-src 'self'; frame-ancestors 'none'`, no inline scripts), `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer` and `Cache-Control: no-store`
- No CORS headers: the admin panel is same-origin
- Generic error messages; details go to the Worker logs only
- Prepared statements for all SQL

If an admin key was ever committed or used in a URL, rotate it: `npx wrangler secret put ADMIN_KEY`.

## Technologies

- **Backend**: Cloudflare Workers, D1 (SQLite), Workers Rate Limiting, Cron Triggers
- **Frontend**: Worker-served admin panel; optional React + TypeScript + Vite SPA with shadcn/ui
- **Tests**: Vitest with `@cloudflare/vitest-plugin`
