/**
 * Morning Dashboard — read-only view over the Garage, Finance and Flow Sheets.
 *
 * The code only ever reads. Apps Script needs the full "spreadsheets" scope for
 * SpreadsheetApp.openById (the readonly scope is not accepted for it).
 *
 * Deploy as a Web App: Execute as "Me", Who has access "Only myself".
 * Sheet IDs live in Script Properties (Project Settings → Script Properties):
 *   GARAGE_SHEET_ID, FINANCE_SHEET_ID, FLOW_SHEET_ID
 */

var DASH_VERSION = '2.3.0';
var CACHE_KEY = 'dashboard:v2';
var CACHE_SECONDS = 1800;     // 30 min; the warm-up trigger refreshes it every 15
var CACHE_CHUNK = 90000;      // CacheService values max out at 100KB

var SOURCES = [
  { key: 'flow', name: 'Flow', prop: 'FLOW_SHEET_ID', appProp: 'FLOW_APP_URL', reader: function (ss, ctx) { return readFlow_(ss, ctx); } },
  { key: 'finance', name: 'Finance', prop: 'FINANCE_SHEET_ID', appProp: 'FINANCE_APP_URL', reader: function (ss, ctx) { return readFinance_(ss, ctx); } },
  { key: 'garage', name: 'Garage', prop: 'GARAGE_SHEET_ID', appProp: 'GARAGE_APP_URL', reader: function (ss, ctx) { return readGarage_(ss, ctx); } },
  { key: 'vault', name: 'Vault', prop: 'VAULT_SHEET_ID', appProp: 'VAULT_APP_URL', optional: true, reader: function (ss, ctx) { return readVault_(ss, ctx); } },
  // Life tab. These apps save only when something changes, so a quiet month is normal (staleDays).
  { key: 'career', name: 'NextRole', prop: 'NEXTROLE_SHEET_ID', appProp: 'NEXTROLE_APP_URL', optional: true, staleDays: 45, reader: function (ss, ctx) { return readCareer_(ss, ctx); } },
  { key: 'voyage', name: 'Voyage', prop: 'VOYAGE_SHEET_ID', appProp: 'VOYAGE_APP_URL', optional: true, staleDays: 120, reader: function (ss, ctx) { return readVoyage_(ss, ctx); } },
  { key: 'nest', name: 'Nest', prop: 'NEST_SHEET_ID', appProp: 'NEST_APP_URL', optional: true, staleDays: 45, reader: function (ss, ctx) { return readNest_(ss, ctx); } },
  // Business app: not a sheet. Its web app hands back a small summary when given BUSINESS_KEY.
  { key: 'business', name: 'Business', prop: 'BUSINESS_URL', keyProp: 'BUSINESS_KEY', appProp: 'BUSINESS_APP_URL', optional: true, staleDays: 7, fetch: true }
];

// Home-screen / tab icon, served from the public repo (docs/icons). Apps Script needs a URL ending in .png.
var ICON_URL = 'https://raw.githubusercontent.com/Syahman312/Dashboard/claude/quirky-albattani-2xi1ko/docs/icons/icon-192.png';

/**
 * Two ways in, and the access key is never part of an address:
 *   GET  /exec          the dashboard page; it asks for the key once and keeps it on the device
 *   POST /exec          the data, for the home-screen app; body is {"key": "...", "force": true}
 *                       or {"sess": "..."} after Sign in with Google (see googleSignIn_)
 * Addresses end up in browser history, bookmarks, chats and logs, so a key in a
 * link (…?key=) is refused rather than checked.
 */
function doGet(e) {
  var p = (e && e.parameter) || {};
  if (p.format === 'json' || p.key) {
    return jsonOut_({ ok: false, error: 'locked: keys in links are not accepted. Update the dashboard app and enter the key in it.' });
  }
  var page = HtmlService.createHtmlOutputFromFile('Index')
    .setTitle('Dashboard')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1, viewport-fit=cover');
  // Nice-to-haves: never let them stop the page from loading.
  try { page.setFaviconUrl(ICON_URL); } catch (err) { /* icon unavailable */ }
  try { page.addMetaTag('mobile-web-app-capable', 'yes'); } catch (err) { /* tag not allowed */ }
  return page;
}

/** Data for the home-screen app. Sent as text/plain so browsers need no preflight. */
function doPost(e) {
  var body = {};
  try { body = JSON.parse((e && e.postData && e.postData.contents) || '{}') || {}; } catch (err) { body = {}; }
  // Sign in with Google: the client ID is public (it is in every Google sign-in page), so "hello" may share it
  if (body.action === 'hello') return jsonOut_({ ok: true, clientId: PropertiesService.getScriptProperties().getProperty('DASH_CLIENT_ID') || '' });
  if (body.action === 'signin') return jsonOut_(googleSignIn_(body.at));
  return jsonResponse_({ key: body.key, sess: body.sess, force: body.force === true ? '1' : '' });
}

/* ---------- Sign in with Google (same Client ID as Ledger) ----------
 * The page gets a Google access token and sends it once. Google says whose it is;
 * only the account that owns this script (or DASH_EMAILS) gets a device pass back.
 * The pass is stored hashed, lasts SESSION_DAYS, and signOutEverywhere ends them all. */
var SESSION_DAYS = 180;

function googleSignIn_(at) {
  var props = PropertiesService.getScriptProperties(), cid = props.getProperty('DASH_CLIENT_ID');
  if (!cid) return { ok: false, error: 'Sign in with Google is off: add DASH_CLIENT_ID (the Client ID from Ledger\'s Settings) in Script Properties.' };
  if (!/^[\w.\-~+\/]{20,4096}$/.test(String(at || ''))) return { ok: false, error: 'Google did not accept this sign-in. Try again.' };
  var r = UrlFetchApp.fetch('https://oauth2.googleapis.com/tokeninfo?access_token=' + encodeURIComponent(at), { muteHttpExceptions: true }), t = {};
  try { t = JSON.parse(r.getContentText() || '{}'); } catch (err) { t = {}; }
  if (r.getResponseCode() !== 200 || !t.email) return { ok: false, error: 'Google did not accept this sign-in. Try again.' };
  if (t.aud !== cid && t.azp !== cid) return { ok: false, error: 'This sign-in is for a different app. Check DASH_CLIENT_ID.' };
  if (String(t.email_verified) !== 'true') return { ok: false, error: 'Verify your Google email address first.' };
  var email = String(t.email).toLowerCase();
  if (allowedEmails_().indexOf(email) < 0) return { ok: false, error: email + ' may not open this dashboard. Sign in with the Google account that owns it.' };
  var sess = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '');
  props.setProperty('s_' + sha256_(sess), JSON.stringify({ email: email, at: Date.now() }));
  return { ok: true, sess: sess, email: email };
}

function allowedEmails_() {
  var own = ''; try { own = Session.getEffectiveUser().getEmail(); } catch (err) { own = ''; }
  var more = PropertiesService.getScriptProperties().getProperty('DASH_EMAILS') || '';
  return (own + ',' + more).split(',').map(function (x) { return x.trim().toLowerCase(); }).filter(String);
}

/** True for a live device pass. Passes of removed accounts or older than SESSION_DAYS are deleted. */
function sessionOk_(sess) {
  if (!/^[0-9a-f]{64}$/.test(String(sess || ''))) return false;
  var props = PropertiesService.getScriptProperties(), k = 's_' + sha256_(sess), v = null;
  try { v = JSON.parse(props.getProperty(k) || 'null'); } catch (err) { v = null; }
  if (!v) return false;
  if (Date.now() - v.at > SESSION_DAYS * 864e5 || allowedEmails_().indexOf(v.email) < 0) { props.deleteProperty(k); return false; }
  return true;
}

function sha256_(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s).map(function (b) { return ((b + 256) % 256 + 0x100).toString(16).slice(1); }).join('');
}

/** Run from the editor if a phone is lost: every device has to sign in again. */
function signOutEverywhere() {
  editorOnly_();
  var props = PropertiesService.getScriptProperties(), all = props.getProperties(), n = 0;
  Object.keys(all).forEach(function (k) { if (/^s_[0-9a-f]{64}$/.test(k)) { props.deleteProperty(k); n++; } });
  Logger.log(n + ' device(s) signed out.');
}

function jsonOut_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function jsonResponse_(p) {
  var body;
  try {
    if (!sessionOk_(p.sess)) { if (p.sess && !p.key) throw new Error('locked: signed out'); checkKey_(p.key); }
    body = '{"ok":true,"data":' + getDashboardJson_(p.force === '1') + '}';
  } catch (err) {
    body = JSON.stringify({ ok: false, error: String(err && err.message || err) });
  }
  return ContentService.createTextOutput(body).setMimeType(ContentService.MimeType.JSON);
}

/** Called from the page with google.script.run. Returns a JSON string (Dates can't cross over). */
function getDashboard(force, key) {
  checkKey_(key);
  return getDashboardJson_(force);
}

function getDashboardJson_(force) {
  if (!force) {
    var hit = cacheGet_();
    if (hit) return hit;
  }
  return refreshCache_();
}

/* ---------- Access key ---------- */

function checkKey_(given) {
  var key = PropertiesService.getScriptProperties().getProperty('DASH_KEY');
  if (!key) throw new Error('No access key yet: run createAccessKey in the editor');
  var g = String(given || '');
  // Compare every character so the time taken does not reveal how much matched.
  var diff = g.length ^ key.length;
  for (var i = 0; i < key.length; i++) diff |= key.charCodeAt(i) ^ g.charCodeAt(i % Math.max(1, g.length));
  if (diff !== 0) throw new Error('locked');
}

/**
 * Run once from the editor (and again any time you want to lock out old links).
 * The new key is printed in the execution log.
 */
function createAccessKey() {
  editorOnly_();
  // 64 hex characters from two random UUIDs (about 244 bits of randomness)
  var key = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '').slice(0, 64);
  PropertiesService.getScriptProperties().setProperty('DASH_KEY', key);
  Logger.log('Your access key (keep it private): ' + key);
  Logger.log('The previous key stops working now. On each device, open the dashboard → Connection settings and enter this key.');
  Logger.log('Never put the key in a link or bookmark.');
}

/**
 * The web app is open to anyone with its link, and any top-level function can be
 * called from a page. Functions meant for the editor refuse those calls: from the
 * editor you are the active user; an anonymous visitor has no email.
 */
function editorOnly_() {
  var me = '';
  try { me = Session.getActiveUser().getEmail(); } catch (e) { me = ''; }
  if (!me) throw new Error('Run this from the Apps Script editor.');
}

function refreshCache_() {
  var json = JSON.stringify(buildDashboard_(new Date()));
  cachePut_(json);
  return json;
}

function cachePut_(json) {
  var cache = CacheService.getScriptCache(), parts = {}, n = Math.ceil(json.length / CACHE_CHUNK);
  for (var i = 0; i < n; i++) parts[CACHE_KEY + ':' + i] = json.substr(i * CACHE_CHUNK, CACHE_CHUNK);
  parts[CACHE_KEY] = String(n);
  try { cache.putAll(parts, CACHE_SECONDS); } catch (e) { /* cache is best-effort */ }
}

function cacheGet_() {
  var cache = CacheService.getScriptCache();
  var n = +cache.get(CACHE_KEY);
  if (!n) return null;
  var keys = [];
  for (var i = 0; i < n; i++) keys.push(CACHE_KEY + ':' + i);
  var got = cache.getAll(keys), out = '';
  for (var j = 0; j < n; j++) {
    if (got[keys[j]] === undefined) return null;
    out += got[keys[j]];
  }
  return out;
}

/**
 * Optional: run installWarmUp once from the editor. Every 15 minutes between
 * 6am and midnight it re-reads the Sheets, so the page opens instantly.
 */
function installWarmUp() {
  editorOnly_();
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'warmUp') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('warmUp').timeBased().everyMinutes(15).create();
  Logger.log('Warm-up installed: the dashboard will refresh every 15 minutes from 6am.');
}

function warmUp() {
  var hour = +Utilities.formatDate(new Date(), DASH.TZ, 'H');
  if (hour >= 6) refreshCache_();
}

function buildDashboard_(now, openById, fetchUrl, findFiles) {
  openById = openById || function (id) { return SpreadsheetApp.openById(id); };
  fetchUrl = fetchUrl || function (url) {
    var r = UrlFetchApp.fetch(url, { muteHttpExceptions: true, followRedirects: true });
    if (r.getResponseCode() !== 200) throw new Error('HTTP ' + r.getResponseCode());
    return r.getContentText();
  };
  var props = PropertiesService.getScriptProperties();
  var ctx = { now: now.getTime(), today: fmtDate_(now) };
  var out = { version: DASH_VERSION, generatedAt: ctx.now, today: ctx.today, sources: {}, issues: [] };

  SOURCES.forEach(function (src) {
    var t0 = Date.now();
    var id = props.getProperty(src.prop);
    var s = { name: src.name, ok: false, url: id && !src.fetch ? 'https://docs.google.com/spreadsheets/d/' + id + '/edit' : null,
      appUrl: safeAppUrl_(props.getProperty(src.appProp)), appProp: src.appProp };
    if (src.staleDays) s.staleDays = src.staleDays;
    if (!id && src.optional) { s.off = true; s.ms = 0; out.sources[src.key] = s; return; }
    try {
      if (!id) throw new Error('Script Property ' + src.prop + ' is not set');
      var res = src.fetch ? readBusiness_(id, props.getProperty(src.keyProp), fetchUrl) : src.reader(openById(id), ctx);
      s.ok = true;
      s.summary = res.summary;
      out.issues = out.issues.concat(res.issues);
    } catch (e) {
      s.error = String(e && e.message || e);
      out.issues.push({ source: src.key, level: 'error', area: 'connection', message: src.fetch ? 'Could not reach the ' + src.name + ' app' : 'Could not read the ' + src.name + ' sheet', detail: s.error });
    }
    s.ms = Date.now() - t0;
    out.sources[src.key] = s;
  });

  // Budget (Dashboard sheet → Budget tab), compared with this month's spending
  var dashId = props.getProperty('DASHBOARD_SHEET_ID'), fin = out.sources.finance;
  if (dashId && fin && fin.ok) {
    try {
      var b = applyBudget_(fin.summary, readBudget_(openById(dashId)), ctx);
      fin.summary.budget = b.budget;
      if (b.budget) b.budget.url = 'https://docs.google.com/spreadsheets/d/' + dashId + '/edit' + (b.gid !== undefined && b.gid !== null ? '#gid=' + b.gid : '');
      out.issues = out.issues.concat(b.issues);
    } catch (e) {
      out.issues.push({ source: 'finance', level: 'info', area: 'budget', message: 'Could not read the Budget tab', detail: String(e && e.message || e) });
    }
  }

  out.backups = backups_(out.sources, ctx, findFiles);
  out.backups.forEach(function (b) {
    if (b.days === null) out.issues.push({ source: b.key, level: 'warn', area: 'backup', message: 'No ' + b.name + ' backup found in Drive', detail: 'Looked for ' + b.look });
    else if (b.days > 3) out.issues.push({ source: b.key, level: 'warn', area: 'backup', message: 'Last ' + b.name + ' backup was ' + b.days + ' days ago', detail: 'Daily backups should run every day' });
  });
  out.issues = out.issues.concat(crossChecks_(out.sources, ctx));
  markRecovered_(out.issues, out.sources);
  addFixes_(out.issues);
  var rank = { error: 0, warn: 1, info: 2 };
  out.issues.sort(function (a, b) { return rank[a.level] - rank[b.level]; });
  out.counts = { error: 0, warn: 0, info: 0 };
  out.issues.forEach(function (i) { out.counts[i.level]++; });
  out.brief = brief_(out.sources, out.issues, ctx);
  out.upcoming = upcoming_(out.sources, ctx);
  out.todayStrip = today_(out.sources, ctx);
  out.sync = syncHealth_(out.sources, out.issues, ctx);
  out.alerts = alerts_(out.sources, out.sync, ctx);
  out.weekly = weekly_(out.sources, ctx);
  out.review = review_(out.sources, ctx);
  return out;
}

/* ---------- Overview building blocks ---------- */

/** Today strip: tasks and habits due, next Garage reminder, Vault documents expiring within 30 days. */
function today_(sources, ctx) {
  var t = { tasks: null, habits: null, garage: null, vault: null };
  var f = sources.flow && sources.flow.ok ? sources.flow.summary : null;
  if (f) {
    t.tasks = { due: f.tasks.today.length, overdue: f.tasks.overdueCount || 0, done: f.tasks.doneToday,
      items: f.tasks.today.slice(0, 4).map(function (x) { return { task: x.task, time: x.time, top3: x.top3 }; }) };
    var active = (f.habits || []);
    t.habits = { total: active.length, done: active.filter(function (h) { return h.doneToday; }).length,
      items: active.map(function (h) { return { icon: h.icon, habit: h.habit, done: h.doneToday, due: !h.doneToday && h.week < h.target }; }) };
  }
  var reminders = garageReminders_(sources).map(function (r) { return { car: r.car, label: r.label, date: r.date, daysLeft: r.daysLeft }; });
  reminders.sort(function (a, b) { return a.date < b.date ? -1 : 1; });
  t.garage = reminders[0] || null;
  var v = sources.vault && sources.vault.ok ? sources.vault.summary : null;
  if (v) t.vault = { count: v.expiring30.length + v.expired.length, expired: v.expired.length, items: v.expired.concat(v.expiring30).slice(0, 4) };
  return t;
}

/**
 * Sync health: when each app last saved to its sheet, and whether its sync is failing.
 * status: ok | stale (no save for 3+ days) | broken (failing since its last save) | error (sheet unreadable) | off
 */
function syncHealth_(sources, issues, ctx) {
  return Object.keys(sources).map(function (k) {
    var s = sources[k];
    var row = { key: k, name: s.name, lastChange: s.summary ? s.summary.lastChange || null : null, lastFailure: null, failures: 0 };
    issues.forEach(function (i) {
      if (i.source !== k || i.area !== 'sync' || !i.at) return;
      if (!row.lastFailure || i.at > row.lastFailure) row.lastFailure = i.at;
      var m = i.message.match(/(\d+)× in/); if (m && !i.recovered) row.failures += +m[1];
    });
    if (s.off) row.status = 'off';
    else if (!s.ok) row.status = 'error';
    else if (row.lastFailure && (!row.lastChange || row.lastFailure > row.lastChange + 60e3)) row.status = 'broken';
    else if (!row.lastChange || ctx.now - row.lastChange > (s.staleDays || 3) * 864e5) row.status = 'stale';
    else row.status = 'ok';
    return row;
  });
}

/** Everything that needs action, across all apps, in one list (most urgent first). */
function alerts_(sources, sync, ctx) {
  var out = [];
  var add = function (level, src, title, detail, date, view) {
    out.push({ level: level, src: src, title: title, detail: detail || '', date: date || null,
      days: date ? daysBetween_(ctx.today, date) : null, view: view || src });
  };
  sync.forEach(function (r) {
    if (r.status === 'broken') add('bad', r.key, r.name + ' sync is failing', r.failures ? r.failures + ' failures this week' : 'Its last save is older than its last failure', null, 'health');
    if (r.status === 'error') add('bad', r.key, r.key === 'business' ? 'Cannot reach the Business app' : 'Cannot read the ' + r.name + ' sheet', r.key === 'business' ? 'Check BUSINESS_URL and BUSINESS_KEY in Script Properties' : 'Check its Sheet ID in Script Properties', null, 'health');
  });
  var bz = sources.business && sources.business.ok ? sources.business.summary : null;
  if (bz) {
    if (bz.overdueCount) add('bad', 'business', bz.overdueCount + ' overdue invoice' + (bz.overdueCount === 1 ? '' : 's'), 'RM ' + bz.overdueAmount.toFixed(2) + ' late', null, 'business');
    if (bz.billsDueCount) add('warn', 'business', bz.billsDueCount + ' bill' + (bz.billsDueCount === 1 ? '' : 's') + ' due this week', 'RM ' + bz.billsDueAmount.toFixed(2) + ' to pay', null, 'business');
    if (bz.forecast && bz.forecast.d30 < 0) add('bad', 'business', 'Business cash runs short within 30 days', 'Forecast RM ' + bz.forecast.d30.toFixed(2), null, 'business');
    if (bz.close && bz.close.prevMonth && (!bz.close.lastLocked || bz.close.lastLocked < bz.close.prevMonth) && +ctx.today.slice(8, 10) >= 10) add('info', 'business', 'Close ' + bz.close.prevMonth + ' in the Business app', 'Month-end close not locked yet', null, 'business');
    if (bz.pendingApprovals) add('warn', 'business', bz.pendingApprovals + ' waiting for your OK', 'Approve or reject in the Business app', null, 'business');
  }
  var f = sources.flow && sources.flow.ok ? sources.flow.summary : null;
  if (f) {
    f.tasks.overdue.slice(0, 5).forEach(function (t) { add('bad', 'flow', 'Overdue: ' + t.task, '', t.date, 'flow'); });
    if (f.tasks.overdueCount > 5) add('bad', 'flow', (f.tasks.overdueCount - 5) + ' more overdue tasks', '', null, 'flow');
    var x = f.study && f.study.next;
    if (x && x.daysLeft <= 30 && x.targetHours && x.hours < x.targetHours * 0.6) add('warn', 'flow', x.code + ' exam: ' + x.hours + ' of ' + x.targetHours + ' h studied', '', x.exam, 'flow');
  }
  garageReminders_(sources).forEach(function (r) {
    if (r.daysLeft < 0) add('bad', 'garage', r.text + ' expired', '', r.date, 'garage');
    else if (r.daysLeft <= 60) add(r.daysLeft <= 30 ? 'warn' : 'info', 'garage', r.text + ' renewal', '', r.date, 'garage');
  });
  var v = sources.vault && sources.vault.ok ? sources.vault.summary : null;
  if (v) {
    v.expired.forEach(function (d) { add('bad', 'vault', d.title + ' has expired', (d.icon ? d.icon + ' ' : '') + d.category + (d.owner && d.owner !== 'Me' ? ' · ' + d.owner : ''), d.expiry, 'vault'); });
    v.upcoming.filter(function (d) { return d.daysLeft <= Math.max(30, d.lead); }).forEach(function (d) {
      add(d.daysLeft <= 30 ? 'warn' : 'info', 'vault', d.title + ' expires', (d.icon ? d.icon + ' ' : '') + d.category + (d.owner && d.owner !== 'Me' ? ' · ' + d.owner : ''), d.expiry, 'vault');
    });
  }
  lifeAlerts_(sources, add);
  var fin = sources.finance && sources.finance.ok ? sources.finance.summary : null;
  if (fin) {
    (fin.recurring || []).filter(function (r) { return r.daysUntil >= -3 && r.daysUntil <= 7; }).forEach(function (r) {
      add('info', 'finance', r.name + ' · RM ' + r.amount.toFixed(2), 'Expected from ' + r.account, r.next, 'money');
    });
    if (fin.budget) fin.budget.rows.filter(function (b) { return b.budget > 0 && b.spent > b.budget; }).forEach(function (b) {
      add('warn', 'finance', 'Over budget: ' + b.category, 'RM ' + b.spent.toFixed(2) + ' of RM ' + b.budget.toFixed(2), null, 'budget');
    });
    if (fin.payslip && fin.payslip.daysAgo > 35) add('info', 'finance', 'Add your latest payslip', 'Last one ' + fin.payslip.date, null, 'money');
  }
  var rank = { bad: 0, warn: 1, info: 2 };
  return out.sort(function (a, b) {
    var byLevel = rank[a.level] - rank[b.level];
    if (byLevel) return byLevel;
    // Sync problems lead: nothing else is trustworthy while an app cannot save.
    var sa = a.view === 'health' ? 0 : 1, sb = b.view === 'health' ? 0 : 1;
    if (sa !== sb) return sa - sb;
    var da = a.date || '9999-99-99', db = b.date || '9999-99-99';
    return da < db ? -1 : da > db ? 1 : 0;
  });
}

/** A handful of plain sentences for the top of the page. tone: bad | warn | good | info */
function brief_(sources, issues, ctx) {
  var out = [];
  var push = function (tone, src, text) { out.push({ tone: tone, src: src, text: text }); };

  // 1. Broken syncs come first: nothing else is trustworthy while they fail.
  ['flow', 'finance', 'garage'].forEach(function (k) {
    var s = sources[k];
    if (!s) return;
    if (!s.ok) { push('bad', k, s.name + ' sheet could not be read'); return; }
    var syncFails = issues.filter(function (i) { return i.source === k && i.area === 'sync' && !i.recovered; });
    if (syncFails.length) {
      var n = 0;
      syncFails.forEach(function (i) { var m = i.message.match(/(\d+)× in/); if (m) n = Math.max(n, +m[1]); });
      push('bad', k, s.name + ' is failing to sync' + (n ? ' (' + n + ' failures this week)' : '') + ' — check its Web App URL');
    }
  });

  var f = sources.flow && sources.flow.ok ? sources.flow.summary : null;
  if (f) {
    var t = f.tasks, parts = [];
    if (t.today.length) parts.push(t.today.length + ' due today');
    if (t.overdueCount) parts.push(t.overdueCount + ' overdue');
    if (parts.length) push(t.overdueCount ? 'warn' : 'info', 'flow', 'Tasks: ' + parts.join(', '));
    else if (!t.openTotal && !t.doneToday && f.lastChange === null) push('warn', 'flow', 'No tasks have reached the sheet from Flow yet');
    else push('good', 'flow', 'No tasks due today');
    var x = f.study && f.study.next;
    if (x && x.daysLeft <= 60) {
      var behind = x.targetHours && x.hours < x.targetHours * Math.max(0, 1 - x.daysLeft / 90);
      push(behind ? 'warn' : 'info', 'flow', x.code + ' exam in ' + x.daysLeft + ' days' +
        (x.targetHours ? ' — ' + x.hours + ' of ' + x.targetHours + ' h studied' : ''));
    }
    if (f.close && f.close.behind) push('warn', 'flow', 'Month-end close ' + f.close.period + ': ' + f.close.behind + ' item(s) behind (today is WD' + f.close.wd + ')');
  }

  var m = sources.finance && sources.finance.ok ? sources.finance.summary.month : null;
  if (m) {
    var diff = round2_(m.spent - m.prevSamePoint);
    push(diff > 0 ? 'warn' : 'good', 'finance', 'Spent RM ' + m.spent.toFixed(2) + ' this month, RM ' + Math.abs(diff).toFixed(2) +
      (diff > 0 ? ' more' : ' less') + ' than this point last month' + (m.projected ? ' (on pace for RM ' + Math.round(m.projected) + ')' : ''));
  }

  garageReminders_(sources).forEach(function (r) {
    if (r.daysLeft <= 45) push(r.daysLeft < 0 ? 'bad' : 'warn', 'garage', r.text + (r.daysLeft < 0 ? ' expired' : ' due in ' + r.daysLeft + ' days'));
  });
  lifeBrief_(sources, push);
  return out;
}

/** Dated things in the next 45 days, from every app, in one list. */
function upcoming_(sources, ctx) {
  var out = [], until = addDays_(ctx.today, 45);
  var add = function (date, label, src, tone) {
    if (date && date >= ctx.today && date <= until) out.push({ date: date, days: daysBetween_(ctx.today, date), label: label, src: src, tone: tone || '' });
  };
  var f = sources.flow && sources.flow.ok ? sources.flow.summary : null;
  if (f) {
    (f.tasks.upcoming || []).forEach(function (t) { add(t.date, t.task, 'flow'); });
    if (f.study && f.study.next) add(f.study.next.exam, f.study.next.code + ' exam', 'flow', 'warn');
  }
  var fin = sources.finance && sources.finance.ok ? sources.finance.summary : null;
  if (fin) {
    (fin.goals || []).forEach(function (g) { add(g.due, 'Goal: ' + g.goal, 'finance'); });
    if (fin.payslip) {
      var day = +fin.payslip.date.slice(8, 10), mk = monthKey_(ctx.today);
      for (var i = 0; i < 2; i++) {
        var k = addMonths_(mk, i);
        var last = new Date(Date.UTC(+k.slice(0, 4), +k.slice(5, 7), 0)).getUTCDate();
        var d = k + '-' + pad_(Math.min(day, last));
        if (d > fin.payslip.date && d >= ctx.today) { add(d, 'Payday (expected)', 'finance', 'good'); break; }
      }
    }
  }
  garageReminders_(sources).forEach(function (r) { add(r.date, r.text, 'garage', 'warn'); });
  lifeUpcoming_(sources, add);
  var bz = sources.business && sources.business.ok ? sources.business.summary : null;
  if (bz) (bz.due || []).forEach(function (x) { add(x.date, (x.type === 'bill' ? 'Pay ' : 'Collect ') + x.text + ' · RM ' + x.amount.toFixed(2), 'business', x.type === 'bill' ? 'warn' : 'good'); });
  out.sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
  return out.slice(0, 12);
}

/**
 * Link to the app itself (Script Properties FLOW_APP_URL, FINANCE_APP_URL, GARAGE_APP_URL).
 * Only https links are passed to the page.
 */
function safeAppUrl_(v) {
  v = String(v || '').trim();
  return /^https:\/\/[^\s"'<>]+$/i.test(v) ? v : null;
}

/**
 * Business summary from the Business web app (GET ?action=summary&key=...).
 * Only an Apps Script /exec URL is called, so the key never goes anywhere else.
 */
function readBusiness_(url, key, fetchUrl) {
  url = String(url || '').trim();
  if (!/^https:\/\/script\.google\.com\/(a\/[^\/]+\/)?macros\/s\/[\w-]+\/exec$/.test(url)) throw new Error('BUSINESS_URL must be the Business web app /exec link');
  if (!key) throw new Error('Script Property BUSINESS_KEY is not set');
  var text = fetchUrl(url + '?action=summary&key=' + encodeURIComponent(key)), j;
  try { j = JSON.parse(text); } catch (e) { throw new Error('Bad reply from the Business app (is BUSINESS_URL the /exec link?)'); }
  if (j.error) throw new Error(j.error === 'Wrong key' ? 'Wrong BUSINESS_KEY (must match SUMMARY_KEY in the Business app)' : j.error);
  var n = function (v) { return Number(v) || 0; }, opt = function (v) { return v === null || v === undefined || v === '' ? null : n(v); };
  var o = function (v) { return v && typeof v === 'object' ? v : null; }, month = o(j.month), fc = o(j.forecast), tax = o(j.tax), close = o(j.close), own = o(j.owner);
  var iso = function (v) { return /^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? String(v) : null; };
  return { issues: [], summary: { cash: n(j.cash), toCollect: n(j.toCollect), overdueCount: n(j.overdueCount), overdueAmount: n(j.overdueAmount),
    pendingApprovals: n(j.pendingApprovals), salesGoalPct: opt(j.salesGoalPct),
    lastChange: Date.parse(j.lastSync) || null,
    // newer Business app versions send these; older ones leave them null
    billsDueCount: opt(j.billsDueCount), billsDueAmount: opt(j.billsDueAmount), billsOwed: opt(j.billsOwed), netAssets: opt(j.netAssets),
    month: month ? { month: String(month.month || ''), sales: n(month.sales), costs: n(month.costs), net: n(month.net) } : null,
    forecast: fc ? { d30: n(fc.d30), d60: n(fc.d60), d90: n(fc.d90) } : null,
    tax: tax ? { rate: opt(tax.rate), reserve: n(tax.reserve) } : null,
    close: close ? { lastLocked: close.lastLocked ? String(close.lastLocked).slice(0, 7) : null, prevMonth: String(close.prevMonth || '').slice(0, 7) } : null,
    owner: own ? { share: opt(own.share), myShare: opt(own.myShare), drawingsMonth: n(own.drawingsMonth), capitalMonth: n(own.capitalMonth) } : null,
    due: (Array.isArray(j.due) ? j.due : []).filter(function (x) { return x && iso(x.date); }).slice(0, 12)
      .map(function (x) { return { type: x.type === 'bill' ? 'bill' : 'invoice', date: iso(x.date), amount: n(x.amount), text: String(x.text || '').slice(0, 80) }; }) } };
}

/**
 * Newest daily backup of Finance (Drive "Ledger backups", ledger-*.json.gz) and Vault (vault-backup-*.json).
 * findFiles(query) returns [{ name, created (ms) }]; read-only Drive search by file name.
 */
function backups_(sources, ctx, findFiles) {
  findFiles = findFiles || function (q) {
    var it = DriveApp.searchFiles(q), out = [], n = 0;
    while (it.hasNext() && n++ < 200) { var f = it.next(); out.push({ name: f.getName(), created: f.getDateCreated().getTime() }); }
    return out;
  };
  return [
    { key: 'finance', name: 'Finance', look: 'files named ledger-….json.gz', q: "title contains 'ledger-' and trashed = false", re: /^ledger-\d{4}-\d{2}-\d{2}_\d{4}-.*\.json\.gz$/ },
    { key: 'vault', name: 'Vault', look: 'files named vault-backup-….json', q: "title contains 'vault-backup-' and trashed = false", re: /^vault-backup-.*\.json$/ }
  ].filter(function (b) { return sources[b.key] && sources[b.key].ok; }).map(function (b) {
    var last = null;
    try { findFiles(b.q).forEach(function (f) { if (b.re.test(f.name) && (last === null || f.created > last)) last = f.created; }); } catch (e) { last = null; }
    return { key: b.key, name: b.name, look: b.look, last: last, days: last === null ? null : Math.floor((ctx.now - last) / 864e5) };
  });
}

/** Checks that need two apps at once. */
function crossChecks_(sources, ctx) {
  var issues = makeIssues_('cross');
  var g = sources.garage, f = sources.finance;
  if (g && g.ok && f && f.ok && g.summary.cars.length) {
    var garageFuel = sum_(g.summary.cars, function (c) { return c.fuel.monthCost; });
    var fin = f.summary.topCategories || [];
    var fuelCat = fin.filter(function (c) { return /fuel|petrol|minyak/i.test(c.category); });
    var financeFuel = sum_(fuelCat, function (c) { return c.spent; });
    if (garageFuel > 0 && fuelCat.length && Math.abs(garageFuel - financeFuel) > 5) {
      issues.add('info', 'fuel', 'Fuel this month: RM ' + garageFuel.toFixed(2) + ' in Garage vs RM ' + financeFuel.toFixed(2) + ' in Finance',
        'One of the apps is missing a fill-up.');
    }
  }
  return issues.list;
}

/** Run once from the editor to check access and see the output in the log. */
function testDashboard() {
  editorOnly_();
  var d = buildDashboard_(new Date());
  Object.keys(d.sources).forEach(function (k) {
    var s = d.sources[k];
    Logger.log(s.name + ': ' + (s.ok ? 'OK' : 'FAILED') + ' (' + s.ms + 'ms) ' + (s.error || ''));
  });
  Logger.log('Issues: ' + d.counts.error + ' errors, ' + d.counts.warn + ' warnings, ' + d.counts.info + ' info');
  d.issues.forEach(function (i) {
    Logger.log('[' + i.level + '] ' + i.source + '/' + i.area + ': ' + i.message + (i.detail ? ' — ' + i.detail : ''));
  });
}
