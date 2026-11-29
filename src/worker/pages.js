// Server-rendered HTML for /admin and /analytics/:code, plus the static CSS
// and JS they load. Scripts and styles are served as separate files from the
// Worker so the pages can use a strict CSP (script-src 'self'; style-src 'self')
// with no inline code. Every dynamic value is passed through escapeHtml().

import { escapeHtml, parseHttpUrl, formatInTimezone } from './security.js';

export const ADMIN_CSS = `
body { font-family: system-ui, -apple-system, sans-serif; margin: 0; background: #f9fafb; color: #111827; }
.container { max-width: 1200px; margin: 0 auto; padding: 1.5rem; }
.hidden { display: none !important; }
.card { background: white; border-radius: 12px; border: 1px solid #e5e7eb; padding: 1.5rem; margin-bottom: 1rem; }
.card-muted { background: #f8fafc; }
.p-0 { padding: 0; }
.btn { background: #3b82f6; color: white; padding: 0.5rem 1rem; border-radius: 8px; border: none; cursor: pointer; font-size: 0.875rem; font-weight: 500; text-decoration: none; display: inline-block; }
.btn:hover { background: #2563eb; }
.btn-outline { background: white; color: #6b7280; border: 1px solid #d1d5db; padding: 0.375rem 0.75rem; border-radius: 6px; font-size: 0.875rem; }
.btn-outline:hover { background: #f9fafb; color: #374151; }
.btn-small { padding: 0.25rem 0.5rem; font-size: 0.75rem; }
.input { box-sizing: border-box; border: 1px solid #d1d5db; border-radius: 8px; padding: 0.75rem; width: 100%; font-size: 0.875rem; }
.input:focus { outline: none; border-color: #3b82f6; box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.1); }
.table-container { border-radius: 8px; overflow: hidden; }
.overflow-x-auto { overflow-x: auto; }
.table { width: 100%; border-collapse: collapse; }
.table th { background: #f8fafc; color: #374151; padding: 0.75rem 1rem; text-align: left; font-weight: 600; font-size: 0.75rem; text-transform: uppercase; letter-spacing: 0.05em; border-bottom: 1px solid #e5e7eb; }
.table td { padding: 1rem; border-bottom: 1px solid #f1f5f9; vertical-align: top; }
.table tr:last-child td { border-bottom: none; }
.table tr:hover { background: #f8fafc; }
.alert { padding: 1rem; border-radius: 8px; margin-bottom: 1rem; border: 1px solid; }
.alert-error { background: #fef2f2; border-color: #fecaca; color: #dc2626; }
.alert-success { background: #f0f9ff; border-color: #0ea5e9; color: #0369a1; }
.flex { display: flex; }
.justify-between { justify-content: space-between; }
.items-center { align-items: center; }
.mb-3 { margin-bottom: 0.75rem; }
.mb-4 { margin-bottom: 1rem; }
.mb-6 { margin-bottom: 1.5rem; }
.mb-8 { margin-bottom: 2rem; }
.mr-2 { margin-right: 0.5rem; }
.mt-4 { margin-top: 1rem; }
.font-mono { font-family: ui-monospace, SFMono-Regular, monospace; }
.font-medium { font-weight: 500; }
.font-semibold { font-weight: 600; }
.font-bold { font-weight: 700; }
.capitalize { text-transform: capitalize; }
.text-sm { font-size: 0.875rem; }
.text-lg { font-size: 1.125rem; }
.text-xl { font-size: 1.25rem; }
.text-2xl { font-size: 1.5rem; }
.text-3xl { font-size: 1.875rem; }
.text-blue-600 { color: #2563eb; }
.text-red-600 { color: #dc2626; }
.text-orange-600 { color: #ea580c; }
.text-gray-500 { color: #6b7280; }
.text-gray-600 { color: #4b5563; }
.text-gray-900 { color: #111827; }
.hover\\:underline:hover { text-decoration: underline; }
.skeleton { background: linear-gradient(90deg, #f1f5f9 25%, #e2e8f0 37%, #f1f5f9 63%); background-size: 400% 100%; animation: skeleton 1.5s ease-in-out infinite; }
@keyframes skeleton { 0% { background-position: 100% 50%; } 100% { background-position: 0% 50%; } }
.skeleton-row { height: 3.5rem; border-radius: 6px; margin-bottom: 0.5rem; }
.skeleton-header { height: 2.5rem; border-radius: 6px; margin-bottom: 1rem; }
.loading { padding: 1.5rem; }
small { font-size: 0.75rem; }
.header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 2rem; gap: 1rem; }
.stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 1rem; margin-bottom: 2rem; }
.stat { background: #f1f5f9; padding: 1rem; border-radius: 6px; text-align: center; }
.stat-number { font-size: 2rem; font-weight: bold; color: #1f2937; }
.stat-label { color: #6b7280; font-size: 0.875rem; }
.grid-3 { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 1.5rem; margin-bottom: 1.5rem; }
.break-all { word-break: break-all; }
`;

// Client code for /admin. Kept as a real function so it is syntax-checked;
// it is served via Function.prototype.toString() and must not reference
// anything outside its own body.
function adminClientApp() {
  'use strict';
  var STORAGE_KEY = 'shortUrlAdminKey';
  var SHORT_CODE_RE = /^[A-Za-z0-9_-]{1,64}$/;
  var RESERVED = ['admin', 'api', 'analytics', 'health'];
  var adminKey = '';
  var currentPage = 1;
  var totalPages = 1;

  function $(id) { return document.getElementById(id); }
  function show(el) { el.classList.remove('hidden'); }
  function hide(el) { el.classList.add('hidden'); }

  function readKey() {
    try { return sessionStorage.getItem(STORAGE_KEY) || ''; } catch (e) { return ''; }
  }
  function storeKey(key) {
    try {
      if (key) sessionStorage.setItem(STORAGE_KEY, key);
      else sessionStorage.removeItem(STORAGE_KEY);
    } catch (e) { /* storage unavailable: key stays in memory only */ }
  }

  // Old bookmarks may still carry ?key=. Remove it from the address bar and
  // history without using it: the key must never live in a URL.
  (function stripKeyFromUrl() {
    var u = new URL(window.location.href);
    if (u.searchParams.has('key')) {
      u.searchParams.delete('key');
      history.replaceState(null, '', u.pathname + u.search + u.hash);
    }
  })();

  function setMessage(containerId, text, kind) {
    var container = $(containerId);
    container.textContent = '';
    if (!text) return;
    var div = document.createElement('div');
    div.className = 'alert ' + (kind === 'success' ? 'alert-success' : 'alert-error');
    div.textContent = text;
    container.appendChild(div);
  }
  function showError(text) { setMessage('error-container', text, 'error'); }
  function showSuccess(text) { setMessage('error-container', text, 'success'); }
  function clearError() { setMessage('error-container', ''); }

  function safeHttpUrl(value) {
    try {
      var u = new URL(value);
      return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
    } catch (e) { return null; }
  }

  function formatTimestamps(root) {
    root.querySelectorAll('time.timestamp[datetime]').forEach(function (el) {
      var date = new Date(el.getAttribute('datetime'));
      if (isNaN(date.getTime())) return;
      el.textContent = date.toLocaleString(undefined, {
        year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short'
      });
    });
  }

  async function apiRequest(endpoint, options) {
    options = options || {};
    var headers = Object.assign({ 'Authorization': 'Bearer ' + adminKey }, options.headers || {});
    if (options.body) headers['Content-Type'] = 'application/json';
    var response = await fetch(endpoint, Object.assign({}, options, {
      headers: headers,
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer'
    }));
    if (response.status === 401) {
      logout('Invalid or missing admin key.');
      throw new Error('Unauthorized');
    }
    if (!response.ok) {
      var data = await response.json().catch(function () { return {}; });
      throw new Error(data.error || 'Request failed (' + response.status + ')');
    }
    return response;
  }
  async function apiJson(endpoint, options) {
    var response = await apiRequest(endpoint, options);
    return response.json();
  }

  function login(key) {
    adminKey = key;
    storeKey(key);
    setMessage('auth-error', '');
    hide($('auth-form'));
    hide($('analytics-view'));
    show($('admin-panel'));
    loadLinks();
  }

  function logout(message) {
    adminKey = '';
    storeKey('');
    $('admin-key').value = '';
    hide($('admin-panel'));
    hide($('analytics-view'));
    show($('auth-form'));
    setMessage('auth-error', message || '', 'error');
  }

  function generateRandomId() {
    var chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
    var bytes = new Uint8Array(6);
    crypto.getRandomValues(bytes);
    var out = '';
    for (var i = 0; i < bytes.length; i++) out += chars.charAt(bytes[i] % chars.length);
    return out;
  }

  function showCreateForm() {
    show($('create-form'));
    $('short-code').value = generateRandomId();
    setTimeout(function () { $('destination-url').focus(); }, 100);
  }
  function hideCreateForm() {
    hide($('create-form'));
    $('short-code').value = '';
    $('destination-url').value = '';
    $('notes').value = '';
  }

  function cell(className, text) {
    var td = document.createElement('td');
    if (className) td.className = className;
    if (text !== undefined) td.textContent = text;
    return td;
  }
  function actionButton(label, className, onClick) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn btn-outline btn-small mr-2 ' + (className || '');
    b.textContent = label;
    b.addEventListener('click', onClick);
    return b;
  }

  function displayLinks(links) {
    var tbody = $('links-table');
    tbody.textContent = '';
    links.forEach(function (link) {
      var tr = document.createElement('tr');

      var codeCell = cell('font-mono font-medium');
      var codeLink = document.createElement('a');
      codeLink.href = '#';
      codeLink.className = 'text-blue-600 hover:underline';
      codeLink.title = 'View analytics';
      codeLink.textContent = link.short_code;
      codeLink.addEventListener('click', function (e) { e.preventDefault(); openAnalytics(link.short_code); });
      codeCell.appendChild(codeLink);
      tr.appendChild(codeCell);

      var dest = String(link.destination_url || '');
      var label = dest.length > 50 ? dest.substring(0, 50) + '...' : dest;
      var destCell = cell('text-sm break-all');
      var safe = safeHttpUrl(dest);
      if (safe) {
        var destLink = document.createElement('a');
        destLink.href = safe;
        destLink.target = '_blank';
        destLink.rel = 'noopener noreferrer';
        destLink.className = 'text-gray-900 hover:underline';
        destLink.textContent = label;
        destCell.appendChild(destLink);
      } else {
        destCell.textContent = label;
      }
      tr.appendChild(destCell);

      tr.appendChild(cell('text-sm text-gray-600', link.notes || '-'));
      tr.appendChild(cell('font-medium text-gray-900', String(link.click_count)));
      tr.appendChild(cell('text-sm text-gray-600', link.last_clicked ? new Date(link.last_clicked).toLocaleDateString() : 'Never'));
      tr.appendChild(cell('text-sm text-gray-600', new Date(link.created_at).toLocaleDateString()));

      var actions = cell('');
      var test = document.createElement('a');
      test.href = window.location.origin + '/' + encodeURIComponent(link.short_code);
      test.target = '_blank';
      test.rel = 'noopener noreferrer';
      test.className = 'btn btn-outline btn-small mr-2';
      test.title = 'Test redirect';
      test.textContent = 'Test';
      actions.appendChild(test);
      actions.appendChild(actionButton('Reset', 'text-orange-600', function () { resetLinkStats(link.id); }));
      actions.appendChild(actionButton('Delete', 'text-red-600', function () { deleteLink(link.id); }));
      tr.appendChild(actions);

      tbody.appendChild(tr);
    });
  }

  function updatePagination(pagination) {
    currentPage = pagination.page;
    totalPages = Math.max(1, pagination.pages);
    $('page-info').textContent = 'Page ' + pagination.page + ' of ' + totalPages;
  }

  async function loadLinks() {
    clearError();
    show($('loading-skeleton'));
    hide($('table-container'));
    try {
      var data = await apiJson('/api/admin/links?page=' + currentPage);
      displayLinks(data.links);
      updatePagination(data.pagination);
    } catch (error) {
      if (error.message !== 'Unauthorized') showError(error.message);
    } finally {
      hide($('loading-skeleton'));
      show($('table-container'));
    }
  }

  async function createLink() {
    var shortCode = $('short-code').value.trim();
    var destinationUrl = $('destination-url').value.trim();
    var notes = $('notes').value;
    if (!shortCode || !destinationUrl) { showError('Please fill in both fields'); return; }
    if (!SHORT_CODE_RE.test(shortCode) || RESERVED.indexOf(shortCode.toLowerCase()) !== -1) {
      showError('Short code must be 1-64 letters, digits, "-" or "_", and not a reserved word.');
      return;
    }
    try {
      await apiJson('/api/admin/links', {
        method: 'POST',
        body: JSON.stringify({ shortCode: shortCode, destinationUrl: destinationUrl, notes: notes })
      });
      var fullUrl = window.location.origin + '/' + shortCode;
      hideCreateForm();
      await loadLinks();
      try {
        await navigator.clipboard.writeText(fullUrl);
        showSuccess('Link created and copied to clipboard: ' + fullUrl);
      } catch (e) {
        showSuccess('Link created: ' + fullUrl + ' (could not copy to clipboard)');
      }
    } catch (error) {
      if (error.message !== 'Unauthorized') showError(error.message);
    }
  }

  async function deleteLink(id) {
    if (!confirm('Are you sure?')) return;
    try {
      await apiJson('/api/admin/links/' + Number(id), { method: 'DELETE' });
      loadLinks();
    } catch (error) {
      if (error.message !== 'Unauthorized') showError(error.message);
    }
  }

  async function resetLinkStats(id) {
    var message = 'Are you sure you want to reset all statistics for this link? This will:' +
      '\n\n- Reset click count to 0\n- Clear last clicked date\n- Delete all analytics logs' +
      '\n\nThis action cannot be undone.';
    if (!confirm(message)) return;
    try {
      await apiJson('/api/admin/links/' + Number(id) + '/reset', { method: 'POST' });
      await loadLinks();
      showSuccess('Link statistics reset successfully');
    } catch (error) {
      if (error.message !== 'Unauthorized') showError(error.message);
    }
  }

  // The analytics page is server-rendered (every value escaped) and requires
  // the Bearer header, so it is fetched here and shown in place. DOMParser
  // output is inert: no scripts or handlers run while it is parsed.
  async function openAnalytics(shortCode) {
    clearError();
    try {
      var response = await apiRequest('/analytics/' + encodeURIComponent(shortCode), { headers: { 'Accept': 'text/html' } });
      var html = await response.text();
      var doc = new DOMParser().parseFromString(html, 'text/html');
      var page = doc.querySelector('.analytics-page');
      if (!page) throw new Error('Could not load analytics');
      var view = $('analytics-view');
      view.textContent = '';
      view.appendChild(document.adoptNode(page));
      view.querySelectorAll('[data-back-to-admin]').forEach(function (el) {
        el.addEventListener('click', function (e) { e.preventDefault(); closeAnalytics(); });
      });
      formatTimestamps(view);
      hide($('admin-panel'));
      show(view);
      window.scrollTo(0, 0);
    } catch (error) {
      if (error.message !== 'Unauthorized') showError(error.message);
    }
  }
  function closeAnalytics() {
    var view = $('analytics-view');
    view.textContent = '';
    hide(view);
    show($('admin-panel'));
  }

  document.addEventListener('DOMContentLoaded', function () {
    $('auth-form-el').addEventListener('submit', function (e) {
      e.preventDefault();
      var key = $('admin-key').value.trim();
      if (key) login(key);
    });
    $('logout-btn').addEventListener('click', function () { logout(''); });
    $('show-create-btn').addEventListener('click', showCreateForm);
    $('cancel-create-btn').addEventListener('click', hideCreateForm);
    $('create-form-el').addEventListener('submit', function (e) { e.preventDefault(); createLink(); });
    $('prev-page-btn').addEventListener('click', function () { if (currentPage > 1) { currentPage--; loadLinks(); } });
    $('next-page-btn').addEventListener('click', function () { if (currentPage < totalPages) { currentPage++; loadLinks(); } });

    var stored = readKey();
    if (stored) login(stored);
  });
}

// Client code for the standalone analytics page: only formats timestamps.
function analyticsClientApp() {
  'use strict';
  document.addEventListener('DOMContentLoaded', function () {
    document.querySelectorAll('time.timestamp[datetime]').forEach(function (el) {
      var date = new Date(el.getAttribute('datetime'));
      if (isNaN(date.getTime())) return;
      el.textContent = date.toLocaleString(undefined, {
        year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short'
      });
    });
  });
}

// Wrangler's bundler (esbuild keepNames) inserts __name(fn, "name") calls into
// function bodies. Those survive toString() but the helper does not exist in
// the browser, so define a no-op before the client code runs.
const NAME_SHIM = 'var __name = function (fn) { return fn; };\n';
export const ADMIN_JS = `${NAME_SHIM}(${adminClientApp.toString()})();\n`;
export const ANALYTICS_JS = `${NAME_SHIM}(${analyticsClientApp.toString()})();\n`;

export const ADMIN_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta name="referrer" content="no-referrer">
    <title>Short URL Admin</title>
    <link rel="stylesheet" href="/admin/app.css">
    <script src="/admin/app.js" defer></script>
</head>
<body>
    <div class="container">
        <div id="auth-form" class="card">
            <header class="mb-8">
                <h1 class="text-3xl font-bold text-gray-900">Short URL Manager</h1>
            </header>
            <h2 class="text-lg font-semibold mb-4">Enter Admin Key</h2>
            <div id="auth-error"></div>
            <form id="auth-form-el">
                <input type="password" id="admin-key" class="input mb-3" placeholder="Admin key" autocomplete="current-password" required>
                <button type="submit" class="btn">Access Admin</button>
            </form>
        </div>
        <div id="admin-panel" class="hidden">
            <header class="flex justify-between items-center mb-8">
                <h1 class="text-3xl font-bold text-gray-900">Short URL Manager</h1>
                <button type="button" id="logout-btn" class="btn btn-outline">Logout</button>
            </header>
            <div class="flex justify-between items-center mb-6">
                <h2 class="text-2xl font-semibold text-gray-900">Link Management</h2>
                <button type="button" id="show-create-btn" class="btn">Create New Link</button>
            </div>
            <div id="error-container"></div>
            <div id="create-form" class="card card-muted hidden">
                <h3 class="font-semibold mb-3">Create New Link</h3>
                <form id="create-form-el">
                    <div class="mb-4">
                        <input type="text" id="short-code" class="input" placeholder="Short code (letters, digits, - and _)" pattern="[A-Za-z0-9_\\-]{1,64}" maxlength="64" autocomplete="off" required>
                    </div>
                    <div class="mb-4">
                        <input type="url" id="destination-url" class="input" placeholder="Destination URL (https://...)" maxlength="2048" autocomplete="url" required>
                    </div>
                    <div class="mb-4">
                        <input type="text" id="notes" class="input" placeholder="Notes" maxlength="500" autocomplete="off">
                    </div>
                    <button type="submit" class="btn mr-2">Create &amp; Copy Link</button>
                    <button type="button" id="cancel-create-btn" class="btn btn-outline">Cancel</button>
                </form>
            </div>
            <div class="card p-0">
                <div id="loading-skeleton" class="loading hidden">
                    <div class="skeleton skeleton-header"></div>
                    <div class="skeleton skeleton-row"></div>
                    <div class="skeleton skeleton-row"></div>
                    <div class="skeleton skeleton-row"></div>
                </div>
                <div id="table-container" class="table-container overflow-x-auto">
                    <table class="table">
                        <thead>
                            <tr>
                                <th>Short Code</th>
                                <th>Destination URL</th>
                                <th>Notes</th>
                                <th>Clicks</th>
                                <th>Last Click</th>
                                <th>Created</th>
                                <th>Actions</th>
                            </tr>
                        </thead>
                        <tbody id="links-table"></tbody>
                    </table>
                </div>
            </div>
            <div class="mt-4 flex justify-between items-center">
                <span id="page-info"></span>
                <div>
                    <button type="button" id="prev-page-btn" class="btn btn-outline mr-2">Previous</button>
                    <button type="button" id="next-page-btn" class="btn btn-outline">Next</button>
                </div>
            </div>
        </div>
        <div id="analytics-view" class="hidden"></div>
    </div>
</body>
</html>
`;

function countBy(entries, keyFn) {
  const map = new Map();
  for (const entry of entries) {
    const key = keyFn(entry);
    if (key === null || key === undefined) continue;
    map.set(key, (map.get(key) || 0) + 1);
  }
  return [...map].sort((a, b) => b[1] - a[1]);
}

function refererSource(referer) {
  if (!referer) return 'Direct';
  const parsed = parseHttpUrl(referer);
  return parsed ? parsed.hostname : 'Other';
}

function renderReferer(referer) {
  if (!referer) return 'Direct';
  const parsed = parseHttpUrl(referer);
  if (!parsed) return `<span class="text-gray-500">${escapeHtml(String(referer).slice(0, 60))}</span>`;
  return `<a href="${escapeHtml(parsed.href)}" target="_blank" rel="noopener noreferrer" class="text-blue-600">${escapeHtml(parsed.hostname)}</a>`;
}

function renderDestination(destination) {
  const parsed = parseHttpUrl(destination);
  if (!parsed) return `<span class="break-all">${escapeHtml(destination)}</span>`;
  return `<a href="${escapeHtml(parsed.href)}" target="_blank" rel="noopener noreferrer" class="text-blue-600 break-all">${escapeHtml(destination)}</a>`;
}

function truncate(value, length) {
  const s = String(value ?? '');
  return s.length > length ? `${s.substring(0, length)}...` : s;
}

function countRows(rows) {
  return rows.map(([name, count]) => `<tr><td class="capitalize">${escapeHtml(name)}</td><td>${escapeHtml(count)}</td></tr>`).join('');
}

/** Render the analytics page. `link` and `entries` come straight from D1. */
export function renderAnalyticsPage({ shortCode, link, entries, timeZone, now = Date.now() }) {
  const e = escapeHtml;
  const dayAgo = new Date(now - 24 * 60 * 60 * 1000).toISOString();
  const uniqueVisitors = new Set(entries.map((a) => a.ip_address).filter(Boolean)).size;
  const countries = new Set(entries.map((a) => a.country).filter(Boolean)).size;
  const last24h = entries.filter((a) => a.timestamp > dayAgo).length;

  const topCountries = countBy(entries, (a) => a.country || null).slice(0, 10);
  const devices = countBy(entries, (a) => a.device_type || 'unknown');
  const referrers = countBy(entries, (a) => refererSource(a.referer)).slice(0, 10);

  const recentRows = entries.slice(0, 50).map((a) => `
                        <tr>
                            <td class="text-sm"><time class="timestamp" datetime="${e(a.timestamp)}">${e(formatInTimezone(a.timestamp, timeZone))}</time></td>
                            <td class="text-sm">${e(a.country || 'Unknown')}${a.region ? `, ${e(a.region)}` : ''}${a.city ? `<br><small class="text-gray-500">${e(a.city)}</small>` : ''}</td>
                            <td class="text-sm"><span class="capitalize">${e(a.device_type || 'unknown')}</span>${a.user_agent ? `<br><small class="text-gray-500" title="${e(a.user_agent)}">${e(truncate(a.user_agent, 40))}</small>` : ''}</td>
                            <td class="text-sm">${a.as_organization ? e(truncate(a.as_organization, 20)) : '-'}${a.colo ? `<br><small class="text-gray-500">DC: ${e(a.colo)}</small>` : ''}</td>
                            <td class="text-sm">${e(a.http_protocol || '-')}${a.tls_version ? `<br><small class="text-gray-500">${e(a.tls_version)}</small>` : ''}${a.client_tcp_rtt ? `<br><small class="text-gray-500">${e(a.client_tcp_rtt)}ms RTT</small>` : ''}</td>
                            <td class="text-sm">${renderReferer(a.referer)}${a.bot_category ? `<br><small class="text-gray-500">Bot: ${e(a.bot_category)}</small>` : ''}</td>
                        </tr>`).join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta name="referrer" content="no-referrer">
    <title>Analytics for ${e(shortCode)}</title>
    <link rel="stylesheet" href="/admin/app.css">
    <script src="/admin/analytics.js" defer></script>
</head>
<body>
<div class="container analytics-page">
    <div class="header">
        <div>
            <h1>Analytics for <span class="font-mono text-blue-600">${e(shortCode)}</span></h1>
            <p class="text-gray-500">Destination: ${renderDestination(link.destination_url)}</p>
            ${link.notes ? `<p class="text-gray-500">Notes: ${e(link.notes)}</p>` : ''}
        </div>
        <a href="/admin" class="btn" data-back-to-admin>&larr; Back to Admin</a>
    </div>

    <div class="stats">
        <div class="stat"><div class="stat-number">${e(link.click_count)}</div><div class="stat-label">Total Clicks</div></div>
        <div class="stat"><div class="stat-number">${e(uniqueVisitors)}</div><div class="stat-label">Unique Visitors (recent)</div></div>
        <div class="stat"><div class="stat-number">${e(countries)}</div><div class="stat-label">Countries</div></div>
        <div class="stat"><div class="stat-number">${e(last24h)}</div><div class="stat-label">Last 24h</div></div>
    </div>

    <div class="grid-3">
        <div>
            <h3 class="text-xl font-semibold text-gray-900 mb-4">Top Countries</h3>
            <div class="card p-0"><div class="table-container"><table class="table">
                <thead><tr><th>Country</th><th>Clicks</th></tr></thead>
                <tbody>${countRows(topCountries)}</tbody>
            </table></div></div>
        </div>
        <div>
            <h3 class="text-xl font-semibold text-gray-900 mb-4">Device Types</h3>
            <div class="card p-0"><div class="table-container"><table class="table">
                <thead><tr><th>Device</th><th>Clicks</th></tr></thead>
                <tbody>${countRows(devices)}</tbody>
            </table></div></div>
        </div>
        <div>
            <h3 class="text-xl font-semibold text-gray-900 mb-4">Top Referrers</h3>
            <div class="card p-0"><div class="table-container"><table class="table">
                <thead><tr><th>Source</th><th>Clicks</th></tr></thead>
                <tbody>${referrers.map(([name, count]) => `<tr><td>${e(name)}</td><td>${e(count)}</td></tr>`).join('')}</tbody>
            </table></div></div>
        </div>
    </div>

    <div>
        <h3 class="text-xl font-semibold text-gray-900 mb-4">Recent Clicks</h3>
        <div class="card p-0"><div class="table-container overflow-x-auto"><table class="table">
            <thead><tr><th>Timestamp</th><th>Location</th><th>Device</th><th>Network</th><th>Protocol</th><th>Referrer</th></tr></thead>
            <tbody>${recentRows}
            </tbody>
        </table></div></div>
    </div>
</div>
</body>
</html>
`;
}
