// Run with: node --test docs/tests/
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  BlueskyClient, getQuotes, getReplies, lowDays, missingDays, normalisePost, postToAtUri,
  searchDay, searchPosts, searchRange, sortTime,
} from "../js/scraper.js";
import { csvParts, jsonParts, parseCsv, postsFromCsv } from "../js/csv.js";
import { addDays, dayRangeUtc, daysBetween, zonedMidnight } from "../js/tz.js";

// ── fake Bluesky ─────────────────────────────────────────────────────────────

function jsonResponse(status, body, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function makePost(i, ms) {
  const t = new Date(ms).toISOString();
  return {
    uri: `at://did:plc:a${i % 7}/app.bsky.feed.post/r${i}`,
    cid: `c${i}`,
    author: { did: `did:plc:a${i % 7}`, handle: `user${i % 7}.bsky.social`, displayName: `User, "${i % 7}"` },
    record: { text: `post ${i}\nwith, commas "and quotes"`, createdAt: t.replace("Z", "123Z").replace(/\.(\d{3})123Z$/, ".$1456Z"), langs: ["en"] },
    indexedAt: t,
    likeCount: i,
    repostCount: 1,
    replyCount: 0,
    quoteCount: 0,
  };
}

// A searchPosts that, like the real one, refuses to page past `maxDepth` posts.
function fakeBluesky(posts, { maxDepth = 300, failFirst = {} } = {}) {
  const calls = [];
  const fail = { ...failFirst };
  const sorted = [...posts].sort((a, b) => sortTime(b) - sortTime(a));
  const fetchFn = async (url, init = {}) => {
    const u = new URL(url);
    const endpoint = u.pathname.replace("/xrpc/", "");
    calls.push({ endpoint, host: u.host, params: Object.fromEntries(u.searchParams), auth: init.headers && init.headers.Authorization });
    if (fail[endpoint]) {
      const { status, body, headers } = fail[endpoint].shift();
      if (!fail[endpoint].length) delete fail[endpoint];
      if (status === "network") throw new TypeError("Failed to fetch");
      return jsonResponse(status, body || {}, headers);
    }
    if (endpoint === "com.atproto.server.createSession") {
      const { password } = JSON.parse(init.body);
      if (password !== "abcd-efgh-ijkl-mnop") return jsonResponse(401, { error: "AuthenticationRequired" });
      return jsonResponse(200, {
        handle: "me.bsky.social", did: "did:plc:me", accessJwt: "access1", refreshJwt: "refresh1",
        didDoc: { service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: "https://pds.example/" }] },
      });
    }
    if (endpoint === "com.atproto.server.refreshSession") {
      return jsonResponse(200, { accessJwt: "access2", refreshJwt: "refresh2" });
    }
    if (endpoint === "com.atproto.identity.resolveHandle") {
      return jsonResponse(200, { did: `did:plc:${u.searchParams.get("handle").split(".")[0]}` });
    }
    if (endpoint === "app.bsky.feed.searchPosts") {
      const p = u.searchParams;
      const since = p.has("since") ? Date.parse(p.get("since")) : -Infinity;
      const until = p.has("until") ? Date.parse(p.get("until")) : Infinity;
      const matches = sorted.filter((x) => sortTime(x) >= since && sortTime(x) < until);
      const offset = Number(p.get("cursor") || 0);
      if (offset >= maxDepth) return jsonResponse(400, { error: "InvalidRequest", message: "cursor too deep" });
      const limit = Number(p.get("limit"));
      const page = matches.slice(offset, offset + limit);
      const next = offset + page.length;
      return jsonResponse(200, { posts: page, cursor: next < matches.length ? String(next) : undefined });
    }
    if (endpoint === "app.bsky.feed.getQuotes") {
      const offset = Number(u.searchParams.get("cursor") || 0);
      const page = posts.slice(offset, offset + Number(u.searchParams.get("limit")));
      const next = offset + page.length;
      return jsonResponse(200, { posts: page, cursor: next < posts.length ? String(next) : undefined });
    }
    if (endpoint === "app.bsky.feed.getPostThread") {
      return jsonResponse(200, {
        thread: {
          post: posts[0],
          replies: [
            { post: posts[1], replies: [{ post: posts[2], replies: [] }] },
            { post: posts[3], replies: [] },
          ],
        },
      });
    }
    return jsonResponse(404, { error: "NotFound" });
  };
  return { fetchFn, calls };
}

const noSleep = async () => {};
const logs = [];
const newClient = (fetchFn) => new BlueskyClient({ fetchFn, sleepFn: noSleep, log: (m) => logs.push(m) });

// 1,000 posts spread over 2024-03-15 UTC, plus a few either side.
const DAY0 = Date.UTC(2024, 2, 15);
const dayPosts = Array.from({ length: 1000 }, (_, i) => makePost(i, DAY0 + Math.floor((i / 1000) * 86400000)));
// Several posts sharing one timestamp, to check none are lost at window edges.
for (let i = 0; i < 5; i++) dayPosts.push(makePost(2000 + i, DAY0 + 43200000));
const outside = [makePost(5000, DAY0 - 1), makePost(5001, DAY0 + 86400000)];

// ── tests ────────────────────────────────────────────────────────────────────

test("time zones: midnight, DST and day lists", () => {
  assert.equal(new Date(zonedMidnight("2024-03-15", "UTC")).toISOString(), "2024-03-15T00:00:00.000Z");
  assert.equal(new Date(zonedMidnight("2024-03-15", "America/New_York")).toISOString(), "2024-03-15T04:00:00.000Z");
  assert.equal(new Date(zonedMidnight("2024-01-15", "America/New_York")).toISOString(), "2024-01-15T05:00:00.000Z");
  assert.equal(new Date(zonedMidnight("2024-03-15", "Asia/Kolkata")).toISOString(), "2024-03-14T18:30:00.000Z");
  // The day DST starts in New York is 23 hours long.
  const [s, e] = dayRangeUtc("2024-03-10", "America/New_York");
  assert.equal((e - s) / 3600000, 23);
  assert.deepEqual(daysBetween("2024-02-28", "2024-03-01"), ["2024-02-28", "2024-02-29", "2024-03-01"]);
  assert.equal(addDays("2024-12-31", 1), "2025-01-01");
  assert.deepEqual(daysBetween("2024-03-02", "2024-03-01"), []);
});

test("sign in, then signed-in calls go through the user's PDS", async () => {
  const { fetchFn, calls } = fakeBluesky(dayPosts);
  const client = newClient(fetchFn);
  await assert.rejects(client.login("me.bsky.social", "wrong"), /didn't accept/);
  await client.login("@me.bsky.social", "abcd-efgh-ijkl-mnop");
  assert.equal(client.session.pds, "https://pds.example");
  await searchPosts(client, { query: "x", limit: 5 });
  const last = calls.at(-1);
  assert.equal(last.host, "pds.example");
  assert.equal(last.auth, "Bearer access1");
});

test("search pages up to the limit", async () => {
  const { fetchFn, calls } = fakeBluesky(dayPosts);
  const client = newClient(fetchFn);
  const rows = await searchPosts(client, { query: "x", limit: 250, lang: "en" });
  assert.equal(rows.length, 250);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].params.lang, "en");
  assert.equal(calls[2].params.limit, "50");
  assert.ok(!("author" in calls[0].params), "empty filters are left out");
});

test("a whole day is collected despite the paging limit, with no duplicates", async () => {
  const { fetchFn } = fakeBluesky([...dayPosts, ...outside], { maxDepth: 300 });
  const client = newClient(fetchFn);
  const rows = await searchDay(client, { query: "x", day: "2024-03-15", chunk: 200 });
  assert.equal(rows.length, dayPosts.length);
  assert.equal(new Set(rows.map((r) => r.uri)).size, rows.length);
  assert.ok(!rows.some((r) => r.uri.endsWith("/r5000") || r.uri.endsWith("/r5001")));
});

test("refused deep paging keeps what the window has", async () => {
  const { fetchFn } = fakeBluesky(dayPosts, { maxDepth: 150 });
  const rows = await searchDay(newClient(fetchFn), { query: "x", day: "2024-03-15", chunk: 2000 });
  assert.equal(rows.length, dayPosts.length);
});

test("rate limits are waited out, server and network errors retried, expired sign-in renewed", async () => {
  const waits = [];
  const { fetchFn, calls } = fakeBluesky(dayPosts, {
    failFirst: {
      "app.bsky.feed.searchPosts": [
        { status: 429, headers: { "retry-after": "7" } },
        { status: 503 },
        { status: "network" },
        { status: 400, body: { error: "ExpiredToken" } },
      ],
    },
  });
  const client = new BlueskyClient({ fetchFn, sleepFn: async (ms) => waits.push(ms), log: () => {} });
  await client.login("me", "abcd-efgh-ijkl-mnop");
  const rows = await searchPosts(client, { query: "x", limit: 10 });
  assert.equal(rows.length, 10);
  assert.deepEqual(waits, [7000, 2000, 4000]);
  assert.ok(calls.some((c) => c.endpoint === "com.atproto.server.refreshSession"));
  assert.equal(calls.at(-1).auth, "Bearer access2");
});

test("searching without signing in explains what to do", async () => {
  const { fetchFn } = fakeBluesky(dayPosts, { failFirst: { "app.bsky.feed.searchPosts": [{ status: 403 }] } });
  await assert.rejects(searchPosts(newClient(fetchFn), { query: "x" }), /needs a Bluesky sign-in/);
});

test("range collection saves each day and resumes", async () => {
  const posts = [];
  for (let d = 0; d < 4; d++) for (let i = 0; i < 50 * (d + 1); i++) posts.push(makePost(d * 1000 + i, DAY0 + d * 86400000 + i * 1000));
  const { fetchFn } = fakeBluesky(posts);
  const saved = new Map();
  const collections = new Map();
  const memStore = {
    async getCollection(settings) {
      const id = JSON.stringify(settings);
      if (!collections.has(id)) collections.set(id, { id, dayCounts: {} });
      return { id, dayCounts: { ...collections.get(id).dayCounts } };
    },
    async putDay(id, day, rows) {
      saved.set(day, rows);
      collections.get(id).dayCounts[day] = rows.length;
    },
  };
  const client = newClient(fetchFn);
  const ac = new AbortController();
  let done = 0;
  await assert.rejects(
    searchRange(client, memStore, { query: "x", start: "2024-03-15", end: "2024-03-18", delay: 0 }, {
      signal: ac.signal,
      onDayDone: () => { if (++done === 2) ac.abort(); },
    }),
    { name: "AbortError" }
  );
  assert.deepEqual([...saved.keys()], ["2024-03-15", "2024-03-16"]);

  const skipped = [];
  const { counts } = await searchRange(client, memStore, { query: "x", start: "2024-03-15", end: "2024-03-18", delay: 0.5 }, {
    onDayDone: (d) => d.skipped && skipped.push(d.day),
  });
  assert.deepEqual(skipped, ["2024-03-15", "2024-03-16"]);
  assert.deepEqual(counts, { "2024-03-15": 50, "2024-03-16": 100, "2024-03-17": 150, "2024-03-18": 200 });
  assert.equal(client.delay, 0, "delay is restored afterwards");
});

test("a day that keeps failing is tried again", async () => {
  const net = Array(6).fill({ status: "network" });
  const { fetchFn } = fakeBluesky(dayPosts, { failFirst: { "app.bsky.feed.searchPosts": [...net] } });
  const store = { async getCollection() { return { id: "x", dayCounts: {} }; }, async putDay() {} };
  const { counts } = await searchRange(newClient(fetchFn), store, { query: "x", start: "2024-03-15", end: "2024-03-15", delay: 0 }, { retryWait: 0 });
  assert.equal(counts["2024-03-15"], dayPosts.length);
});

test("post links become AT URIs; replies and quotes are collected", async () => {
  const { fetchFn } = fakeBluesky(dayPosts.slice(0, 250));
  const client = newClient(fetchFn);
  assert.equal(await postToAtUri(client, "https://bsky.app/profile/alice.bsky.social/post/3kabc"), "at://did:plc:alice/app.bsky.feed.post/3kabc");
  assert.equal(await postToAtUri(client, "https://bsky.app/profile/did:plc:zz/post/3kabc"), "at://did:plc:zz/app.bsky.feed.post/3kabc");
  await assert.rejects(postToAtUri(client, "https://example.com"), /doesn't look like a Bluesky post link/);
  const replies = await getReplies(client, { post: "at://did:plc:x/app.bsky.feed.post/y", depth: 3 });
  assert.deepEqual(replies.map((r) => r.uri.split("/").pop()), ["r1", "r2", "r3"]);
  const quotes = await getQuotes(client, { post: "at://did:plc:x/app.bsky.feed.post/y", limit: 230 });
  assert.equal(quotes.length, 230);
});

test("rows match the Python script's columns", () => {
  const row = normalisePost(dayPosts[3]);
  assert.equal(row.web_url, "https://bsky.app/profile/did:plc:a3/post/r3");
  assert.equal(row.langs, "en");
  assert.equal(row.like_count, 3);
  assert.ok(!Number.isNaN(sortTime(dayPosts[3])), "microsecond timestamps parse");
});

test("CSV and JSON round trip", () => {
  const rows = dayPosts.slice(0, 20).map(normalisePost);
  const csv = csvParts([rows.slice(0, 10), [], rows.slice(10)]).join("");
  assert.ok(csv.startsWith("﻿uri,cid,web_url,"));
  const back = postsFromCsv(csv);
  assert.deepEqual(back, rows);
  const json = JSON.parse(jsonParts([rows.slice(0, 3), rows.slice(3)]).join(""));
  assert.deepEqual(json, rows);
  assert.deepEqual(JSON.parse(jsonParts([[]]).join("")), []);
  assert.deepEqual(parseCsv('a,b\n"x\ny",2\r\n'), [["a", "b"], ["x\ny", "2"]]);
  // A pandas-written file (no BOM, \n endings, extra columns) also reads.
  const pandas = 'uri,text,like_count,extra\nat://a/b/c,"hi, there",5,z\n';
  assert.equal(postsFromCsv(pandas)[0].text, "hi, there");
  assert.equal(postsFromCsv(pandas)[0].like_count, 5);
  assert.throws(() => postsFromCsv("name,age\nbob,3\n"), /uri column/);
});

test("missing and unusually quiet days", () => {
  assert.deepEqual(missingDays(["2024-03-03", "2024-03-01", "2024-03-05"]), ["2024-03-02", "2024-03-04"]);
  assert.deepEqual(lowDays({ "2024-03-01": 100, "2024-03-02": 5, "2024-03-03": 120 }), [{ day: "2024-03-02", count: 5 }]);
});
