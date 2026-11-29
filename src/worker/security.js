// Security helpers shared by the Worker. Pure functions only, so they can be
// unit-tested without a request.

export const SHORT_CODE_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const RESERVED_SHORT_CODES = new Set(['admin', 'api', 'analytics', 'health']);
export const MIN_ADMIN_KEY_LENGTH = 32;
export const MAX_URL_LENGTH = 2048;
export const MAX_NOTES_LENGTH = 500;

const HTML_ESCAPES = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
  '`': '&#96;',
};

/** Escape a value for use in HTML text or a quoted attribute. */
export function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[&<>"'`]/g, (c) => HTML_ESCAPES[c]);
}

/** Parse a URL and return it only if its protocol is http or https. */
export function parseHttpUrl(value) {
  if (typeof value !== 'string' || value === '') return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed : null;
  } catch {
    return null;
  }
}

async function sha256(text) {
  return crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
}

function toHex(buffer) {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Constant-time string comparison. Both values are hashed first so the
 * comparison always runs over two 32-byte buffers regardless of input length.
 */
export async function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const [ha, hb] = await Promise.all([sha256(a), sha256(b)]);
  return crypto.subtle.timingSafeEqual(ha, hb);
}

/** Extract the token from an `Authorization: Bearer <token>` header. */
export function getBearerToken(request) {
  const header = request.headers.get('Authorization') || '';
  const match = /^Bearer\s+(\S.*)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

export function isAdminKeyConfigured(env) {
  return typeof env.ADMIN_KEY === 'string' && env.ADMIN_KEY.length >= MIN_ADMIN_KEY_LENGTH;
}

export function validateShortCode(shortCode) {
  if (typeof shortCode !== 'string' || !SHORT_CODE_RE.test(shortCode)) {
    return {
      valid: false,
      error: 'Invalid short code: use 1-64 letters, digits, "-" or "_"',
      errorCode: 'INVALID_SHORTCODE',
    };
  }
  if (RESERVED_SHORT_CODES.has(shortCode.toLowerCase())) {
    return {
      valid: false,
      error: `Invalid short code: "${shortCode}" is reserved`,
      errorCode: 'RESERVED_SHORTCODE',
    };
  }
  return { valid: true };
}

function isPrivateIPv4(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224
  );
}

function isPrivateIPv6(host) {
  if (!host.startsWith('[')) return false;
  const h = host.slice(1, -1).toLowerCase();
  return (
    h === '::' ||
    h === '::1' ||
    h.startsWith('fc') ||
    h.startsWith('fd') ||
    h.startsWith('fe8') ||
    h.startsWith('fe9') ||
    h.startsWith('fea') ||
    h.startsWith('feb') ||
    h.startsWith('::ffff:')
  );
}

/**
 * Validate a destination URL. The Worker never fetches destinations, so this
 * is not SSRF protection: it keeps links to public HTTPS sites and stops
 * obviously internal or credential-bearing URLs from being published as
 * short links. Returns the normalised `href` to store.
 */
export function validateDestinationUrl(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    return { valid: false, error: 'Invalid URL', errorCode: 'MALFORMED_URL' };
  }
  if (value.length > MAX_URL_LENGTH) {
    return { valid: false, error: `URL is longer than ${MAX_URL_LENGTH} characters`, errorCode: 'URL_TOO_LONG' };
  }
  let parsed;
  try {
    parsed = new URL(value.trim());
  } catch {
    return { valid: false, error: 'Invalid URL format', errorCode: 'MALFORMED_URL' };
  }
  if (parsed.protocol !== 'https:') {
    return { valid: false, error: 'Only HTTPS URLs are allowed', errorCode: 'INSECURE_PROTOCOL' };
  }
  if (!parsed.hostname) {
    return { valid: false, error: 'Invalid URL: missing hostname', errorCode: 'MISSING_HOSTNAME' };
  }
  if (parsed.username || parsed.password) {
    return { valid: false, error: 'URLs with embedded credentials are not allowed', errorCode: 'CREDENTIALS_IN_URL' };
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    isPrivateIPv4(host) ||
    isPrivateIPv6(host)
  ) {
    return {
      valid: false,
      error: 'URLs pointing to localhost or private networks are not allowed',
      errorCode: 'PRIVATE_NETWORK_BLOCKED',
    };
  }
  return { valid: true, url: parsed.href };
}

/** Reduce an IP to its network: IPv4 /24, IPv6 /48. */
export function truncateIp(ip) {
  if (!ip) return '';
  if (ip.includes(':')) {
    const head = ip.split('::')[0].split(':').filter(Boolean);
    while (head.length < 3) head.push('0');
    return `${head.slice(0, 3).join(':')}::/48`;
  }
  const parts = ip.split('.');
  return parts.length === 4 ? `${parts[0]}.${parts[1]}.${parts[2]}.0/24` : '';
}

/**
 * Pseudonymise a visitor IP. With an IP_HASH_SALT secret it stores a salted
 * SHA-256 hash (good enough for "unique visitors"); without one it stores the
 * truncated network address. The full IP is never stored.
 */
export async function anonymizeIp(ip, salt) {
  if (!ip) return '';
  if (salt) return `h:${toHex(await sha256(`${salt}:${ip}`)).slice(0, 32)}`;
  return truncateIp(ip);
}

/** Keep only origin + path of an http(s) referer; drop query and fragment. */
export function sanitizeReferer(value) {
  const parsed = parseHttpUrl(value);
  if (!parsed) return '';
  return `${parsed.origin}${parsed.pathname}`.slice(0, 512);
}

/** Current time as a real UTC ISO-8601 string. */
export function utcTimestamp(date = new Date()) {
  return date.toISOString();
}

/** Format a stored UTC timestamp for display in the given IANA time zone. */
export function formatInTimezone(isoTimestamp, timeZone) {
  const date = new Date(isoTimestamp);
  if (Number.isNaN(date.getTime())) return String(isoTimestamp ?? '');
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: timeZone || 'UTC',
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      timeZoneName: 'short',
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

export function parsePositiveInt(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

const CSP_HTML = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

const CSP_API = "default-src 'none'; frame-ancestors 'none'";

/** Headers for admin, analytics and API responses. */
export function securityHeaders(kind = 'api') {
  const headers = {
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': kind === 'html' ? CSP_HTML : CSP_API,
  };
  return headers;
}
