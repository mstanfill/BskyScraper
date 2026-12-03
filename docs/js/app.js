// Page wiring: forms, progress, results, saved collections.

import {
  AuthError, BlueskyClient, COLUMNS, HttpError, getQuotes, getReplies, isAbort,
  lowDays, median, missingDays, rangeSettings, searchPosts, searchRange,
} from "./scraper.js";
import { csvParts, jsonParts, postsFromCsv } from "./csv.js";
import { Store, collectionId } from "./store.js";
import { addDays, localTimeZone, timeZones, zonedMidnight } from "./tz.js";

const $ = (id) => document.getElementById(id);
const fmt = (n) => Number(n).toLocaleString();
const PREVIEW_ROWS = 100;

const store = new Store();
const client = new BlueskyClient({ log });

let running = null; // AbortController of the task in progress
let result = null; // what the Download buttons save
let wakeLock = null;

// ── small helpers ────────────────────────────────────────────────────────────

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else if (v !== false && v !== null && v !== undefined) node.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) node.append(c);
  return node;
}

function log(message) {
  const time = new Date().toLocaleTimeString();
  const list = $("log");
  list.append(el("li", {}, `${time}  ${message}`));
  while (list.children.length > 500) list.firstChild.remove();
  list.scrollTop = list.scrollHeight;
}

function slug(s) {
  return (s || "")
    .normalize("NFKD")
    .replace(/[^\w\s#-]/g, "")
    .replace(/[#\s]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase()
    .slice(0, 40) || "posts";
}

function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function cleanHandle(s) {
  return (s || "").trim().replace(/^@/, "");
}

function friendlyError(e) {
  if (e instanceof AuthError) return e.message;
  if (e instanceof HttpError) {
    if (e.status === 400) return `Bluesky couldn't run that request: ${e.message.replace(/^Bluesky answered 400 on [^:]+: ?/, "") || "check what you typed"}.`;
    if (e.status === 404) return "Bluesky couldn't find that. Check the link or handle.";
    return `${e.message}. Bluesky may be having trouble; try again in a few minutes.`;
  }
  return e && e.message ? e.message : String(e);
}

function download(parts, filename, type) {
  const blob = new Blob(parts, { type });
  const url = URL.createObjectURL(blob);
  const a = el("a", { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

// ── saved form values (never the password) ───────────────────────────────────

const REMEMBERED = ["handle", "query", "lang", "author", "limit", "sort", "since", "until", "range-start", "range-end", "tz", "delay", "replies-post", "replies-depth", "quotes-post", "quotes-limit"];

function rememberForm() {
  const values = {};
  for (const id of REMEMBERED) values[id] = $(id).value;
  values.mode = searchMode();
  try {
    localStorage.setItem("bsky-scraper-form", JSON.stringify(values));
  } catch {
    /* private browsing: fine */
  }
}

function restoreForm() {
  let values;
  try {
    values = JSON.parse(localStorage.getItem("bsky-scraper-form") || "{}");
  } catch {
    values = {};
  }
  for (const id of REMEMBERED) if (values[id] !== undefined) $(id).value = values[id];
  if (values.mode) setSearchMode(values.mode);
  if (!$("tz").value) $("tz").value = "UTC";
}

// ── time zone list ───────────────────────────────────────────────────────────

function fillTimeZones() {
  const select = $("tz");
  const local = localTimeZone();
  select.append(el("option", { value: "UTC" }, "UTC (the Python script's default)"));
  if (local !== "UTC") select.append(el("option", { value: local }, `${local.replace(/_/g, " ")} (this computer)`));
  const group = el("optgroup", { label: "All time zones" });
  for (const z of timeZones()) if (z !== local) group.append(el("option", { value: z }, z.replace(/_/g, " ")));
  select.append(group);
}

// ── sign in ──────────────────────────────────────────────────────────────────

function showSignedIn() {
  const s = client.session;
  $("signin-form").hidden = !!s;
  $("signed-in").hidden = !s;
  $("password-warning").hidden = true;
  if (s) $("signed-in-handle").textContent = `@${s.handle}`;
}

$("app-password").addEventListener("blur", () => {
  const v = $("app-password").value.trim();
  $("password-warning").hidden = !v || /^[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/i.test(v);
});

$("signin-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const status = $("signin-status");
  const button = $("signin-button");
  status.className = "status";
  status.textContent = "Signing in…";
  button.disabled = true;
  try {
    await client.login($("handle").value, $("app-password").value);
    $("app-password").value = "";
    status.textContent = "";
    rememberForm();
    showSignedIn();
  } catch (e) {
    status.className = "status error";
    status.textContent = friendlyError(e);
  } finally {
    button.disabled = false;
  }
});

$("signout-button").addEventListener("click", () => {
  client.logout();
  showSignedIn();
  $("signin-status").textContent = "Signed out.";
});

function requireSignIn() {
  if (client.authed) return true;
  const status = $("signin-status");
  status.className = "status error";
  status.textContent = "Sign in first: searching needs a Bluesky account.";
  $("signin-card").scrollIntoView({ behavior: "smooth", block: "start" });
  $("handle").focus({ preventScroll: true });
  return false;
}

// ── tabs ─────────────────────────────────────────────────────────────────────

const tabs = [...document.querySelectorAll('[role="tab"]')];

function selectTab(tab) {
  for (const t of tabs) {
    const selected = t === tab;
    t.setAttribute("aria-selected", String(selected));
    t.tabIndex = selected ? 0 : -1;
    $(t.getAttribute("aria-controls")).hidden = !selected;
  }
}

for (const tab of tabs) {
  tab.addEventListener("click", () => selectTab(tab));
  tab.addEventListener("keydown", (e) => {
    const i = tabs.indexOf(tab);
    const next = e.key === "ArrowRight" ? tabs[(i + 1) % tabs.length] : e.key === "ArrowLeft" ? tabs[(i - 1 + tabs.length) % tabs.length] : null;
    if (next) {
      selectTab(next);
      next.focus();
    }
  });
}

// ── search mode ──────────────────────────────────────────────────────────────

function searchMode() {
  return document.querySelector('input[name="search-mode"]:checked').value;
}

function setSearchMode(mode) {
  const radio = document.querySelector(`input[name="search-mode"][value="${mode}"]`);
  if (radio) radio.checked = true;
  $("limit-options").hidden = mode !== "limit";
  $("range-options").hidden = mode !== "range";
  $("limit").required = mode === "limit";
  $("range-start").required = mode === "range";
  $("range-end").required = mode === "range";
}

for (const radio of document.querySelectorAll('input[name="search-mode"]')) {
  radio.addEventListener("change", () => {
    setSearchMode(searchMode());
    rememberForm();
  });
}

for (const id of REMEMBERED) $(id).addEventListener("change", rememberForm);

// ── running a task ───────────────────────────────────────────────────────────

async function keepAwake() {
  try {
    if ("wakeLock" in navigator && document.visibilityState === "visible") wakeLock = await navigator.wakeLock.request("screen");
  } catch {
    wakeLock = null;
  }
}

document.addEventListener("visibilitychange", () => {
  if (running && document.visibilityState === "visible" && !wakeLock) keepAwake();
});

window.addEventListener("beforeunload", (e) => {
  if (running) {
    e.preventDefault();
    e.returnValue = "";
  }
});

function setProgress(status, fraction, detail) {
  if (status !== undefined) $("progress-status").textContent = status;
  const bar = $("progress-bar");
  if (fraction === null) bar.removeAttribute("value");
  else if (fraction !== undefined) bar.value = Math.max(0, Math.min(1, fraction));
  if (detail !== undefined) $("progress-detail").textContent = detail;
}

function setBusy(busy) {
  for (const b of document.querySelectorAll(".panel button[type=submit]")) b.disabled = busy || (b.id === "combine-button" && !combineFiles.length);
  for (const b of document.querySelectorAll(".collection button")) b.disabled = busy;
  $("stop-button").hidden = !busy;
}

async function runTask(title, task) {
  if (running) return;
  running = new AbortController();
  const card = $("progress-card");
  card.hidden = false;
  $("results-card").hidden = true;
  result = null;
  $("progress-title").lastChild.textContent = ` ${title}`;
  $("log").replaceChildren();
  setProgress("Starting…", null, "");
  setBusy(true);
  card.scrollIntoView({ behavior: "smooth", block: "start" });
  keepAwake();
  const started = Date.now();
  try {
    await task(running.signal);
  } catch (e) {
    if (isAbort(e)) {
      setProgress("Stopped.", undefined, "");
      log("Stopped by you.");
    } else {
      console.error(e);
      setProgress("Something went wrong.", undefined, friendlyError(e));
      log(`Error: ${friendlyError(e)}`);
      if (e instanceof AuthError && /sign/i.test(e.message)) {
        client.logout();
        showSignedIn();
      }
    }
  } finally {
    log(`Finished after ${Math.round((Date.now() - started) / 1000)}s.`);
    running = null;
    if (wakeLock) wakeLock.release().catch(() => {});
    wakeLock = null;
    setBusy(false);
    renderCollections();
  }
}

$("stop-button").addEventListener("click", () => {
  if (running) running.abort();
});

// ── results ──────────────────────────────────────────────────────────────────

function previewTable(rows) {
  const shown = ["created_at", "author_handle", "text", "like_count", "repost_count", "reply_count", "quote_count", "web_url"];
  const table = el("table", {},
    el("thead", {}, el("tr", {}, shown.map((c) => el("th", {}, c)))),
    el("tbody", {}, rows.slice(0, PREVIEW_ROWS).map((r) =>
      el("tr", {}, shown.map((c) =>
        c === "web_url"
          ? el("td", {}, r[c] ? el("a", { href: r[c], target: "_blank", rel: "noopener" }, "open") : "")
          : el("td", { class: c === "text" ? "text" : "" }, String(r[c] ?? ""))
      ))
    ))
  );
  return el("div", { class: "preview-wrap" }, table);
}

// Show rows (an array) as the result.
function showRows(rows, filenameBase, summary) {
  result = {
    filenameBase,
    groups: async function* () { yield rows; },
  };
  $("results-summary").replaceChildren(...summary);
  $("filename").value = filenameBase;
  $("preview").replaceChildren(
    rows.length
      ? el("p", { class: "hint" }, rows.length > PREVIEW_ROWS ? `First ${PREVIEW_ROWS} of ${fmt(rows.length)} posts:` : "Preview:")
      : el("p", { class: "empty" }, "No posts to show."),
    rows.length ? previewTable(rows) : ""
  );
  $("results-card").hidden = false;
}

// Show a saved collection as the result.
async function showCollection(id) {
  const c = await store.findCollection(id);
  if (!c) return;
  const days = Object.keys(c.dayCounts).sort();
  const total = days.reduce((n, d) => n + c.dayCounts[d], 0);
  const preview = [];
  for (const d of days) {
    if (preview.length >= PREVIEW_ROWS) break;
    preview.push(...(await store.getDayRows(id, d)).slice(0, PREVIEW_ROWS - preview.length));
  }
  const name = `bluesky_${slug(c.settings.query)}_${days[0] || ""}_${days[days.length - 1] || ""}`;
  showRows(preview, name, collectionSummary(c));
  result = { filenameBase: name, groups: () => rowGroupsFor(id) };
  $("preview").firstChild.textContent = total > PREVIEW_ROWS ? `First ${PREVIEW_ROWS} of ${fmt(total)} posts (oldest day first):` : "Preview:";
}

async function* rowGroupsFor(id) {
  for await (const { rows } of store.uniqueRowsByDay(id)) yield rows;
}

async function collectGroups(groupsIterable) {
  const groups = [];
  for await (const g of groupsIterable) groups.push(g);
  return groups;
}

async function downloadResult(kind) {
  if (!result) return;
  const base = ($("filename").value.trim() || result.filenameBase).replace(/\.(csv|json)$/i, "");
  const groups = await collectGroups(result.groups());
  if (kind === "csv") download(csvParts(groups), `${base}.csv`, "text/csv;charset=utf-8");
  else download(jsonParts(groups), `${base}.json`, "application/json");
}

$("download-csv").addEventListener("click", () => downloadResult("csv"));
$("download-json").addEventListener("click", () => downloadResult("json"));

function collectionSummary(c) {
  const days = Object.keys(c.dayCounts).sort();
  const total = days.reduce((n, d) => n + c.dayCounts[d], 0);
  const out = [];
  if (!days.length) {
    out.push(el("p", { class: "empty" }, "No days saved yet."));
    return out;
  }
  out.push(el("p", {}, el("strong", {}, `${fmt(total)} posts`), ` over ${fmt(days.length)} day${days.length === 1 ? "" : "s"}, ${days[0]} to ${days[days.length - 1]}.`));
  const missing = missingDays(days);
  if (missing.length) {
    const shown = missing.slice(0, 10).join(", ") + (missing.length > 10 ? `, and ${missing.length - 10} more` : "");
    out.push(el("p", { class: "notice" }, `${missing.length} day${missing.length === 1 ? "" : "s"} in that span ${missing.length === 1 ? "hasn't" : "haven't"} been collected: ${shown}.`));
  }
  const low = lowDays(c.dayCounts);
  if (low.length && days.length > 2) {
    out.push(el("p", { class: "notice" },
      `Unusually few posts (under 10% of the typical ${fmt(median(Object.values(c.dayCounts)))} a day) on: `,
      low.map((l) => `${l.day} (${fmt(l.count)})`).join(", "),
      ". Worth checking; to collect a day again, use “Redo” in its saved collection."));
  }
  return out;
}

// ── search ───────────────────────────────────────────────────────────────────

$("panel-search").addEventListener("submit", (event) => {
  event.preventDefault();
  if (running || !requireSignIn()) return;
  rememberForm();
  const query = $("query").value.trim();
  const lang = $("lang").value.trim() || undefined;
  const author = cleanHandle($("author").value) || undefined;
  const tz = $("tz").value || "UTC";

  if (searchMode() === "limit") {
    const limit = Math.max(1, parseInt($("limit").value, 10) || 100);
    const sinceDay = $("since").value;
    const untilDay = $("until").value;
    if (sinceDay && untilDay && untilDay < sinceDay) return alert("The “To” date is before the “From” date.");
    const since = sinceDay ? new Date(zonedMidnight(sinceDay, tz)).toISOString() : undefined;
    const until = untilDay ? new Date(zonedMidnight(addDays(untilDay, 1), tz)).toISOString() : undefined;
    runTask("Searching", async (signal) => {
      log(`Searching for ${query}${since ? ` from ${since}` : ""}${until ? ` until ${until}` : ""}`);
      const rows = await searchPosts(client, { query, limit, sort: $("sort").value, since, until, lang, author }, {
        signal,
        onProgress: ({ posts }) => setProgress(`${fmt(posts)} posts so far…`, posts / limit),
      });
      setProgress(`Done: ${fmt(rows.length)} posts.`, 1, rows.length < limit ? "That's every post the search returned." : "");
      const dates = [sinceDay, untilDay].filter(Boolean).join("_");
      showRows(rows, `bluesky_${slug(query)}${dates ? `_${dates}` : ""}`, [
        el("p", {}, el("strong", {}, `${fmt(rows.length)} posts`), ` matching ${query}.`),
      ]);
    });
    return;
  }

  const start = $("range-start").value;
  const end = $("range-end").value;
  if (!start || !end) return alert("Pick a first and last day.");
  if (end < start) return alert("The last day is before the first day.");
  const delay = Math.max(0, parseFloat($("delay").value) || 0);
  runTask("Collecting every post", async (signal) => {
    const startedAt = Date.now();
    let total = 0;
    log(`Collecting ${query} from ${start} to ${end} (days start at midnight ${tz})`);
    const { collectionId: id, counts } = await searchRange(
      client, store,
      { query, start, end, tz, lang, author, delay },
      {
        signal,
        onDayStart: ({ day, index, total: n }) => {
          setProgress(`Day ${index + 1} of ${n}: ${day}`, index / n, `${fmt(total)} posts saved so far.`);
        },
        onProgress: ({ day, index, total: n, posts, until, start: s, end: e }) => {
          const within = (e - until) / (e - s);
          setProgress(`Day ${index + 1} of ${n}: ${day} (${fmt(posts)} posts)`, (index + within) / n,
            `${fmt(total)} posts saved from earlier days. Working back through the day: now at ${new Date(until).toISOString().slice(11, 16)} UTC.`);
        },
        onDayDone: ({ day, index, total: n, count, skipped }) => {
          total += count;
          const mins = Math.round((Date.now() - startedAt) / 60000);
          log(skipped ? `[${index + 1}/${n}] ${day}: already saved (${fmt(count)} posts), skipped` : `[${index + 1}/${n}] ${day}: ${fmt(count)} posts (${fmt(total)} total, ${mins} min)`);
          setProgress(undefined, (index + 1) / n, `${fmt(total)} posts saved.`);
        },
      }
    );
    const values = Object.values(counts);
    setProgress(`Done: ${fmt(values.reduce((a, b) => a + b, 0))} posts over ${values.length} day${values.length === 1 ? "" : "s"}.`, 1, "Every day is saved in this browser under Saved collections.");
    await showCollection(id);
  });
});

// ── replies and quotes ───────────────────────────────────────────────────────

$("panel-replies").addEventListener("submit", (event) => {
  event.preventDefault();
  rememberForm();
  const post = $("replies-post").value;
  const depth = parseInt($("replies-depth").value, 10) || 3;
  runTask("Collecting replies", async (signal) => {
    setProgress("Fetching the conversation…", null);
    const rows = await getReplies(client, { post, depth }, { signal });
    setProgress(`Done: ${fmt(rows.length)} replies.`, 1, "");
    const rkey = (post.match(/post\/([A-Za-z0-9]+)/) || [])[1] || "post";
    showRows(rows, `bluesky_replies_${rkey}`, [el("p", {}, el("strong", {}, `${fmt(rows.length)} replies`), " to the post."),
      el("p", { class: "hint" }, "Bluesky leaves out replies from blocked or deleted accounts, and may cut very large threads short.")]);
  });
});

$("panel-quotes").addEventListener("submit", (event) => {
  event.preventDefault();
  rememberForm();
  const post = $("quotes-post").value;
  const limit = Math.max(1, parseInt($("quotes-limit").value, 10) || 100);
  runTask("Collecting quotes", async (signal) => {
    const rows = await getQuotes(client, { post, limit }, {
      signal,
      onProgress: ({ posts }) => setProgress(`${fmt(posts)} quote posts so far…`, posts / limit),
    });
    setProgress(`Done: ${fmt(rows.length)} quote posts.`, 1, "");
    const rkey = (post.match(/post\/([A-Za-z0-9]+)/) || [])[1] || "post";
    showRows(rows, `bluesky_quotes_${rkey}`, [el("p", {}, el("strong", {}, `${fmt(rows.length)} posts`), " quoting the post.")]);
  });
});

// ── combine files ────────────────────────────────────────────────────────────

let combineFiles = [];
const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.csv$/;

function addCombineFiles(fileList) {
  for (const f of fileList) {
    const path = f.webkitRelativePath || f.name;
    if (!/\.csv$/i.test(f.name) && f.name !== "_search.json") continue;
    if (!combineFiles.some((x) => x.path === path && x.file.size === f.size)) combineFiles.push({ path, file: f });
  }
  renderCombineList();
}

function renderCombineList() {
  const csvs = combineFiles.filter((f) => /\.csv$/i.test(f.file.name));
  $("combine-list").replaceChildren(...csvs.map((f) => el("li", {}, el("span", {}, f.path), el("span", {}, `${fmt(Math.ceil(f.file.size / 1024))} KB`))));
  $("combine-clear").hidden = !combineFiles.length;
  $("combine-button").disabled = !csvs.length || !!running;
  $("combine-button").textContent = csvs.length ? `Combine ${csvs.length} file${csvs.length === 1 ? "" : "s"}` : "Combine files";
}

$("combine-files").addEventListener("change", (e) => {
  addCombineFiles(e.target.files);
  e.target.value = "";
});
$("combine-folder").addEventListener("change", (e) => {
  addCombineFiles(e.target.files);
  e.target.value = "";
});
$("combine-clear").addEventListener("click", () => {
  combineFiles = [];
  renderCombineList();
});

$("panel-combine").addEventListener("submit", (event) => {
  event.preventDefault();
  runTask("Combining files", async (signal) => {
    const csvs = combineFiles.filter((f) => /\.csv$/i.test(f.file.name));
    // Day files in date order first (oldest first), then any other files by name.
    csvs.sort((a, b) => {
      const da = (a.file.name.match(DAY_FILE) || [])[1];
      const db = (b.file.name.match(DAY_FILE) || [])[1];
      if (da && db) return da.localeCompare(db) || a.path.localeCompare(b.path);
      if (da || db) return da ? -1 : 1;
      return a.path.localeCompare(b.path);
    });
    const seen = new Set();
    const rows = [];
    const days = new Set();
    let duplicates = 0;
    const problems = [];
    for (let i = 0; i < csvs.length; i++) {
      if (signal.aborted) throw new DOMException("Stopped", "AbortError");
      const { path, file } = csvs[i];
      setProgress(`Reading ${path}`, i / csvs.length);
      try {
        const fileRows = postsFromCsv(await file.text());
        for (const r of fileRows) {
          if (seen.has(r.uri)) {
            duplicates++;
            continue;
          }
          seen.add(r.uri);
          rows.push(r);
        }
        const day = (file.name.match(DAY_FILE) || [])[1];
        if (day) days.add(day);
        log(`${path}: ${fmt(fileRows.length)} posts`);
      } catch (e) {
        problems.push(`${path}: ${e.message}`);
        log(`Skipped ${path}: ${e.message}`);
      }
    }

    // Folders from the Python script record their search in _search.json.
    const searches = new Map();
    for (const f of combineFiles.filter((x) => x.file.name === "_search.json")) {
      try {
        searches.set(f.path.replace(/\/?_search\.json$/, "") || "(folder)", JSON.stringify(JSON.parse(await f.file.text())));
      } catch {
        /* ignore unreadable settings */
      }
    }

    setProgress(`Done: ${fmt(rows.length)} posts from ${csvs.length - problems.length} file${csvs.length === 1 ? "" : "s"}.`, 1, "");
    const summary = [el("p", {}, el("strong", {}, `${fmt(rows.length)} posts`), ` from ${csvs.length - problems.length} file${csvs.length === 1 ? "" : "s"}` + (duplicates ? `, after removing ${fmt(duplicates)} duplicates.` : "."))];
    const dayList = [...days].sort();
    if (dayList.length) {
      summary.push(el("p", {}, `Day files cover ${dayList[0]} to ${dayList[dayList.length - 1]}.`));
      const missing = missingDays(dayList);
      if (missing.length) {
        summary.push(el("p", { class: "notice" }, `${missing.length} day${missing.length === 1 ? "" : "s"} in that span ${missing.length === 1 ? "has" : "have"} no file: ${missing.slice(0, 10).join(", ")}${missing.length > 10 ? `, and ${missing.length - 10} more` : ""}.`));
      }
    }
    if (new Set(searches.values()).size > 1) {
      summary.push(el("p", { class: "notice" }, "These folders were collected with different searches: ",
        el("ul", {}, [...searches].map(([folder, s]) => el("li", {}, `${folder}: ${s}`)))));
    }
    if (problems.length) {
      summary.push(el("div", { class: "notice error" }, `${problems.length} file${problems.length === 1 ? " was" : "s were"} skipped:`, el("ul", {}, problems.map((p) => el("li", {}, p)))));
    }
    const span = dayList.length ? `_${dayList[0]}_${dayList[dayList.length - 1]}` : "";
    showRows(rows, `bluesky_combined${span}`, summary);
  });
});

// ── saved collections ────────────────────────────────────────────────────────

function describeSettings(s) {
  const parts = [];
  if (s.lang) parts.push(`language ${s.lang}`);
  if (s.author) parts.push(`only @${s.author}`);
  parts.push(`days in ${s.tz}`);
  return parts.join(" · ");
}

async function renderCollections() {
  const container = $("collections");
  let list;
  try {
    list = await store.listCollections();
  } catch (e) {
    container.replaceChildren(el("p", { class: "notice" }, `Saved collections aren't available in this browser: ${e.message}`));
    return;
  }
  if (!list.length) {
    container.replaceChildren(el("p", { class: "empty" }, "None yet. Choose “Every post between two dates” when searching to start one."));
    return;
  }
  container.replaceChildren(...list.map(collectionCard));
  setBusy(!!running);
}

function collectionCard(c) {
  const days = Object.keys(c.dayCounts).sort();
  const total = days.reduce((n, d) => n + c.dayCounts[d], 0);
  const low = new Set(lowDays(c.dayCounts).map((l) => l.day));
  const missing = missingDays(days);
  const base = `bluesky_${slug(c.settings.query)}_${days[0] || ""}_${days[days.length - 1] || ""}`;

  const dayRows = days.map((d) =>
    el("tr", {},
      el("td", {}, d),
      el("td", { class: low.has(d) && days.length > 2 ? "low" : "" }, fmt(c.dayCounts[d])),
      el("td", {}, el("button", {
        type: "button", class: "small",
        title: "Delete this day so the next run collects it again",
        onclick: async () => {
          if (!confirm(`Delete the ${fmt(c.dayCounts[d])} saved posts for ${d}? Run the same search again to collect the day afresh.`)) return;
          await store.deleteDay(c.id, d);
          renderCollections();
        },
      }, "Redo"))
    )
  );

  return el("div", { class: "collection" },
    el("h3", {}, c.settings.query),
    el("p", { class: "meta" },
      describeSettings(c.settings), el("br"),
      days.length ? `${fmt(total)} posts · ${fmt(days.length)} day${days.length === 1 ? "" : "s"} saved, ${days[0]} to ${days[days.length - 1]}` : "No days saved yet",
      missing.length ? ` · ${missing.length} day${missing.length === 1 ? "" : "s"} missing in between` : ""
    ),
    el("div", { class: "buttons" },
      el("button", { type: "button", class: "primary small", disabled: !days.length, onclick: async () => {
        download(csvParts(await collectGroups(rowGroupsFor(c.id))), `${base}.csv`, "text/csv;charset=utf-8");
      } }, "Download CSV"),
      el("button", { type: "button", class: "small", disabled: !days.length, onclick: async () => {
        download(jsonParts(await collectGroups(rowGroupsFor(c.id))), `${base}.json`, "application/json");
      } }, "Download JSON"),
      el("button", { type: "button", class: "small", disabled: !days.length, onclick: async () => {
        await showCollection(c.id);
        $("results-card").scrollIntoView({ behavior: "smooth", block: "start" });
      } }, "Preview"),
      el("button", { type: "button", class: "small", onclick: () => continueCollection(c) }, "Collect more days"),
      el("button", { type: "button", class: "small danger", onclick: async () => {
        if (!confirm(`Delete the saved collection “${c.settings.query}” (${fmt(total)} posts) from this browser? Download it first if you need it.`)) return;
        await store.deleteCollection(c.id);
        renderCollections();
      } }, "Delete")
    ),
    days.length ? el("details", {},
      el("summary", {}, "Posts per day"),
      el("div", { class: "days-table" }, el("table", {}, el("tr", {}, el("th", {}, "Day"), el("th", {}, "Posts"), el("th", {}, "")), dayRows))
    ) : ""
  );
}

// Fill the search form with a collection's settings so the next run adds to it.
function continueCollection(c) {
  const s = c.settings;
  $("query").value = s.query;
  $("lang").value = s.lang || "";
  $("author").value = s.author || "";
  if (![...$("tz").options].some((o) => o.value === s.tz)) $("tz").append(el("option", { value: s.tz }, s.tz));
  $("tz").value = s.tz;
  setSearchMode("range");
  const days = Object.keys(c.dayCounts).sort();
  const missing = missingDays(days);
  if (missing.length) {
    $("range-start").value = missing[0];
    $("range-end").value = missing[missing.length - 1];
  } else if (days.length) {
    $("range-start").value = addDays(days[days.length - 1], 1);
    $("range-end").value = today() > $("range-start").value ? today() : $("range-start").value;
  }
  rememberForm();
  selectTab($("tab-search"));
  $("panel-search").scrollIntoView({ behavior: "smooth", block: "start" });
  $("range-start").focus({ preventScroll: true });
}

// ── start ────────────────────────────────────────────────────────────────────

fillTimeZones();
restoreForm();
setSearchMode(searchMode());
showSignedIn();
renderCombineList();
renderCollections();

// Exposed for tests and the curious.
window.bskyScraper = { client, store, collectionId, rangeSettings, COLUMNS };
