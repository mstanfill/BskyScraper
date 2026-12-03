// Bluesky collection logic, ported from bluesky_scraper.py.
// No DOM code here, so it runs in the browser and in Node (for tests).

import { dayRangeUtc, daysBetween, isoMs } from "./tz.js";

export const PUBLIC_API = "https://public.api.bsky.app";
export const ENTRYWAY = "https://bsky.social";

export const COLUMNS = [
  "uri", "cid", "web_url", "author_did", "author_handle", "author_display_name",
  "text", "created_at", "indexed_at", "like_count", "repost_count",
  "reply_count", "quote_count", "langs",
];
export const COUNT_COLUMNS = ["like_count", "repost_count", "reply_count", "quote_count"];

// ── errors and waiting ───────────────────────────────────────────────────────

export class HttpError extends Error {
  constructor(status, endpoint, body) {
    const detail = body && (body.message || body.error);
    super(`Bluesky answered ${status} on ${endpoint}${detail ? `: ${detail}` : ""}`);
    this.name = "HttpError";
    this.status = status;
    this.error = body && body.error;
  }
}

export class AuthError extends Error {
  constructor(message) {
    super(message);
    this.name = "AuthError";
  }
}

export const isAbort = (e) => e && e.name === "AbortError";

function abortError() {
  return new DOMException("Stopped", "AbortError");
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortError());
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function readJson(r) {
  try {
    return await r.json();
  } catch {
    return {};
  }
}

// ── client ───────────────────────────────────────────────────────────────────

export class BlueskyClient {
  constructor({ fetchFn, sleepFn, log } = {}) {
    this.fetch = fetchFn || ((...args) => fetch(...args));
    this.sleep = sleepFn || sleep;
    this.log = log || (() => {});
    this.session = null; // { handle, did, accessJwt, refreshJwt, pds }
    this.delay = 0; // seconds to wait before each request
  }

  get authed() {
    return !!this.session;
  }

  async login(identifier, password, signal) {
    identifier = identifier.trim().replace(/^@/, "");
    let r;
    try {
      r = await this.fetch(`${ENTRYWAY}/xrpc/com.atproto.server.createSession`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ identifier, password: password.trim() }),
        signal,
      });
    } catch (e) {
      if (isAbort(e)) throw e;
      throw new Error("Couldn't reach Bluesky. Check your internet connection and try again.");
    }
    const body = await readJson(r);
    if (!r.ok) {
      if (body.error === "AuthFactorTokenRequired") {
        throw new AuthError("This account uses two-factor sign-in. Use an app password instead of your main password.");
      }
      if (r.status === 401 || r.status === 400) {
        throw new AuthError("Bluesky didn't accept that handle and app password. Check both and try again.");
      }
      if (r.status === 429) {
        throw new AuthError("Too many sign-in attempts. Wait a few minutes, then try again.");
      }
      throw new HttpError(r.status, "sign-in", body);
    }
    if (!body.accessJwt) throw new AuthError("Bluesky signed you in but sent no access token. Try again.");
    const services = (body.didDoc && body.didDoc.service) || [];
    const pds =
      (services.find((s) => s.type === "AtprotoPersonalDataServer") || services[0] || {}).serviceEndpoint ||
      ENTRYWAY;
    this.session = {
      handle: body.handle || identifier,
      did: body.did,
      accessJwt: body.accessJwt,
      refreshJwt: body.refreshJwt || "",
      pds: pds.replace(/\/+$/, ""),
    };
    return this.session;
  }

  logout() {
    this.session = null;
  }

  // Swap the refresh token for a new access token. Access tokens last a couple
  // of hours, so long collections need this; it avoids signing in again.
  async refresh(signal) {
    const s = this.session;
    if (!s || !s.refreshJwt) throw new AuthError("Your Bluesky sign-in expired. Sign in again.");
    const r = await this.fetch(`${s.pds}/xrpc/com.atproto.server.refreshSession`, {
      method: "POST",
      headers: { Authorization: `Bearer ${s.refreshJwt}` },
      signal,
    });
    const body = await readJson(r);
    if (!r.ok || !body.accessJwt) {
      throw new AuthError("Your Bluesky sign-in expired and couldn't be renewed. Sign in again.");
    }
    s.accessJwt = body.accessJwt;
    s.refreshJwt = body.refreshJwt || s.refreshJwt;
    this.log("Renewed Bluesky sign-in");
  }

  // GET from the AT Protocol. Signed-in app.bsky.* calls go through the user's
  // PDS (which forwards them to the AppView); everything else uses the public
  // API. Waits out rate limits, renews an expired sign-in once, and retries
  // network and server errors with backoff.
  async get(endpoint, params = {}, { forcePublic = false, signal, retries = 6 } = {}) {
    const viaPds = this.authed && !forcePublic && endpoint.startsWith("app.bsky.");
    const base = viaPds ? this.session.pds : PUBLIC_API;
    const query = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== "") query.set(k, String(v));
    }
    const url = `${base}/xrpc/${endpoint}?${query}`;
    let failures = 0;
    let refreshed = false;
    for (;;) {
      if (signal && signal.aborted) throw abortError();
      if (this.delay) await this.sleep(this.delay * 1000, signal);
      const headers = { Accept: "application/json" };
      if (viaPds) headers.Authorization = `Bearer ${this.session.accessJwt}`;
      let r;
      try {
        r = await this.fetch(url, { headers, signal });
      } catch (e) {
        if (isAbort(e)) throw e;
        // In a browser, a dropped connection and a response without CORS
        // headers (some rate-limit replies) both look like this.
        failures += 1;
        if (failures >= retries) {
          throw new Error("Lost the connection to Bluesky and couldn't get it back. Check your internet connection.");
        }
        const wait = Math.min(2 ** failures, 60);
        this.log(`Connection problem; retrying in ${wait}s…`);
        await this.sleep(wait * 1000, signal);
        continue;
      }
      if (r.status === 429) {
        const wait = rateLimitWait(r);
        this.log(`Rate limited by Bluesky; waiting ${Math.round(wait)}s…`);
        await this.sleep(wait * 1000, signal);
        continue;
      }
      if (r.status < 400) return readJson(r);

      const body = await readJson(r);
      const expired = r.status === 401 || (r.status === 400 && ["ExpiredToken", "InvalidToken"].includes(body.error));
      if (viaPds && expired && !refreshed) {
        await this.refresh(signal);
        refreshed = true;
        continue;
      }
      if (r.status === 401 || r.status === 403) {
        throw new AuthError(
          this.authed
            ? `Bluesky refused this request (${r.status}). Try signing out and in again.`
            : "Searching needs a Bluesky sign-in. Sign in at the top of the page first."
        );
      }
      if (r.status >= 500) {
        failures += 1;
        if (failures >= retries) throw new HttpError(r.status, endpoint, body);
        const wait = Math.min(2 ** failures, 60);
        this.log(`Bluesky server error ${r.status}; retrying in ${wait}s…`);
        await this.sleep(wait * 1000, signal);
        continue;
      }
      throw new HttpError(r.status, endpoint, body);
    }
  }
}

// Seconds to wait after a 429, from Retry-After or Bluesky's ratelimit-reset.
// Browsers may hide these headers; then wait 30s.
function rateLimitWait(r) {
  const retryAfter = r.headers.get("retry-after");
  if (retryAfter && /^\d+$/.test(retryAfter)) return Math.max(1, Number(retryAfter));
  const reset = r.headers.get("ratelimit-reset");
  if (reset && /^\d+$/.test(reset)) return Math.min(Math.max(1, Number(reset) - Date.now() / 1000 + 1), 900);
  return 30;
}

// ── posts ────────────────────────────────────────────────────────────────────

export async function resolveHandle(client, handle, signal) {
  const data = await client.get("com.atproto.identity.resolveHandle", { handle }, { forcePublic: true, signal });
  return data.did;
}

// Accept a bsky.app URL or an at:// URI and return an AT URI.
export async function postToAtUri(client, input, signal) {
  input = input.trim();
  if (input.startsWith("at://")) return input;
  const m = input.match(/bsky\.app\/profile\/([^/]+)\/post\/([A-Za-z0-9]+)/);
  if (!m) throw new Error("That doesn't look like a Bluesky post link. Copy the link from the post's ··· menu (Copy link to post).");
  const [, actor, rkey] = m;
  const did = actor.startsWith("did:") ? actor : await resolveHandle(client, decodeURIComponent(actor), signal);
  return `at://${did}/app.bsky.feed.post/${rkey}`;
}

// Flatten a raw post object into one row with the COLUMNS fields.
export function normalisePost(post) {
  const author = post.author || {};
  const record = post.record || post.value || {};
  const uri = post.uri || "";
  let webUrl = "";
  if (uri.startsWith("at://")) {
    const parts = uri.slice(5).split("/");
    if (parts.length === 3) webUrl = `https://bsky.app/profile/${parts[0]}/post/${parts[2]}`;
  }
  return {
    uri,
    cid: post.cid || "",
    web_url: webUrl,
    author_did: author.did || "",
    author_handle: author.handle || "",
    author_display_name: author.displayName || "",
    text: record.text || "",
    created_at: record.createdAt || "",
    indexed_at: post.indexedAt || "",
    like_count: post.likeCount || 0,
    repost_count: post.repostCount || 0,
    reply_count: post.replyCount || 0,
    quote_count: post.quoteCount || 0,
    langs: (record.langs || []).join(","),
  };
}

// Parse an ISO-8601 timestamp to epoch ms. Extra fractional digits are cut to
// milliseconds first, because some browsers can't parse microseconds.
export function parseTime(s) {
  if (!s) return NaN;
  return Date.parse(String(s).replace(/(\.\d{3})\d+/, "$1"));
}

// The time Bluesky search sorts and filters on: the earlier of createdAt and
// indexedAt. NaN if neither parses.
export function sortTime(post) {
  const record = post.record || {};
  const times = [record.createdAt, post.indexedAt].map(parseTime).filter((t) => !Number.isNaN(t));
  return times.length ? Math.min(...times) : NaN;
}

// ── collection modes ─────────────────────────────────────────────────────────

// Full-text search, up to `limit` posts.
export async function searchPosts(client, { query, limit = 100, sort = "latest", since, until, lang, author }, { signal, onProgress } = {}) {
  const collected = [];
  let cursor;
  while (collected.length < limit) {
    const data = await client.get(
      "app.bsky.feed.searchPosts",
      { q: query, sort, limit: Math.min(100, limit - collected.length), cursor, since, until, lang, author },
      { signal }
    );
    const batch = data.posts || [];
    collected.push(...batch);
    cursor = data.cursor;
    if (onProgress) onProgress({ posts: collected.length });
    if (!cursor || !batch.length) break;
  }
  return collected.slice(0, limit).map(normalisePost);
}

// Every post matching `query` on one calendar day in time zone `tz`.
//
// A single search can only page so deep, so this walks backwards through the
// day: fetch up to `chunk` posts newest-first, then search again with `until`
// just past the oldest post received, until the start of the day is reached.
// Duplicates are removed by URI.
export async function searchDay(client, { query, day, tz = "UTC", lang, author, chunk = 2000 }, { signal, onProgress } = {}) {
  const [start, end] = dayRangeUtc(day, tz);
  let until = end;
  const collected = [];
  const seen = new Set();

  while (until > start) {
    const window = [];
    let cursor;
    while (window.length < chunk) {
      let data;
      try {
        data = await client.get(
          "app.bsky.feed.searchPosts",
          { q: query, sort: "latest", limit: 100, since: isoMs(start), until: isoMs(until), cursor, lang, author },
          { signal }
        );
      } catch (e) {
        // Paging too deep can be refused; keep what this window has and
        // continue from its oldest post.
        if (e instanceof HttpError && window.length) break;
        throw e;
      }
      const batch = data.posts || [];
      window.push(...batch);
      cursor = data.cursor;
      if (!cursor || !batch.length) break;
    }

    if (!window.length) break; // nothing left before `until`

    const fresh = window.filter((p) => !seen.has(p.uri));
    for (const p of fresh) seen.add(p.uri);
    collected.push(...fresh);

    const times = window.map(sortTime).filter((t) => !Number.isNaN(t));
    if (!times.length) {
      client.log("Couldn't read post times; stopping this day early.");
      break;
    }
    // Step 1 ms past the oldest post so posts sharing its time aren't skipped
    // (duplicates are dropped above). If nothing new came back, step back 1 ms
    // so the loop always makes progress.
    const nextUntil = Math.min(...times) + 1;
    until = fresh.length && nextUntil < until ? nextUntil : until - 1;

    if (onProgress) onProgress({ posts: collected.length, until: Math.max(until, start), start, end });
  }
  return collected.map(normalisePost);
}

// The settings that make two range collections the same collection (the web
// version of the Python script's _search.json).
export function rangeSettings({ query, tz = "UTC", lang, author }) {
  return { query, tz, lang: lang || null, author: author || null };
}

// Every post matching the search from `start` to `end` (both included), one
// day at a time. Each finished day is saved with store.putDay; days the store
// already holds are skipped, so running the same search again resumes it.
//
// store: { getCollection(settings) -> {id, dayCounts}, putDay(id, day, rows) }
export async function searchRange(
  client,
  store,
  { query, start, end, tz = "UTC", lang, author, delay = 0.2 },
  { signal, onDayStart, onDayDone, onProgress, retryWait = 60 } = {}
) {
  const days = daysBetween(start, end);
  if (!days.length) throw new Error("The end date is before the start date.");
  const collection = await store.getCollection(rangeSettings({ query, tz, lang, author }));
  const counts = {};
  const previousDelay = client.delay;
  client.delay = delay;
  try {
    for (let i = 0; i < days.length; i++) {
      const day = days[i];
      if (day in collection.dayCounts) {
        counts[day] = collection.dayCounts[day];
        if (onDayDone) onDayDone({ day, index: i, total: days.length, count: counts[day], skipped: true });
        continue;
      }
      if (onDayStart) onDayStart({ day, index: i, total: days.length });
      let rows;
      for (let attempt = 0; ; attempt++) {
        try {
          rows = await searchDay(client, { query, day, tz, lang, author }, {
            signal,
            onProgress: onProgress && ((p) => onProgress({ ...p, day, index: i, total: days.length })),
          });
          break;
        } catch (e) {
          if (isAbort(e) || e instanceof AuthError || attempt === 2) throw e;
          client.log(`${day} failed (${e.message}); trying the day again in ${retryWait}s…`);
          await client.sleep(retryWait * 1000, signal);
        }
      }
      await store.putDay(collection.id, day, rows);
      collection.dayCounts[day] = rows.length;
      counts[day] = rows.length;
      if (onDayDone) onDayDone({ day, index: i, total: days.length, count: rows.length, skipped: false });
    }
  } finally {
    client.delay = previousDelay;
  }
  return { collectionId: collection.id, counts };
}

// Replies to a post, and replies to replies, up to `depth` levels.
export async function getReplies(client, { post, depth = 3 }, { signal } = {}) {
  const uri = await postToAtUri(client, post, signal);
  const data = await client.get("app.bsky.feed.getPostThread", { uri, depth, parentHeight: 0 }, { signal });
  const out = [];
  const walk = (node, d) => {
    if (!node) return;
    if (d > 0 && node.post) out.push(node.post);
    for (const reply of node.replies || []) walk(reply, d + 1);
  };
  walk(data.thread, 0);
  return out.map(normalisePost);
}

// Posts that quote a given post, up to `limit`.
export async function getQuotes(client, { post, limit = 100 }, { signal, onProgress } = {}) {
  const uri = await postToAtUri(client, post, signal);
  const collected = [];
  let cursor;
  while (collected.length < limit) {
    const data = await client.get(
      "app.bsky.feed.getQuotes",
      { uri, limit: Math.min(100, limit - collected.length), cursor },
      { signal }
    );
    const batch = data.posts || [];
    collected.push(...batch);
    cursor = data.cursor;
    if (onProgress) onProgress({ posts: collected.length });
    if (!cursor || !batch.length) break;
  }
  return collected.slice(0, limit).map(normalisePost);
}

// ── combining days ───────────────────────────────────────────────────────────

// Days in the span first..last (from a list of YYYY-MM-DD) that have no data.
export function missingDays(days) {
  if (!days.length) return [];
  const sorted = [...days].sort();
  const have = new Set(sorted);
  return daysBetween(sorted[0], sorted[sorted.length - 1]).filter((d) => !have.has(d));
}

// Days with under 10% of the median count: worth a second look.
export function lowDays(counts) {
  const values = Object.values(counts).sort((a, b) => a - b);
  if (!values.length) return [];
  const mid = Math.floor(values.length / 2);
  const median = values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
  if (!median) return [];
  return Object.entries(counts)
    .filter(([, n]) => n < 0.1 * median)
    .map(([day, n]) => ({ day, count: n }))
    .sort((a, b) => a.day.localeCompare(b.day));
}

export function median(values) {
  const v = [...values].sort((a, b) => a - b);
  if (!v.length) return 0;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}
