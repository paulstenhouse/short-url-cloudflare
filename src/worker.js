// Cloudflare Worker: short URL redirects, admin API, admin UI and analytics.
//
// Authentication: every admin route (/api/admin/*, /analytics/*) requires
// `Authorization: Bearer <ADMIN_KEY>`. ADMIN_KEY is a Wrangler secret
// (`wrangler secret put ADMIN_KEY`, or .dev.vars locally), never a [vars]
// entry. The key is never accepted from the query string.

import {
  anonymizeIp,
  constantTimeEqual,
  getBearerToken,
  isAdminKeyConfigured,
  MAX_NOTES_LENGTH,
  MIN_ADMIN_KEY_LENGTH,
  parsePositiveInt,
  sanitizeReferer,
  securityHeaders,
  utcTimestamp,
  validateDestinationUrl,
  validateShortCode,
} from './worker/security.js';
import { ADMIN_CSS, ADMIN_HTML, ADMIN_JS, ANALYTICS_JS, renderAnalyticsPage } from './worker/pages.js';

const STATIC_ASSETS = {
  '/admin/app.css': { body: ADMIN_CSS, type: 'text/css; charset=utf-8' },
  '/admin/app.js': { body: ADMIN_JS, type: 'text/javascript; charset=utf-8' },
  '/admin/analytics.js': { body: ANALYTICS_JS, type: 'text/javascript; charset=utf-8' },
};

export default {
  async fetch(request, env, ctx) {
    try {
      return await route(request, env, ctx);
    } catch (error) {
      console.error('[FATAL] Unhandled error:', error && error.stack ? error.stack : error);
      return textResponse('Internal Server Error', 500, securityHeaders('api'));
    }
  },

  // Cron trigger (see [triggers] in wrangler.toml): analytics retention and
  // rate-limit table pruning.
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(
      runMaintenance(env).then(
        (result) => console.log('[MAINTENANCE]', JSON.stringify(result)),
        (error) => console.error('[MAINTENANCE] Failed:', error && error.message)
      )
    );
  },
};

async function route(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path === '/api/admin' || path.startsWith('/api/admin/')) {
    return handleAdminAPI(request, env, url);
  }

  if (path === '/health') {
    return textResponse('OK', 200, { 'Cache-Control': 'no-store' });
  }

  if (path === '/admin' || path === '/admin/') {
    return new Response(ADMIN_HTML, {
      headers: { 'Content-Type': 'text/html; charset=utf-8', ...securityHeaders('html') },
    });
  }

  if (Object.prototype.hasOwnProperty.call(STATIC_ASSETS, path)) {
    const asset = STATIC_ASSETS[path];
    return new Response(asset.body, {
      headers: { 'Content-Type': asset.type, ...securityHeaders('api') },
    });
  }

  if (path.startsWith('/analytics/')) {
    return handleAnalyticsPage(request, env, url);
  }

  if (path === '/') {
    return redirectResponse(env.DEFAULT_REDIRECT || 'https://www.example.com');
  }

  return handleRedirect(request, env, url, ctx);
}

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...securityHeaders('api'), ...extraHeaders },
  });
}

function textResponse(text, status, headers = {}) {
  return new Response(text, {
    status,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff', ...headers },
  });
}

// Temporary redirect: the destination can be edited, so browsers and proxies
// must not cache it (a cached 301 would ignore later edits and skip analytics).
function redirectResponse(location) {
  return new Response(null, {
    status: 302,
    headers: { Location: location, 'Cache-Control': 'private, no-store' },
  });
}

// ---------------------------------------------------------------------------
// Authentication and rate limiting
// ---------------------------------------------------------------------------

/**
 * Authenticate an admin request. Returns null on success or an error
 * description `{ status, error, errorCode, retryAfter? }`.
 *
 * Order: configuration -> client IP -> rate limit -> Bearer token.
 * Rate limiting fails closed: if the limiter or D1 errors, the request is
 * refused rather than allowed through.
 */
async function authenticate(request, env) {
  if (!isAdminKeyConfigured(env)) {
    console.error(`[AUTH] ADMIN_KEY secret is missing or shorter than ${MIN_ADMIN_KEY_LENGTH} characters`);
    return {
      status: 503,
      error: 'Admin access is not configured',
      errorCode: 'ADMIN_KEY_NOT_CONFIGURED',
    };
  }

  // Cloudflare always sets CF-Connecting-IP. Without it we cannot rate-limit
  // per client, so refuse instead of sharing one bucket between all callers.
  const ip = request.headers.get('CF-Connecting-IP');
  if (!ip) {
    return { status: 400, error: 'Client IP unavailable', errorCode: 'CLIENT_IP_UNAVAILABLE' };
  }

  const limit = await checkRateLimit(env, ip);
  if (limit.blocked) {
    return {
      status: 429,
      error: 'Too many requests. Please try again later.',
      errorCode: 'RATE_LIMIT_EXCEEDED',
      retryAfter: limit.retryAfter,
    };
  }

  const token = getBearerToken(request);
  if (!token) {
    return {
      status: 401,
      error: 'Authentication required',
      errorCode: 'MISSING_ADMIN_KEY',
      hint: 'Send the admin key in an "Authorization: Bearer <key>" header.',
    };
  }

  if (!(await constantTimeEqual(token, env.ADMIN_KEY))) {
    await recordFailedAttempt(env, ip);
    return { status: 401, error: 'Authentication failed', errorCode: 'INVALID_ADMIN_KEY' };
  }

  if (limit.hasRecord) await clearRateLimit(env, ip);
  return null;
}

function rateLimitConfig(env) {
  return {
    maxAttempts: Math.max(1, parsePositiveInt(env.RATE_LIMIT_MAX_ATTEMPTS, 10)),
    windowMinutes: Math.max(1, parsePositiveInt(env.RATE_LIMIT_WINDOW_MINUTES, 15)),
    blockMinutes: Math.max(1, parsePositiveInt(env.RATE_LIMIT_BLOCK_DURATION_MINUTES, 60)),
  };
}

/**
 * Two layers:
 *  1. AUTH_RATE_LIMITER (Workers Rate Limiting binding, optional): caps every
 *     admin request per IP over a short period. Cheap and not raceable.
 *  2. D1 `rate_limit` table: counts failed key attempts per IP and blocks the
 *     IP for RATE_LIMIT_BLOCK_DURATION_MINUTES after RATE_LIMIT_MAX_ATTEMPTS
 *     failures within RATE_LIMIT_WINDOW_MINUTES. Works without the binding.
 */
async function checkRateLimit(env, ip) {
  if (env.AUTH_RATE_LIMITER) {
    try {
      const { success } = await env.AUTH_RATE_LIMITER.limit({ key: ip });
      if (!success) return { blocked: true, retryAfter: 60 };
    } catch (error) {
      console.error('[RATE_LIMIT] Binding error, failing closed:', error && error.message);
      return { blocked: true, retryAfter: 60 };
    }
  }

  try {
    const record = await env.GO_LINKS.prepare(
      'SELECT blocked_until FROM rate_limit WHERE ip_address = ?1'
    ).bind(ip).first();
    if (!record) return { blocked: false, hasRecord: false };
    const blockedUntil = record.blocked_until ? Date.parse(record.blocked_until) : NaN;
    const now = Date.now();
    if (Number.isFinite(blockedUntil) && blockedUntil > now) {
      return { blocked: true, retryAfter: Math.ceil((blockedUntil - now) / 1000), hasRecord: true };
    }
    return { blocked: false, hasRecord: true };
  } catch (error) {
    console.error('[RATE_LIMIT] D1 check failed, failing closed:', error && error.message);
    return { blocked: true, retryAfter: 60 };
  }
}

// Single atomic UPSERT: increments (or resets, when the window has expired)
// the counter and sets blocked_until in the same statement, so concurrent
// failures cannot race past the limit.
async function recordFailedAttempt(env, ip) {
  const { maxAttempts, windowMinutes, blockMinutes } = rateLimitConfig(env);
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const windowStart = new Date(nowMs - windowMinutes * 60_000).toISOString();
  const blockUntil = new Date(nowMs + blockMinutes * 60_000).toISOString();
  try {
    const row = await env.GO_LINKS.prepare(`
      INSERT INTO rate_limit (ip_address, failed_attempts, first_attempt_at, last_attempt_at, blocked_until)
      VALUES (?1, 1, ?2, ?2, CASE WHEN 1 >= ?4 THEN ?5 ELSE NULL END)
      ON CONFLICT(ip_address) DO UPDATE SET
        failed_attempts = CASE WHEN rate_limit.first_attempt_at < ?3 THEN 1 ELSE rate_limit.failed_attempts + 1 END,
        first_attempt_at = CASE WHEN rate_limit.first_attempt_at < ?3 THEN ?2 ELSE rate_limit.first_attempt_at END,
        last_attempt_at = ?2,
        blocked_until = CASE
          WHEN (CASE WHEN rate_limit.first_attempt_at < ?3 THEN 1 ELSE rate_limit.failed_attempts + 1 END) >= ?4 THEN ?5
          ELSE rate_limit.blocked_until
        END
      RETURNING failed_attempts
    `).bind(ip, now, windowStart, maxAttempts, blockUntil).first();
    const attempts = row ? row.failed_attempts : 0;
    console.warn(`[AUTH] Failed attempt ${attempts}/${maxAttempts}${attempts >= maxAttempts ? ' - blocked' : ''}`);
  } catch (error) {
    console.error('[RATE_LIMIT] Failed to record attempt:', error && error.message);
  }
}

async function clearRateLimit(env, ip) {
  try {
    await env.GO_LINKS.prepare('DELETE FROM rate_limit WHERE ip_address = ?1').bind(ip).run();
  } catch (error) {
    console.error('[RATE_LIMIT] Failed to clear rate limit:', error && error.message);
  }
}

// ---------------------------------------------------------------------------
// Maintenance (cron)
// ---------------------------------------------------------------------------

async function runMaintenance(env, nowMs = Date.now()) {
  const result = { analyticsDeleted: 0, rateLimitDeleted: 0 };
  // ANALYTICS_RETENTION_DAYS = "0" keeps analytics forever.
  const retentionDays = parsePositiveInt(env.ANALYTICS_RETENTION_DAYS, 90);
  if (retentionDays > 0) {
    const cutoff = new Date(nowMs - retentionDays * 86_400_000).toISOString();
    const r = await env.GO_LINKS.prepare('DELETE FROM analytics WHERE timestamp < ?1').bind(cutoff).run();
    result.analyticsDeleted = r.meta.changes;
  }
  const { windowMinutes } = rateLimitConfig(env);
  const now = new Date(nowMs).toISOString();
  const windowCutoff = new Date(nowMs - windowMinutes * 60_000).toISOString();
  const r = await env.GO_LINKS.prepare(
    'DELETE FROM rate_limit WHERE last_attempt_at < ?1 AND (blocked_until IS NULL OR blocked_until < ?2)'
  ).bind(windowCutoff, now).run();
  result.rateLimitDeleted = r.meta.changes;
  return result;
}

// ---------------------------------------------------------------------------
// Analytics page
// ---------------------------------------------------------------------------

async function handleAnalyticsPage(request, env, url) {
  const failure = await authenticate(request, env);
  if (failure) {
    const headers = { ...securityHeaders('api') };
    if (failure.retryAfter) headers['Retry-After'] = String(failure.retryAfter);
    return textResponse(failure.error, failure.status, headers);
  }

  const shortCode = url.pathname.slice('/analytics/'.length);
  if (!shortCode || shortCode.includes('/')) {
    return textResponse('Not found', 404, securityHeaders('api'));
  }

  try {
    const link = await env.GO_LINKS.prepare('SELECT * FROM links WHERE short_code = ?1').bind(shortCode).first();
    if (!link) return textResponse('Link not found', 404, securityHeaders('api'));

    const analytics = await env.GO_LINKS.prepare(
      'SELECT * FROM analytics WHERE link_id = ?1 ORDER BY timestamp DESC LIMIT 100'
    ).bind(link.id).all();

    const html = renderAnalyticsPage({
      shortCode,
      link,
      entries: analytics.results || [],
      timeZone: env.DEFAULT_TIMEZONE || 'UTC',
    });
    return new Response(html, {
      headers: { 'Content-Type': 'text/html; charset=utf-8', ...securityHeaders('html') },
    });
  } catch (error) {
    console.error('[ANALYTICS] Failed to render page:', error && error.message);
    return textResponse('Error loading analytics', 500, securityHeaders('api'));
  }
}

// ---------------------------------------------------------------------------
// Admin API
// ---------------------------------------------------------------------------

async function handleAdminAPI(request, env, url) {
  const failure = await authenticate(request, env);
  if (failure) {
    const { status, retryAfter, ...body } = failure;
    const headers = retryAfter ? { 'Retry-After': String(retryAfter) } : {};
    if (retryAfter) body.retryAfter = retryAfter;
    return jsonResponse(body, status, headers);
  }

  const path = url.pathname;
  const method = request.method;
  let match;

  if (path === '/api/admin/links') {
    if (method === 'GET') return getLinks(env, url);
    if (method === 'POST') return createLink(request, env);
    return methodNotAllowed();
  }

  if ((match = /^\/api\/admin\/links\/(\d+)\/reset$/.exec(path))) {
    if (method === 'POST') return resetLinkStats(env, Number(match[1]));
    return methodNotAllowed();
  }

  if ((match = /^\/api\/admin\/links\/(\d+)$/.exec(path))) {
    if (method === 'PUT') return updateLink(request, env, Number(match[1]));
    if (method === 'DELETE') return deleteLink(env, Number(match[1]));
    return methodNotAllowed();
  }

  if (path === '/api/admin/analytics') {
    if (method === 'GET') return getAnalytics(env, url);
    return methodNotAllowed();
  }

  return jsonResponse({ error: 'Not found', errorCode: 'ENDPOINT_NOT_FOUND' }, 404);
}

function methodNotAllowed() {
  return jsonResponse({ error: 'Method not allowed', errorCode: 'METHOD_NOT_ALLOWED' }, 405);
}

function dbError(errorCode, error, context) {
  console.error(`[API] ${context}:`, error && error.message);
  return jsonResponse({ error: 'Internal server error', errorCode }, 500);
}

function pageParams(url, defaultLimit, maxLimit) {
  const page = Math.max(1, parsePositiveInt(url.searchParams.get('page'), 1));
  const limit = Math.min(Math.max(1, parsePositiveInt(url.searchParams.get('limit'), defaultLimit)), maxLimit);
  return { page, limit, offset: (page - 1) * limit };
}

async function readJsonBody(request) {
  try {
    const body = await request.json();
    return body && typeof body === 'object' && !Array.isArray(body) ? body : null;
  } catch {
    return null;
  }
}

function validateNotes(notes) {
  if (notes === undefined || notes === null || notes === '') return { valid: true, value: null };
  if (typeof notes !== 'string') return { valid: false, error: 'Notes must be a string', errorCode: 'INVALID_NOTES' };
  if (notes.length > MAX_NOTES_LENGTH) {
    return { valid: false, error: `Notes must be at most ${MAX_NOTES_LENGTH} characters`, errorCode: 'INVALID_NOTES' };
  }
  return { valid: true, value: notes };
}

function validateLinkInput(body) {
  if (!body) return { error: { error: 'Request body must be a JSON object', errorCode: 'INVALID_JSON' } };
  const { shortCode, destinationUrl } = body;
  if (!shortCode || !destinationUrl) {
    return {
      error: {
        error: 'Missing required fields',
        errorCode: 'MISSING_FIELDS',
        missing: [!shortCode ? 'shortCode' : null, !destinationUrl ? 'destinationUrl' : null].filter(Boolean),
      },
    };
  }
  const code = validateShortCode(shortCode);
  if (!code.valid) return { error: { error: code.error, errorCode: code.errorCode } };
  const dest = validateDestinationUrl(destinationUrl);
  if (!dest.valid) return { error: { error: dest.error, errorCode: dest.errorCode } };
  const notes = validateNotes(body.notes);
  if (!notes.valid) return { error: { error: notes.error, errorCode: notes.errorCode } };
  return { shortCode, destinationUrl: dest.url, notes: notes.value, notesProvided: body.notes !== undefined };
}

function isUniqueViolation(error) {
  return /UNIQUE constraint failed/i.test(String(error && error.message));
}

function conflict(shortCode) {
  return jsonResponse({ error: `Short code "${shortCode}" already exists`, errorCode: 'SHORTCODE_ALREADY_EXISTS' }, 409);
}

async function getLinks(env, url) {
  try {
    const { page, limit, offset } = pageParams(url, 20, 100);
    const search = url.searchParams.get('search');
    let where = '';
    const params = [];
    if (search) {
      where = ' WHERE short_code LIKE ?1 OR destination_url LIKE ?1';
      params.push(`%${search}%`);
    }
    const n = params.length;
    const [linksResult, countResult] = await Promise.all([
      env.GO_LINKS.prepare(`SELECT * FROM links${where} ORDER BY created_at DESC LIMIT ?${n + 1} OFFSET ?${n + 2}`)
        .bind(...params, limit, offset).all(),
      env.GO_LINKS.prepare(`SELECT COUNT(*) as total FROM links${where}`).bind(...params).first(),
    ]);
    return jsonResponse({
      links: linksResult.results,
      pagination: { page, limit, total: countResult.total, pages: Math.ceil(countResult.total / limit) },
    });
  } catch (error) {
    return dbError('DB_QUERY_FAILED', error, 'Failed to fetch links');
  }
}

async function createLink(request, env) {
  const input = validateLinkInput(await readJsonBody(request));
  if (input.error) return jsonResponse(input.error, 400);
  const { shortCode, destinationUrl, notes } = input;

  try {
    const existing = await env.GO_LINKS.prepare('SELECT id FROM links WHERE short_code = ?1').bind(shortCode).first();
    if (existing) return conflict(shortCode);
    // Store the normalised URL (new URL(x).href), never the raw input.
    const result = await env.GO_LINKS.prepare(
      'INSERT INTO links (short_code, destination_url, notes) VALUES (?1, ?2, ?3)'
    ).bind(shortCode, destinationUrl, notes).run();
    console.log(`[API] Created link ID ${result.meta.last_row_id}`);
    return jsonResponse({
      id: result.meta.last_row_id,
      shortCode,
      destinationUrl,
      notes,
      message: 'Link created successfully',
      url: `/${shortCode}`,
    });
  } catch (error) {
    if (isUniqueViolation(error)) return conflict(shortCode);
    return dbError('DB_INSERT_FAILED', error, 'Failed to create link');
  }
}

async function updateLink(request, env, linkId) {
  const input = validateLinkInput(await readJsonBody(request));
  if (input.error) return jsonResponse(input.error, 400);
  const { shortCode, destinationUrl, notes, notesProvided } = input;

  try {
    const existing = await env.GO_LINKS.prepare(
      'SELECT id FROM links WHERE short_code = ?1 AND id != ?2'
    ).bind(shortCode, linkId).first();
    if (existing) return conflict(shortCode);
    const result = notesProvided
      ? await env.GO_LINKS.prepare('UPDATE links SET short_code = ?1, destination_url = ?2, notes = ?3 WHERE id = ?4')
        .bind(shortCode, destinationUrl, notes, linkId).run()
      : await env.GO_LINKS.prepare('UPDATE links SET short_code = ?1, destination_url = ?2 WHERE id = ?3')
        .bind(shortCode, destinationUrl, linkId).run();
    if (result.meta.changes === 0) {
      return jsonResponse({ error: 'Link not found', errorCode: 'LINK_NOT_FOUND' }, 404);
    }
    console.log(`[API] Updated link ID ${linkId}`);
    return jsonResponse({ message: 'Link updated successfully', id: linkId, shortCode, destinationUrl });
  } catch (error) {
    if (isUniqueViolation(error)) return conflict(shortCode);
    return dbError('DB_UPDATE_FAILED', error, 'Failed to update link');
  }
}

async function deleteLink(env, linkId) {
  try {
    // Delete analytics explicitly: SQLite only cascades when foreign keys
    // are enforced for the connection.
    await env.GO_LINKS.prepare('DELETE FROM analytics WHERE link_id = ?1').bind(linkId).run();
    const result = await env.GO_LINKS.prepare('DELETE FROM links WHERE id = ?1').bind(linkId).run();
    if (result.meta.changes === 0) {
      return jsonResponse({ error: 'Link not found', errorCode: 'LINK_NOT_FOUND' }, 404);
    }
    console.log(`[API] Deleted link ID ${linkId}`);
    return jsonResponse({ message: 'Link deleted successfully', id: linkId });
  } catch (error) {
    return dbError('DB_DELETE_FAILED', error, 'Failed to delete link');
  }
}

async function resetLinkStats(env, linkId) {
  try {
    const linkResult = await env.GO_LINKS.prepare(
      'UPDATE links SET click_count = 0, last_clicked = NULL WHERE id = ?1'
    ).bind(linkId).run();
    if (linkResult.meta.changes === 0) {
      return jsonResponse({ error: 'Link not found', errorCode: 'LINK_NOT_FOUND' }, 404);
    }
    const analyticsResult = await env.GO_LINKS.prepare('DELETE FROM analytics WHERE link_id = ?1').bind(linkId).run();
    return jsonResponse({
      message: 'Link statistics reset successfully',
      id: linkId,
      analyticsRecordsDeleted: analyticsResult.meta.changes,
    });
  } catch (error) {
    return dbError('DB_RESET_FAILED', error, 'Failed to reset link statistics');
  }
}

async function getAnalytics(env, url) {
  try {
    const { page, limit, offset } = pageParams(url, 50, 200);
    const filters = {
      linkId: url.searchParams.get('linkId'),
      country: url.searchParams.get('country'),
      dateFrom: url.searchParams.get('dateFrom'),
      dateTo: url.searchParams.get('dateTo'),
    };
    const conditions = [];
    const params = [];
    const add = (sql, value) => {
      params.push(value);
      conditions.push(sql.replace('?', `?${params.length}`));
    };
    if (filters.linkId) add('a.link_id = ?', Number.parseInt(filters.linkId, 10) || 0);
    if (filters.country) add('a.country = ?', filters.country);
    if (filters.dateFrom) add('a.timestamp >= ?', filters.dateFrom);
    if (filters.dateTo) add('a.timestamp <= ?', filters.dateTo);
    const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
    const n = params.length;

    const [analyticsResult, countResult] = await Promise.all([
      env.GO_LINKS.prepare(`
        SELECT a.*, l.short_code, l.destination_url
        FROM analytics a JOIN links l ON a.link_id = l.id${where}
        ORDER BY a.timestamp DESC LIMIT ?${n + 1} OFFSET ?${n + 2}
      `).bind(...params, limit, offset).all(),
      env.GO_LINKS.prepare(`SELECT COUNT(*) as total FROM analytics a JOIN links l ON a.link_id = l.id${where}`)
        .bind(...params).first(),
    ]);

    return jsonResponse({
      analytics: analyticsResult.results,
      pagination: { page, limit, total: countResult.total, pages: Math.ceil(countResult.total / limit) },
      filters: {
        linkId: filters.linkId || null,
        country: filters.country || null,
        dateFrom: filters.dateFrom || null,
        dateTo: filters.dateTo || null,
      },
    });
  } catch (error) {
    return dbError('DB_QUERY_FAILED', error, 'Failed to fetch analytics');
  }
}

// ---------------------------------------------------------------------------
// Redirects and analytics
// ---------------------------------------------------------------------------

function buildDestination(destination, search) {
  if (!search) return destination;
  try {
    const target = new URL(destination);
    if (target.search) return destination; // destination's own query wins
    target.search = search;
    return target.href;
  } catch {
    return destination;
  }
}

async function handleRedirect(request, env, url, ctx) {
  const shortCode = url.pathname.slice(1);
  if (!shortCode) return redirectResponse(env.DEFAULT_REDIRECT || 'https://www.example.com');

  const notFound = () => textResponse(
    'Short link not found.\n\nThis short link does not exist. Please check the URL and try again.',
    404,
    { 'Cache-Control': 'no-store' }
  );
  if (shortCode.length > 256 || shortCode.includes('/')) return notFound();

  try {
    const link = await env.GO_LINKS.prepare(
      'SELECT id, destination_url FROM links WHERE short_code = ?1'
    ).bind(shortCode).first();
    if (!link) return notFound();

    // Record the click without delaying the redirect.
    const work = Promise.all([
      trackAnalytics(request, env, link),
      env.GO_LINKS.prepare(
        'UPDATE links SET click_count = click_count + 1, last_clicked = CURRENT_TIMESTAMP WHERE id = ?1'
      ).bind(link.id).run(),
    ]).catch((error) => console.error('[REDIRECT] Click tracking failed:', error && error.message));
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(work);
    else await work;

    return redirectResponse(buildDestination(link.destination_url, url.search));
  } catch (error) {
    console.error('[REDIRECT] Error processing redirect:', error && error.message);
    return textResponse(
      'Service Error\n\nAn error occurred while processing your request. Please try again later.\n\nError Code: REDIRECT_FAILED',
      500,
      { 'Cache-Control': 'no-store' }
    );
  }
}

async function trackAnalytics(request, env, link) {
  try {
    const cf = request.cf || {};
    const userAgent = (request.headers.get('User-Agent') || '').slice(0, 512);
    const referer = sanitizeReferer(request.headers.get('Referer') || '');
    const ip = await anonymizeIp(request.headers.get('CF-Connecting-IP') || '', env.IP_HASH_SALT);

    // Deliberately not stored: full IP, latitude, longitude, postal code.
    // Timestamps are real UTC (ISO 8601).
    await env.GO_LINKS.prepare(`
      INSERT INTO analytics (
        link_id, ip_address, user_agent, referer, country, city,
        region, region_code, continent, timezone,
        asn, as_organization, colo,
        http_protocol, tls_version, bot_category, device_type, client_tcp_rtt,
        timestamp
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)
    `).bind(
      link.id,
      ip,
      userAgent,
      referer,
      cf.country || '',
      cf.city || '',
      cf.region || '',
      cf.regionCode || '',
      cf.continent || '',
      cf.timezone || '',
      cf.asn || null,
      cf.asOrganization || '',
      cf.colo || '',
      cf.httpProtocol || '',
      cf.tlsVersion || '',
      cf.verifiedBotCategory || '',
      getDeviceType(userAgent),
      cf.clientTcpRtt || null,
      utcTimestamp()
    ).run();
  } catch (error) {
    // Analytics must never break the redirect.
    console.error('[ANALYTICS] Tracking failed:', error && error.message);
  }
}

function getDeviceType(userAgent) {
  if (!userAgent) return 'unknown';
  const ua = userAgent.toLowerCase();
  if (ua.includes('bot') || ua.includes('crawler') || ua.includes('spider')) return 'bot';
  if (ua.includes('tablet') || ua.includes('ipad')) return 'tablet';
  if (ua.includes('mobile') || ua.includes('android') || ua.includes('iphone')) return 'mobile';
  return 'desktop';
}
