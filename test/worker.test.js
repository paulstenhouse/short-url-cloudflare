import { env, createExecutionContext, waitOnExecutionContext, createScheduledController } from 'cloudflare:test';
import { describe, it, expect, beforeEach } from 'vitest';
import worker from '../src/worker.js';
import {
  escapeHtml,
  constantTimeEqual,
  validateShortCode,
  validateDestinationUrl,
  utcTimestamp,
  formatInTimezone,
  anonymizeIp,
  sanitizeReferer,
} from '../src/worker/security.js';

const KEY = env.ADMIN_KEY;
const BASE = 'https://go.test';
let ipCounter = 0;

function nextIp() {
  ipCounter += 1;
  return `203.0.113.${ipCounter % 250}`;
}

async function call(path, { method = 'GET', headers = {}, body, ip = nextIp(), key } = {}) {
  const h = new Headers(headers);
  if (ip) h.set('CF-Connecting-IP', ip);
  if (key) h.set('Authorization', `Bearer ${key}`);
  if (body !== undefined) h.set('Content-Type', 'application/json');
  const request = new Request(BASE + path, {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
  });
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

async function insertLink(shortCode, destination, notes = null) {
  const r = await env.GO_LINKS.prepare('INSERT INTO links (short_code, destination_url, notes) VALUES (?1, ?2, ?3)')
    .bind(shortCode, destination, notes).run();
  return r.meta.last_row_id;
}

beforeEach(async () => {
  await env.GO_LINKS.exec('DELETE FROM analytics; DELETE FROM links; DELETE FROM rate_limit;');
});

describe('escapeHtml', () => {
  it('escapes all HTML metacharacters', () => {
    expect(escapeHtml(`<script>"x"&'y'\`</script>`)).toBe('&lt;script&gt;&quot;x&quot;&amp;&#39;y&#39;&#96;&lt;/script&gt;');
    expect(escapeHtml(null)).toBe('');
    expect(escapeHtml(42)).toBe('42');
  });
});

describe('authentication', () => {
  it('accepts the admin key in an Authorization: Bearer header', async () => {
    const res = await call('/api/admin/links', { key: KEY });
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  it('rejects a wrong Bearer key', async () => {
    const res = await call('/api/admin/links', { key: 'x'.repeat(40) });
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.errorCode).toBe('INVALID_ADMIN_KEY');
  });

  it('no longer accepts the key in the query string', async () => {
    const res = await call(`/api/admin/links?key=${encodeURIComponent(KEY)}`);
    expect(res.status).toBe(401);
    expect((await res.json()).errorCode).toBe('MISSING_ADMIN_KEY');

    const page = await call(`/analytics/abc?key=${encodeURIComponent(KEY)}`);
    expect(page.status).toBe(401);
  });

  it('refuses admin access when ADMIN_KEY is missing or too short', async () => {
    const request = new Request(`${BASE}/api/admin/links`, {
      headers: { Authorization: 'Bearer short', 'CF-Connecting-IP': nextIp() },
    });
    const res = await worker.fetch(request, { ...env, ADMIN_KEY: 'short' }, createExecutionContext());
    expect(res.status).toBe(503);
  });

  it('refuses requests without a client IP instead of sharing a bucket', async () => {
    const res = await call('/api/admin/links', { key: KEY, ip: null });
    expect(res.status).toBe(400);
  });

  it('locks an IP out after too many failed attempts', async () => {
    const ip = '198.51.100.7';
    const max = Number(env.RATE_LIMIT_MAX_ATTEMPTS);
    for (let i = 0; i < max; i++) {
      expect((await call('/api/admin/links', { key: 'w'.repeat(40), ip })).status).toBe(401);
    }
    const blocked = await call('/api/admin/links', { key: KEY, ip });
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('Retry-After')).toBeTruthy();
  });

  it('compares keys in constant time via SHA-256 + timingSafeEqual', async () => {
    expect(await constantTimeEqual('abc', 'abc')).toBe(true);
    expect(await constantTimeEqual('abc', 'abd')).toBe(false);
    expect(await constantTimeEqual('abc', 'abcd')).toBe(false);
  });
});

describe('redirects', () => {
  it('uses 302 with Cache-Control: private, no-store', async () => {
    await insertLink('gh', 'https://github.com/');
    const res = await call('/gh?x=1');
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('https://github.com/?x=1');
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');

    const root = await call('/');
    expect(root.status).toBe(302);
    expect(root.headers.get('Cache-Control')).toBe('private, no-store');
  });

  it('records the click after responding (waitUntil)', async () => {
    await insertLink('w', 'https://example.com/');
    await call('/w');
    const link = await env.GO_LINKS.prepare('SELECT click_count FROM links WHERE short_code = ?1').bind('w').first();
    expect(link.click_count).toBe(1);
  });

  it('returns 404 for unknown codes', async () => {
    expect((await call('/nope')).status).toBe(404);
  });
});

describe('shortCode validation', () => {
  it('accepts valid codes and rejects invalid or reserved ones', () => {
    expect(validateShortCode('abc-DEF_123').valid).toBe(true);
    expect(validateShortCode('a'.repeat(64)).valid).toBe(true);
    for (const bad of ['', 'a'.repeat(65), 'has space', 'a/b', '<x>', 'dot.com', '"q"']) {
      expect(validateShortCode(bad).valid).toBe(false);
    }
    for (const reserved of ['admin', 'api', 'analytics', 'health', 'Admin']) {
      expect(validateShortCode(reserved).errorCode).toBe('RESERVED_SHORTCODE');
    }
  });

  it('is enforced by the create endpoint', async () => {
    const bad = await call('/api/admin/links', {
      method: 'POST', key: KEY, body: { shortCode: '<img src=x>', destinationUrl: 'https://example.com' },
    });
    expect(bad.status).toBe(400);
    expect((await bad.json()).errorCode).toBe('INVALID_SHORTCODE');

    const reserved = await call('/api/admin/links', {
      method: 'POST', key: KEY, body: { shortCode: 'admin', destinationUrl: 'https://example.com' },
    });
    expect(reserved.status).toBe(400);
  });

  it('stores the normalised URL, not the raw input', async () => {
    const res = await call('/api/admin/links', {
      method: 'POST', key: KEY, body: { shortCode: 'norm', destinationUrl: 'HTTPS://Example.COM/a b' },
    });
    expect(res.status).toBe(200);
    const row = await env.GO_LINKS.prepare('SELECT destination_url FROM links WHERE short_code = ?1').bind('norm').first();
    expect(row.destination_url).toBe('https://example.com/a%20b');
  });

  it('rejects non-https, private and credential URLs', () => {
    for (const bad of ['javascript:alert(1)', 'http://example.com', 'https://localhost/', 'https://10.0.0.1/',
      'https://172.20.0.1/', 'https://[::1]/', 'https://user:pass@example.com/', 'not a url']) {
      expect(validateDestinationUrl(bad).valid).toBe(false);
    }
    expect(validateDestinationUrl('https://example.com/x').valid).toBe(true);
  });
});

describe('analytics page escaping', () => {
  it('escapes a malicious destination and Referer and only links http(s) referers', async () => {
    const xssDest = 'https://example.com/"><script>alert(1)</script>';
    const linkId = await insertLink('evil', xssDest, '<b onmouseover=alert(1)>notes</b>');
    // Malicious referers written directly, as an attacker-controlled header
    // would have been stored by older versions.
    const insert = env.GO_LINKS.prepare(
      'INSERT INTO analytics (link_id, referer, city, user_agent, as_organization, timestamp) VALUES (?1, ?2, ?3, ?4, ?5, ?6)'
    );
    await insert.bind(linkId, 'javascript:alert(document.cookie)//', '<svg onload=alert(1)>', '<script>ua</script>', '"><img src=x>', utcTimestamp()).run();
    await insert.bind(linkId, 'https://"><script>alert(2)</script>.example', 'x', 'y', 'z', utcTimestamp()).run();
    await insert.bind(linkId, 'not a url at all <script>', 'x', 'y', 'z', utcTimestamp()).run();
    await insert.bind(linkId, 'https://ref.example/path?q=<script>', 'x', 'y', 'z', utcTimestamp()).run();

    const res = await call('/analytics/evil', { key: KEY });
    expect(res.status).toBe(200);
    const html = await res.text();

    expect(html).not.toContain('<script>alert');
    expect(html).not.toContain('<svg onload');
    expect(html).not.toContain('<b onmouseover');
    expect(html).not.toContain('<img src=x>');
    expect(html).not.toContain('<script>ua');
    expect(html).not.toMatch(/href="javascript:/i);
    expect(html).toContain('&lt;svg onload=alert(1)&gt;');
    // http(s) referer is linked, others are plain text
    expect(html).toContain('href="https://ref.example/path?q=%3Cscript%3E"');
    // no admin key anywhere in the page
    expect(html).not.toContain(KEY);
    // the only <script> tag is the external one
    expect(html.match(/<script/g)).toHaveLength(1);
    expect(html).toContain('<script src="/admin/analytics.js" defer></script>');

    const csp = res.headers.get('Content-Security-Policy');
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });

  it('stores only a sanitised referer and never the full IP or precise location', async () => {
    await insertLink('priv', 'https://example.com/');
    await call('/priv', {
      ip: '198.51.100.23',
      headers: { Referer: 'https://ref.example/page?key=secret#frag', 'User-Agent': 'Mozilla/5.0' },
    });
    const row = await env.GO_LINKS.prepare('SELECT * FROM analytics').first();
    expect(row.referer).toBe('https://ref.example/page');
    expect(row.ip_address).not.toContain('198.51.100.23');
    expect(row.ip_address).toBe(await anonymizeIp('198.51.100.23', env.IP_HASH_SALT));
    expect('latitude' in row).toBe(false);
    expect('longitude' in row).toBe(false);
    expect('postal_code' in row).toBe(false);
  });

  it('does not crash on a malformed referer when sanitising', () => {
    expect(sanitizeReferer('::::not a url')).toBe('');
    expect(sanitizeReferer('javascript:alert(1)')).toBe('');
  });
});

describe('admin page', () => {
  it('serves HTML with a strict CSP and no inline script or key', async () => {
    const res = await call('/admin');
    const html = await res.text();
    expect(res.headers.get('Content-Security-Policy')).toContain("default-src 'none'");
    expect(res.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
    expect(html).not.toMatch(/<script>(?!<\/script>)/);
    expect(html).not.toMatch(/\son[a-z]+=/i);
    expect(html).not.toContain('style=');
  });

  it('serves the admin script without innerHTML or query-string keys', async () => {
    const js = await (await call('/admin/app.js')).text();
    expect(js).not.toContain('innerHTML');
    expect(js).not.toMatch(/searchParams\.set\(['"]key/);
    expect(js).toContain("'Authorization': 'Bearer '");
  });
});

describe('timestamps', () => {
  it('stores real UTC even when DEFAULT_TIMEZONE is America/New_York', async () => {
    expect(env.DEFAULT_TIMEZONE).toBe('America/New_York');
    await insertLink('tz', 'https://example.com/');
    const before = Date.now();
    await call('/tz');
    const row = await env.GO_LINKS.prepare('SELECT timestamp FROM analytics').first();
    const stored = Date.parse(row.timestamp);
    expect(row.timestamp).toMatch(/Z$/);
    expect(Math.abs(stored - before)).toBeLessThan(60_000);
  });

  it('utcTimestamp returns ISO UTC and formatInTimezone shows the zone', () => {
    const d = new Date('2026-01-15T17:00:00.000Z');
    expect(utcTimestamp(d)).toBe('2026-01-15T17:00:00.000Z');
    expect(formatInTimezone('2026-01-15T17:00:00.000Z', 'America/New_York')).toMatch(/12:00\s?PM EST/);
  });
});

describe('maintenance cron', () => {
  it('deletes analytics older than ANALYTICS_RETENTION_DAYS and prunes rate_limit', async () => {
    const id = await insertLink('old', 'https://example.com/');
    const old = new Date(Date.now() - 400 * 86_400_000).toISOString();
    await env.GO_LINKS.prepare('INSERT INTO analytics (link_id, timestamp) VALUES (?1, ?2), (?1, ?3)')
      .bind(id, old, utcTimestamp()).run();
    await env.GO_LINKS.prepare(
      'INSERT INTO rate_limit (ip_address, failed_attempts, first_attempt_at, last_attempt_at) VALUES (?1, 1, ?2, ?2)'
    ).bind('192.0.2.1', old).run();

    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController(), env, ctx);
    await waitOnExecutionContext(ctx);

    const count = await env.GO_LINKS.prepare('SELECT COUNT(*) AS n FROM analytics').first();
    expect(count.n).toBe(1);
    const rl = await env.GO_LINKS.prepare('SELECT COUNT(*) AS n FROM rate_limit').first();
    expect(rl.n).toBe(0);
  });
});

describe('errors', () => {
  it('404 for unknown API endpoints does not list endpoints', async () => {
    const res = await call('/api/admin/secret', { key: KEY });
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body).toEqual({ error: 'Not found', errorCode: 'ENDPOINT_NOT_FOUND' });
  });
});
