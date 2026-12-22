/**
 * Bluesky Archiving Google Sheet — recurring Bluesky collection in Google Sheets
 * =========================================================
 * A Google Apps Script port of mstanfill/BskyScraper (bluesky_scraper.py),
 * packaged the way TAGS (Martin Hawksey's Twitter Archiving Google Sheet) works:
 *
 *   Readme/Settings  – enter a query, pick a mode, see archive stats
 *   Archive          – one row per post, newest at the top, de-duplicated on URI
 *   Summary          – top authors, top posts, top hashtags (live formulas)
 *   Dashboard        – posts per day chart, languages
 *   Log              – one row per collection run (useful for documenting gaps)
 *
 * Menu: Bluesky Archiving Google Sheet > Setup Bluesky access / Run now! / Update archive every hour …
 *
 * Collection modes (same as the Python scraper):
 *   search  – app.bsky.feed.searchPosts   (requires a Bluesky login / app password)
 *   replies – app.bsky.feed.getPostThread (no login needed)
 *   quotes  – app.bsky.feed.getQuotes     (no login needed)
 *
 * On each run only posts not already in the Archive are added, so the sheet
 * grows into a continuous archive when run on a timer.
 *
 * License: MIT (as the original scraper).
 */

const APP_NAME = 'Bluesky Archiving Google Sheet';
const APP_VERSION = '1.0.1';

// ── base URLs (as in bluesky_scraper.py) ─────────────────────────────────────
const PUBLIC_API = 'https://public.api.bsky.app';
const AUTH_HOST  = 'https://bsky.social';

// ── sheet names ──────────────────────────────────────────────────────────────
const SHEET = {
  SETTINGS:  'Readme/Settings',
  ARCHIVE:   'Archive',
  SUMMARY:   'Summary',
  DASHBOARD: 'Dashboard',
  LOG:       'Log',
};

// ── archive columns: the scraper's 14 columns first, then extras ─────────────
const HEADERS = [
  'uri', 'cid', 'web_url', 'author_did', 'author_handle', 'author_display_name',
  'text', 'created_at', 'indexed_at', 'like_count', 'repost_count', 'reply_count',
  'quote_count', 'langs',
  // extras (not in the original scraper)
  'reply_parent_uri', 'reply_root_uri', 'quoted_uri', 'hashtags', 'mentions',
  'links', 'has_media', 'author_followers', 'collected_at', 'collection_mode',
];
// Column letters used by the Summary/Dashboard formulas (keep in sync with HEADERS)
// A uri | C web_url | E author_handle | G text | H created_at | J like_count
// K repost_count | M quote_count | N langs | R hashtags

// ── settings labels (column A of Readme/Settings; values live in column B) ───
const LABEL = {
  MODE:      'Collection mode',
  QUERY:     'Search query or post URL',
  SORT:      'Sort (search only)',
  LANG:      'Language filter (search only)',
  AUTHOR:    'Author filter (search only)',
  SINCE:     'Since (ISO-8601, optional)',
  UNTIL:     'Until (ISO-8601, optional)',
  DEPTH:     'Reply depth (replies only)',
  MAX:       'Max new posts per run',
  FOLLOWERS: 'Minimum follower count',
  LAST_RUN:  'Last run',
  LAST_RES:  'Last run result',
  SCHEDULE:  'Schedule',
};

const HEADER_BG = '#e8eef7';
const DATE_FORMAT = 'yyyy-mm-dd hh:mm:ss';
const CHART_TITLE = 'Posts per day';

const MAX_RUNTIME_MS = 4.5 * 60 * 1000; // stay well under Apps Script's 6-minute limit


// ═════════════════════════════════════════════════════════════════════════════
// Menu
// ═════════════════════════════════════════════════════════════════════════════

function onOpen() {
  const ui = SpreadsheetApp.getUi();
  ui.createMenu(APP_NAME)
    .addItem('Setup Bluesky access', 'setupAccess')
    .addItem('Run now!', 'runNow')
    .addSubMenu(ui.createMenu('Update archive automatically')
      .addItem('Every 15 minutes', 'scheduleEvery15Minutes')
      .addItem('Every hour', 'scheduleHourly')
      .addItem('Every 6 hours', 'scheduleEvery6Hours')
      .addItem('Every day', 'scheduleDaily'))
    .addItem('Stop updating archive', 'stopSchedule')
    .addSeparator()
    .addItem('Build / repair sheets', 'setupSheets')
    .addItem('Remove my Bluesky credentials', 'clearAccess')
    .addToUi();
  try {
    if (!SpreadsheetApp.getActive().getSheetByName(SHEET.SETTINGS)) setupSheets();
  } catch (e) { /* first open: user can run Build / repair sheets manually */ }
}


// ═════════════════════════════════════════════════════════════════════════════
// Credentials (stored per-user; other editors of the sheet cannot read them)
// ═════════════════════════════════════════════════════════════════════════════

function setupAccess() {
  const ui = SpreadsheetApp.getUi();
  const h = ui.prompt('Setup Bluesky access (1/2)',
    'Your Bluesky handle, e.g. yourname.bsky.social\n\n' +
    'Only needed for "search" mode. Replies and quotes work without logging in.',
    ui.ButtonSet.OK_CANCEL);
  if (h.getSelectedButton() !== ui.Button.OK) return;
  const p = ui.prompt('Setup Bluesky access (2/2)',
    'An APP PASSWORD (create one at bsky.app/settings/app-passwords).\n' +
    'Do NOT use your main password.',
    ui.ButtonSet.OK_CANCEL);
  if (p.getSelectedButton() !== ui.Button.OK) return;

  const handle = h.getResponseText().trim().replace(/^@/, '');
  const pw = p.getResponseText().trim();
  const props = PropertiesService.getUserProperties();
  props.setProperties({ BSKY_HANDLE: handle, BSKY_APP_PASSWORD: pw });
  props.deleteProperty('BSKY_REFRESH_JWT');
  CacheService.getUserCache().remove('bsky_session');

  try {
    const s = getSession_(true);
    ui.alert('✓ Authenticated as ' + handle + '\nRequests will be routed via ' + s.pds);
  } catch (e) {
    ui.alert('Login failed: ' + e.message);
  }
}

function clearAccess() {
  const props = PropertiesService.getUserProperties();
  ['BSKY_HANDLE', 'BSKY_APP_PASSWORD', 'BSKY_REFRESH_JWT', 'BSKY_PDS']
    .forEach(k => props.deleteProperty(k));
  CacheService.getUserCache().remove('bsky_session');
  SpreadsheetApp.getUi().alert('Stored Bluesky credentials removed.');
}

/**
 * Port of authenticate(): returns {accessJwt, pds} or null if no credentials.
 * Reuses a cached access token, then tries refreshSession, and only falls back
 * to createSession (which has tight rate limits) when needed.
 */
function getSession_(forceNew) {
  const props = PropertiesService.getUserProperties();
  const handle = props.getProperty('BSKY_HANDLE');
  const pw = props.getProperty('BSKY_APP_PASSWORD');
  if (!handle || !pw) return null;

  const cache = CacheService.getUserCache();
  if (!forceNew) {
    const cached = cache.get('bsky_session');
    if (cached) return JSON.parse(cached);
  }

  let data = null;
  const refresh = props.getProperty('BSKY_REFRESH_JWT');
  if (refresh) {
    const base = props.getProperty('BSKY_PDS') || AUTH_HOST;
    const r = UrlFetchApp.fetch(base + '/xrpc/com.atproto.server.refreshSession', {
      method: 'post', headers: { Authorization: 'Bearer ' + refresh }, muteHttpExceptions: true,
    });
    if (r.getResponseCode() === 200) data = JSON.parse(r.getContentText());
  }
  if (!data) {
    const r = UrlFetchApp.fetch(AUTH_HOST + '/xrpc/com.atproto.server.createSession', {
      method: 'post', contentType: 'application/json',
      payload: JSON.stringify({ identifier: handle, password: pw }),
      muteHttpExceptions: true,
    });
    if (r.getResponseCode() !== 200) {
      throw new Error('Bluesky login failed (' + r.getResponseCode() + '): ' +
        r.getContentText().slice(0, 200));
    }
    data = JSON.parse(r.getContentText());
  }
  if (!data.accessJwt) throw new Error('Login succeeded but no token returned. Check credentials.');

  const pds = (pdsFromDidDoc_(data.didDoc) || AUTH_HOST).replace(/\/$/, '');
  const session = { accessJwt: data.accessJwt, pds: pds };
  props.setProperties({ BSKY_REFRESH_JWT: data.refreshJwt || '', BSKY_PDS: pds });
  cache.put('bsky_session', JSON.stringify(session), 50 * 60); // access tokens last ~2h
  return session;
}

function pdsFromDidDoc_(didDoc) {
  const services = (didDoc && didDoc.service) || [];
  const pds = services.find(s => s.id === '#atproto_pds') || services[0];
  return pds ? pds.serviceEndpoint : null;
}


// ═════════════════════════════════════════════════════════════════════════════
// HTTP helper (port of _get)
// ═════════════════════════════════════════════════════════════════════════════

/**
 * GET an XRPC endpoint.
 * - Authenticated app.bsky.* calls go through the user's PDS (which proxies to the AppView).
 * - Everything else goes to the public AppView.
 * - Honors Retry-After on 429, refreshes expired tokens, backs off on 5xx.
 */
function xrpcGet_(endpoint, params, forcePublic) {
  let session = (!forcePublic && endpoint.indexOf('app.bsky.') === 0) ? getSession_(false) : null;
  const retries = 4;
  for (let attempt = 0; attempt < retries; attempt++) {
    const base = session ? session.pds : PUBLIC_API;
    const url = base + '/xrpc/' + endpoint + toQuery_(params);
    const headers = { Accept: 'application/json' };
    if (session) headers.Authorization = 'Bearer ' + session.accessJwt;

    let r;
    try {
      r = UrlFetchApp.fetch(url, { headers: headers, muteHttpExceptions: true });
    } catch (e) {
      if (attempt === retries - 1) throw e;
      Utilities.sleep(1000 * Math.pow(2, attempt));
      continue;
    }
    const code = r.getResponseCode();
    const body = r.getContentText();

    if (code === 200) return JSON.parse(body);
    if (code === 429) {
      const h = r.getHeaders();
      const wait = Number(h['Retry-After'] || h['retry-after'] || 5);
      Utilities.sleep(Math.min(isNaN(wait) ? 5 : wait, 60) * 1000);
      continue;
    }
    if (session && (code === 400 || code === 401) && /ExpiredToken|InvalidToken/.test(body)) {
      session = getSession_(true);
      continue;
    }
    if (code === 401 || code === 403) {
      throw new Error(code + ' on ' + endpoint + '. ' +
        (endpoint === 'app.bsky.feed.searchPosts'
          ? 'Search requires a login: run Bluesky Archiving Google Sheet > Setup Bluesky access.'
          : body.slice(0, 200)));
    }
    if (code >= 500 && attempt < retries - 1) {
      Utilities.sleep(1000 * Math.pow(2, attempt));
      continue;
    }
    throw new Error(endpoint + ' failed (' + code + '): ' + body.slice(0, 300));
  }
  throw new Error(endpoint + ' failed after ' + retries + ' attempts.');
}

function toQuery_(params) {
  const parts = [];
  Object.keys(params || {}).forEach(k => {
    const v = params[k];
    if (v === null || v === undefined || v === '') return;
    (Array.isArray(v) ? v : [v]).forEach(x =>
      parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(x)));
  });
  return parts.length ? '?' + parts.join('&') : '';
}

/** Port of resolve_handle(). */
function resolveHandle_(handle) {
  return xrpcGet_('com.atproto.identity.resolveHandle', { handle: handle }, true).did;
}

/** Port of url_to_at_uri(). */
function urlToAtUri_(input) {
  input = String(input || '').trim();
  if (input.indexOf('at://') === 0) return input;
  const m = input.match(/bsky\.app\/profile\/([^/]+)\/post\/([A-Za-z0-9]+)/);
  if (!m) throw new Error('Provide a bsky.app post URL or an at:// URI.');
  const actor = m[1], rkey = m[2];
  const did = actor.indexOf('did:') === 0 ? actor : resolveHandle_(actor);
  return 'at://' + did + '/app.bsky.feed.post/' + rkey;
}


// ═════════════════════════════════════════════════════════════════════════════
// Normalising posts (port of _normalise_post, plus extra fields)
// ═════════════════════════════════════════════════════════════════════════════

function normalisePost_(post, mode, collectedAt, followers) {
  const author = post.author || {};
  const record = post.record || post.value || {};
  const uri = post.uri || '';
  let webUrl = '';
  if (uri.indexOf('at://') === 0) {
    const parts = uri.slice(5).split('/');
    if (parts.length === 3) webUrl = 'https://bsky.app/profile/' + parts[0] + '/post/' + parts[2];
  }

  // facets → hashtags / mentions / links
  const text = record.text || '';
  const tags = [], mentions = [], links = [];
  (record.facets || []).forEach(f => {
    (f.features || []).forEach(feat => {
      const t = feat.$type || '';
      if (t.endsWith('#tag') && feat.tag) tags.push(String(feat.tag).toLowerCase());
      else if (t.endsWith('#mention')) {
        const idx = f.index || {};
        const shown = sliceUtf8_(text, idx.byteStart, idx.byteEnd).trim().replace(/^@/, '');
        mentions.push(shown || feat.did);
      } else if (t.endsWith('#link') && feat.uri) links.push(feat.uri);
    });
  });

  // embeds → quoted post / media / link cards
  let quoted = '', hasMedia = false;
  const embed = record.embed || {};
  const et = embed.$type || '';
  if (et === 'app.bsky.embed.record') {
    quoted = (embed.record && embed.record.uri) || '';
  } else if (et === 'app.bsky.embed.recordWithMedia') {
    quoted = (embed.record && embed.record.record && embed.record.record.uri) || '';
    hasMedia = true;
  } else if (et === 'app.bsky.embed.images' || et === 'app.bsky.embed.video') {
    hasMedia = true;
  } else if (et === 'app.bsky.embed.external' && embed.external && embed.external.uri) {
    if (links.indexOf(embed.external.uri) === -1) links.push(embed.external.uri);
  }

  const reply = record.reply || {};
  const row = {
    uri: uri,
    cid: post.cid || '',
    web_url: webUrl,
    author_did: author.did || '',
    author_handle: author.handle || '',
    author_display_name: author.displayName || '',
    text: text,
    created_at: toDate_(record.createdAt),
    indexed_at: toDate_(post.indexedAt),
    like_count: post.likeCount || 0,
    repost_count: post.repostCount || 0,
    reply_count: post.replyCount || 0,
    quote_count: post.quoteCount || 0,
    langs: (record.langs || []).join(','),
    reply_parent_uri: (reply.parent && reply.parent.uri) || '',
    reply_root_uri: (reply.root && reply.root.uri) || '',
    quoted_uri: quoted,
    hashtags: unique_(tags).join(','),
    mentions: unique_(mentions).join(','),
    links: unique_(links).join(' '),
    has_media: hasMedia,
    author_followers: followers && author.did in followers ? followers[author.did] : '',
    collected_at: collectedAt,
    collection_mode: mode,
  };
  return HEADERS.map(h => asCell_(row[h]));
}

/** Facet indices are UTF-8 byte offsets; JS strings are UTF-16. */
function sliceUtf8_(str, start, end) {
  if (start === undefined || end === undefined) return '';
  let pos = 0, out = '';
  for (const ch of str) {
    const cp = ch.codePointAt(0);
    const len = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    if (pos >= start && pos + len <= end) out += ch;
    pos += len;
    if (pos >= end) break;
  }
  return out;
}

function toDate_(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return isNaN(d.getTime()) ? String(iso) : d;
}

function unique_(arr) { return arr.filter((x, i) => arr.indexOf(x) === i); }

/** Force strings to stay text (stops "=..." becoming a formula or "2024" a number). */
function asCell_(v) {
  if (typeof v === 'string' && v !== '') return "'" + v;
  return v;
}


// ═════════════════════════════════════════════════════════════════════════════
// Collection modes (ports of search_posts / get_replies / get_quotes)
// Each returns raw post objects. `seen` lets recurring runs stop paging early.
// ═════════════════════════════════════════════════════════════════════════════

function searchPosts_(cfg, seen, startedAt) {
  if (!getSession_(false)) {
    throw new Error('Search mode needs a login: run Bluesky Archiving Google Sheet > Setup Bluesky access.');
  }
  const collected = [];
  let cursor = null, newCount = 0;
  // Stopping at already-archived posts only makes sense for chronological results
  const stopAtSeen = cfg.sort === 'latest';
  while (newCount < cfg.max) {
    const data = xrpcGet_('app.bsky.feed.searchPosts', {
      q: cfg.query, sort: cfg.sort, limit: Math.min(100, cfg.max - newCount),
      cursor: cursor, since: cfg.since, until: cfg.until, lang: cfg.lang, author: cfg.author,
    });
    const batch = data.posts || [];
    let hitSeen = false;
    batch.forEach(p => {
      if (seen.has(p.uri)) hitSeen = true; else newCount++;
      collected.push(p);
    });
    cursor = data.cursor;
    if (!cursor || !batch.length) break;
    if (stopAtSeen && hitSeen) break;
    if (Date.now() - startedAt > MAX_RUNTIME_MS) break;
  }
  return collected;
}

function getReplies_(cfg) {
  const uri = urlToAtUri_(cfg.query);
  const data = xrpcGet_('app.bsky.feed.getPostThread',
    { uri: uri, depth: cfg.depth, parentHeight: 0 });
  const out = [];
  (function flatten(node, d) {
    if (!node) return;
    if (d > 0 && node.post) out.push(node.post);
    (node.replies || []).forEach(r => flatten(r, d + 1));
  })(data.thread, 0);
  return out;
}

function getQuotes_(cfg, seen, startedAt) {
  const uri = urlToAtUri_(cfg.query);
  const collected = [];
  let cursor = null, newCount = 0;
  while (newCount < cfg.max) {
    const data = xrpcGet_('app.bsky.feed.getQuotes',
      { uri: uri, limit: Math.min(100, cfg.max - newCount), cursor: cursor });
    const batch = data.posts || [];
    let hitSeen = false;
    batch.forEach(p => {
      if (seen.has(p.uri)) hitSeen = true; else newCount++;
      collected.push(p);
    });
    cursor = data.cursor;
    if (!cursor || !batch.length || hitSeen) break;
    if (Date.now() - startedAt > MAX_RUNTIME_MS) break;
  }
  return collected;
}

/** Follower counts via app.bsky.actor.getProfiles (25 actors per call). */
function getFollowerCounts_(dids) {
  const out = {};
  for (let i = 0; i < dids.length; i += 25) {
    const data = xrpcGet_('app.bsky.actor.getProfiles', { actors: dids.slice(i, i + 25) });
    (data.profiles || []).forEach(p => { out[p.did] = p.followersCount || 0; });
  }
  return out;
}


// ═════════════════════════════════════════════════════════════════════════════
// Running a collection
// ═════════════════════════════════════════════════════════════════════════════

/** Menu: one-off collection. */
function runNow() {
  const ss = SpreadsheetApp.getActive();
  ss.toast('Collecting from Bluesky…', APP_NAME, 30);
  const res = collect_();
  ss.toast(res.message, APP_NAME, 10);
  if (res.error) SpreadsheetApp.getUi().alert(APP_NAME + ': ' + res.message);
}

/** Called by the time-driven trigger. */
function scheduledRun() {
  collect_();
}

function collect_() {
  const lock = LockService.getDocumentLock();
  if (!lock.tryLock(10 * 1000)) {
    return { error: true, message: 'Another collection is still running; skipped.' };
  }
  const startedAt = Date.now();
  const now = new Date();
  let cfg = {}, fetched = 0, added = 0, filtered = 0, message, error = false;
  try {
    setupSheets(true);
    cfg = readSettings_();
    const archive = SpreadsheetApp.getActive().getSheetByName(SHEET.ARCHIVE);
    const seen = readSeenUris_(archive);

    let raw;
    if (cfg.mode === 'search') raw = searchPosts_(cfg, seen, startedAt);
    else if (cfg.mode === 'replies') raw = getReplies_(cfg);
    else if (cfg.mode === 'quotes') raw = getQuotes_(cfg, seen, startedAt);
    else throw new Error('Unknown collection mode "' + cfg.mode + '".');
    fetched = raw.length;

    // keep only posts not yet archived (and de-dupe within this batch)
    const fresh = [], batchSeen = new Set();
    raw.forEach(p => {
      if (!p || !p.uri || seen.has(p.uri) || batchSeen.has(p.uri)) return;
      batchSeen.add(p.uri);
      fresh.push(p);
    });
    let posts = fresh.slice(0, cfg.max);

    // optional follower filter (like TAGS' "Follower count filter")
    let followers = null;
    if (cfg.minFollowers > 0 && posts.length) {
      followers = getFollowerCounts_(unique_(posts.map(p => p.author && p.author.did).filter(Boolean)));
      const before = posts.length;
      posts = posts.filter(p => (followers[p.author.did] || 0) >= cfg.minFollowers);
      filtered = before - posts.length;
    }

    // newest first, inserted at the top of the Archive (as TAGS does)
    const rows = posts.map(p => normalisePost_(p, cfg.mode, now, followers));
    const created = HEADERS.indexOf('created_at');
    rows.sort((a, b) => dateVal_(b[created]) - dateVal_(a[created]));
    if (rows.length) {
      archive.insertRowsAfter(1, rows.length);
      // inserted rows inherit the header's bold/background, so reset them
      archive.getRange(2, 1, rows.length, HEADERS.length)
        .setFontWeight('normal').setBackground(null).setValues(rows);
      formatArchiveDates_(archive, rows.length);
    }
    added = rows.length;
    message = 'Added ' + added + ' new post' + (added === 1 ? '' : 's') +
      ' (' + fetched + ' fetched' + (filtered ? ', ' + filtered + ' below follower minimum' : '') + ').';
  } catch (e) {
    error = true;
    message = 'Error: ' + e.message;
  } finally {
    try {
      writeSetting_(LABEL.LAST_RUN, now);
      writeSetting_(LABEL.LAST_RES, message);
      logRun_(now, cfg, fetched, added, message, Date.now() - startedAt);
    } catch (e) { /* never let logging hide the real result */ }
    lock.releaseLock();
  }
  return { error: error, message: message };
}

function dateVal_(v) { return v instanceof Date ? v.getTime() : 0; }

function readSeenUris_(archive) {
  const seen = new Set();
  const n = archive.getLastRow() - 1;
  if (n < 1) return seen;
  archive.getRange(2, 1, n, 1).getValues().forEach(r => {
    const u = String(r[0] || '').replace(/^'/, '');
    if (u) seen.add(u);
  });
  return seen;
}

function readSettings_() {
  const s = settingsMap_();
  const num = (v, d) => (v === '' || v === null || isNaN(Number(v))) ? d : Number(v);
  const iso = v => (v instanceof Date) ? v.toISOString() : String(v || '').trim();
  const cfg = {
    mode: String(s[LABEL.MODE] || 'search').trim().toLowerCase(),
    query: String(s[LABEL.QUERY] || '').trim(),
    sort: String(s[LABEL.SORT] || 'latest').trim().toLowerCase(),
    lang: String(s[LABEL.LANG] || '').trim(),
    author: String(s[LABEL.AUTHOR] || '').trim().replace(/^@/, ''),
    since: iso(s[LABEL.SINCE]),
    until: iso(s[LABEL.UNTIL]),
    depth: Math.max(1, Math.min(1000, num(s[LABEL.DEPTH], 3))),
    max: Math.max(1, Math.min(10000, num(s[LABEL.MAX], 1000))),
    minFollowers: Math.max(0, num(s[LABEL.FOLLOWERS], 0)),
  };
  if (!cfg.query) throw new Error('Enter a search query or post URL on the Readme/Settings sheet.');
  return cfg;
}

function settingsMap_() {
  const sh = SpreadsheetApp.getActive().getSheetByName(SHEET.SETTINGS);
  const vals = sh.getRange(1, 1, sh.getLastRow(), 2).getValues();
  const map = {};
  vals.forEach(r => { if (r[0]) map[String(r[0]).trim()] = r[1]; });
  return map;
}

function writeSetting_(label, value) {
  const sh = SpreadsheetApp.getActive().getSheetByName(SHEET.SETTINGS);
  const labels = sh.getRange(1, 1, sh.getLastRow(), 1).getValues();
  for (let i = 0; i < labels.length; i++) {
    if (String(labels[i][0]).trim() === label) {
      sh.getRange(i + 1, 2).setValue(value);
      return;
    }
  }
}

function logRun_(when, cfg, fetched, added, message, ms) {
  const sh = SpreadsheetApp.getActive().getSheetByName(SHEET.LOG);
  sh.insertRowsAfter(1, 1);
  // the inserted row inherits the header's bold/background, so reset it
  sh.getRange(2, 1, 1, 7).setFontWeight('normal').setBackground(null).setValues([[
    when, cfg.mode || '', asCell_(cfg.query || ''), fetched, added, Math.round(ms / 1000), asCell_(message),
  ]]);
  sh.getRange(2, 1).setNumberFormat(DATE_FORMAT);
}


// ═════════════════════════════════════════════════════════════════════════════
// Scheduling (TAGS > Update archive every hour)
// ═════════════════════════════════════════════════════════════════════════════

function scheduleEvery15Minutes() { schedule_(b => b.everyMinutes(15), 'Every 15 minutes'); }
function scheduleHourly()         { schedule_(b => b.everyHours(1), 'Every hour'); }
function scheduleEvery6Hours()    { schedule_(b => b.everyHours(6), 'Every 6 hours'); }
function scheduleDaily()          { schedule_(b => b.everyDays(1), 'Every day'); }

function schedule_(configure, label) {
  deleteTriggers_();
  configure(ScriptApp.newTrigger('scheduledRun').timeBased()).create();
  writeSetting_(LABEL.SCHEDULE, label);
  SpreadsheetApp.getUi().alert('Archive will update: ' + label.toLowerCase() + '.\n\n' +
    'Runs use your stored Bluesky credentials. Use Bluesky Archiving Google Sheet > Stop updating archive to stop.');
}

function stopSchedule() {
  const n = deleteTriggers_();
  writeSetting_(LABEL.SCHEDULE, 'Off');
  SpreadsheetApp.getUi().alert(n ? 'Automatic updates stopped.' : 'No automatic updates were set.');
}

function deleteTriggers_() {
  let n = 0;
  ScriptApp.getProjectTriggers().forEach(t => {
    if (t.getHandlerFunction() === 'scheduledRun') { ScriptApp.deleteTrigger(t); n++; }
  });
  return n;
}


// ═════════════════════════════════════════════════════════════════════════════
// Building the sheets
// ═════════════════════════════════════════════════════════════════════════════

/**
 * Creates any missing sheets, then refreshes the formulas, chart and row formatting
 * if anything was created, the script was updated, or the user asked for a repair.
 * Never overwrites existing settings or data.
 */
function setupSheets(silent) {
  const ss = SpreadsheetApp.getActive();
  let created = false;
  [
    [SHEET.SETTINGS, buildSettings_], [SHEET.ARCHIVE, buildArchive_], [SHEET.SUMMARY, buildSummary_],
    [SHEET.DASHBOARD, buildDashboard_], [SHEET.LOG, buildLog_],
  ].forEach(([name, build]) => {
    if (!ss.getSheetByName(name)) { build(ss); created = true; }
  });
  // remove the default empty "Sheet1" if it is still there and blank
  const blank = ss.getSheetByName('Sheet1');
  if (blank && blank.getLastRow() === 0 && ss.getSheets().length > 1) ss.deleteSheet(blank);
  if (silent !== true) ss.setActiveSheet(ss.getSheetByName(SHEET.SETTINGS));

  const props = PropertiesService.getDocumentProperties();
  if (created || silent !== true || props.getProperty('SHEETS_VERSION') !== APP_VERSION) {
    refreshSheets_(ss);
    props.setProperty('SHEETS_VERSION', APP_VERSION);
  }
}

/** (Re)writes everything derived from the Archive. Run only once all sheets exist. */
function refreshSheets_(ss) {
  const settings = ss.getSheetByName(SHEET.SETTINGS);
  const title = settings.getRange('A1');
  if (String(title.getValue()).indexOf(APP_NAME + ' v') === 0) title.setValue(APP_NAME + ' v' + APP_VERSION);
  writeStatsFormulas_();
  writeSummaryFormulas_(ss.getSheetByName(SHEET.SUMMARY));
  writeDashboard_(ss.getSheetByName(SHEET.DASHBOARD));

  const archive = ss.getSheetByName(SHEET.ARCHIVE);
  clearHeaderFormatting_(archive, HEADERS.length);
  formatArchiveDates_(archive, archive.getMaxRows() - 1);
  const log = ss.getSheetByName(SHEET.LOG);
  clearHeaderFormatting_(log, 7);
  log.getRange('A2:A').setNumberFormat(DATE_FORMAT);
}

/** Undo header bold/background on data rows, leaving any other highlight colours alone. */
function clearHeaderFormatting_(sh, numCols) {
  const last = sh.getLastRow();
  if (last < 2) return;
  sh.getRange(2, 1, last - 1, numCols).setFontWeight('normal');
  const chunk = 5000;
  for (let row = 2; row <= last; row += chunk) {
    const range = sh.getRange(row, 1, Math.min(chunk, last - row + 1), numCols);
    const bgs = range.getBackgrounds();
    if (bgs.some(r => r.indexOf(HEADER_BG) !== -1)) {
      range.setBackgrounds(bgs.map(r => r.map(c => c === HEADER_BG ? null : c)));
    }
  }
}

function formatArchiveDates_(archive, numRows) {
  ['created_at', 'indexed_at', 'collected_at'].forEach(h =>
    archive.getRange(2, HEADERS.indexOf(h) + 1, numRows, 1).setNumberFormat(DATE_FORMAT));
}

function buildSettings_(ss) {
  const sh = ss.insertSheet(SHEET.SETTINGS, 0);
  const rows = [
    [APP_NAME + ' v' + APP_VERSION, '', ''],
    ['Bluesky archiving in Google Sheets. Based on mstanfill/BskyScraper, modelled on TAGS by Martin Hawksey.', '', ''],
    ['', '', ''],
    ['With this spreadsheet you can automatically pull Bluesky posts (search results, replies to a post, or quote posts) into this sheet, adding only new posts each run.', '', ''],
    ['Instructions:', '', ''],
    ['1. Run Bluesky Archiving Google Sheet > Setup Bluesky access (needed for search mode; use an app password). This is stored privately for your Google account.', '', ''],
    ['2. Choose a mode and enter a query or post URL below.', '', ''],
    ['3. Bluesky Archiving Google Sheet > Run now! for a one-off collection, or Bluesky Archiving Google Sheet > Update archive automatically to keep collecting.', '', ''],
    ['', '', ''],
    ['Settings:', '', ''],
    [LABEL.MODE, 'search', '<- search | replies | quotes'],
    [LABEL.QUERY, '"fan studies"', '<- search: quoted phrases, AND / OR / NOT, #hashtag, from:handle. replies/quotes: a bsky.app post URL or at:// URI'],
    [LABEL.SORT, 'latest', '<- keep "latest" for recurring collection (lets each run stop at posts already archived)'],
    [LABEL.LANG, '', '<- e.g. en'],
    [LABEL.AUTHOR, '', '<- handle or DID'],
    [LABEL.SINCE, '', '<- e.g. 2026-01-01T00:00:00Z'],
    [LABEL.UNTIL, '', '<- leave empty for ongoing collection'],
    [LABEL.DEPTH, 3, '<- 1 = direct replies only'],
    [LABEL.MAX, 1000, '<- per run; the Archive keeps growing across runs'],
    [LABEL.FOLLOWERS, 0, '<- if the query is being spammed, exclude authors with fewer followers than this (adds profile lookups; fills author_followers)'],
    ['', '', ''],
    ['Stats:', '', ''],
    ['Posts in archive', '', ''],
    ['Unique authors', '', ''],
    ['First post', '', ''],
    ['Last post', '', ''],
    [LABEL.LAST_RUN, '', ''],
    [LABEL.LAST_RES, '', ''],
    [LABEL.SCHEDULE, 'Off', ''],
    ['', '', ''],
    ['Notes:', '', ''],
    ['Engagement counts (likes, reposts, replies, quotes) are captured when a post is first archived and are not updated later.', '', ''],
    ['Collected data is public, but consider your IRB/ethics requirements before publishing datasets containing handles or post text.', '', ''],
  ];
  sh.getRange(1, 1, rows.length, 3).setValues(rows);

  sh.setColumnWidth(1, 260).setColumnWidth(2, 260).setColumnWidth(3, 560);
  sh.getRange('A1').setFontSize(16).setFontWeight('bold');
  sh.getRange('A:A').setWrap(false);
  sh.getRange('C:C').setFontColor('#666666').setWrap(true);
  ['Instructions:', 'Settings:', 'Stats:', 'Notes:'].forEach(h => {
    const r = rows.findIndex(x => x[0] === h) + 1;
    sh.getRange(r, 1).setFontWeight('bold').setFontSize(12);
  });
  const settingsStart = rows.findIndex(x => x[0] === LABEL.MODE) + 1;
  sh.getRange(settingsStart, 2, 10, 1).setBackground('#fff8dc');

  const rowOf = label => rows.findIndex(x => x[0] === label) + 1;
  sh.getRange(rowOf(LABEL.MODE), 2).setDataValidation(SpreadsheetApp.newDataValidation()
    .requireValueInList(['search', 'replies', 'quotes'], true).build());
  sh.getRange(rowOf(LABEL.SORT), 2).setDataValidation(SpreadsheetApp.newDataValidation()
    .requireValueInList(['latest', 'top'], true).build());
  [LABEL.QUERY, LABEL.SINCE, LABEL.UNTIL, LABEL.LANG, LABEL.AUTHOR].forEach(l =>
    sh.getRange(rowOf(l), 2).setNumberFormat('@'));
  ['First post', 'Last post', LABEL.LAST_RUN].forEach(l =>
    sh.getRange(rowOf(l), 2).setNumberFormat(DATE_FORMAT).setHorizontalAlignment('left'));
  sh.getRange(rowOf(LABEL.LAST_RES), 2, 1, 2).merge().setWrap(true);
  sh.setFrozenRows(1);
}

// Formulas that read the Archive must start at row 1 (the header), not row 2. New posts
// are inserted just above row 2, and Sheets would shift a reference like Archive!A2:X
// down past them, leaving the formula looking at empty rows.
function writeStatsFormulas_() {
  writeSetting_('Posts in archive', '=COUNTA(Archive!A1:A)-1');
  writeSetting_('Unique authors', '=COUNTUNIQUE(Archive!D1:D)-1');
  writeSetting_('First post', '=IF(COUNT(Archive!H1:H),MIN(Archive!H1:H),"")');
  writeSetting_('Last post', '=IF(COUNT(Archive!H1:H),MAX(Archive!H1:H),"")');
}

function buildArchive_(ss) {
  const sh = ss.insertSheet(SHEET.ARCHIVE);
  sh.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS])
    .setFontWeight('bold').setBackground(HEADER_BG);
  sh.setFrozenRows(1);
  const textCol = HEADERS.indexOf('text') + 1;
  sh.setColumnWidth(textCol, 400);
  sh.getRange(1, textCol, sh.getMaxRows(), 1).setWrap(false);
}

function buildSummary_(ss) {
  const sh = ss.insertSheet(SHEET.SUMMARY);
  sh.setColumnWidth(7, 420);
  sh.setFrozenRows(2);
}

function writeSummaryFormulas_(sh) {
  sh.getRange('A1').setValue('Top authors').setFontWeight('bold').setFontSize(12);
  sh.getRange('A2').setFormula(
    '=IFERROR(QUERY(Archive!A1:X,"select E, count(A), sum(J), sum(K) where A is not null ' +
    'group by E order by count(A) desc limit 50 ' +
    'label E \'author\', count(A) \'posts\', sum(J) \'likes\', sum(K) \'reposts\'",1),"No data yet")');

  sh.getRange('F1').setValue('Top posts by likes').setFontWeight('bold').setFontSize(12);
  sh.getRange('F2').setFormula(
    '=IFERROR(QUERY(Archive!A1:X,"select E, G, J, K, M, C where A is not null ' +
    'order by J desc limit 25 ' +
    'label E \'author\', G \'text\', J \'likes\', K \'reposts\', M \'quotes\', C \'link\'",1),"No data yet")');

  sh.getRange('M1').setValue('Top hashtags').setFontWeight('bold').setFontSize(12);
  sh.getRange('M2').setFormula(
    '=IFERROR(QUERY(FLATTEN(ARRAYFORMULA(IFERROR(SPLIT(Archive!R1:R,",")))),' +
    '"select Col1, count(Col1) where Col1 is not null and Col1 <> \'\' ' +
    'group by Col1 order by count(Col1) desc limit 50 ' +
    'label Col1 \'hashtag\', count(Col1) \'posts\'",1),"No data yet")');
}

function buildDashboard_(ss) {
  ss.insertSheet(SHEET.DASHBOARD);
}

function writeDashboard_(sh) {
  sh.getRange('A1').setValue('Posts per day').setFontWeight('bold').setFontSize(12);
  sh.getRange('A2').setFormula(
    '=IFERROR(QUERY(Archive!A1:X,"select toDate(H), count(A) where A is not null and H is not null ' +
    'group by toDate(H) order by toDate(H) ' +
    'label toDate(H) \'date\', count(A) \'posts\'",1),"No data yet")');
  sh.getRange('A3:A').setNumberFormat('yyyy-mm-dd');

  sh.getRange('M1').setValue('Languages').setFontWeight('bold').setFontSize(12);
  sh.getRange('M2').setFormula(
    '=IFERROR(QUERY(FLATTEN(ARRAYFORMULA(IFERROR(SPLIT(Archive!N1:N,",")))),' +
    '"select Col1, count(Col1) where Col1 is not null and Col1 <> \'\' ' +
    'group by Col1 order by count(Col1) desc limit 20 ' +
    'label Col1 \'lang\', count(Col1) \'posts\'",1),"No data yet")');

  // replace only our own chart; leave any the user added
  sh.getCharts().forEach(c => {
    if (c.getOptions().get('title') === CHART_TITLE) sh.removeChart(c);
  });
  const chart = sh.newChart()
    .setChartType(Charts.ChartType.COLUMN)
    .addRange(sh.getRange('A2:B1000'))
    .setNumHeaders(1)
    .setPosition(2, 4, 0, 0)
    .setOption('title', CHART_TITLE)
    .setOption('useFirstColumnAsDomain', true)
    .setOption('legend', { position: 'none' })
    .setOption('width', 620)
    .setOption('height', 340)
    .build();
  sh.insertChart(chart);
}

function buildLog_(ss) {
  const sh = ss.insertSheet(SHEET.LOG);
  sh.getRange(1, 1, 1, 7).setValues([[
    'run_at', 'mode', 'query', 'fetched', 'added', 'seconds', 'result',
  ]]).setFontWeight('bold').setBackground(HEADER_BG);
  sh.setFrozenRows(1);
  sh.setColumnWidth(3, 260).setColumnWidth(7, 420);
}
