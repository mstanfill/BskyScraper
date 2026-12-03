"""
bluesky_scraper.py
==================
Collect public Bluesky posts using the AT Protocol API (https://public.api.bsky.app).

Authentication required for search. The searchPosts endpoint requires a Bluesky
account. Replies and quote-post collection remain unauthenticated. Use an App Password
(Settings → Privacy → App Passwords) — never your main password.

Three collection modes
----------------------
- search_posts   : full-text search with sorting and pagination
- search_day     : every post matching a search on one calendar day
- search_range   : every matching post over many days, saved day by day (resumable)
- combine_days   : compile saved day files from one or more folders into one file
- get_replies    : flatten all replies to a given post up to a chosen depth
- get_quotes     : collect every post that quote-embeds a given post

Results are returned as a pandas DataFrame and can be exported to CSV or JSON.

Usage examples
--------------
    # Search
    python bluesky_scraper.py search "fan studies" --limit 200 --sort latest --out results.csv

    # Every matching post on one day (UTC, or pass --tz)
    python bluesky_scraper.py search "fan studies" --day 2024-03-15 --out 2024-03-15.csv

    # Every matching post over many days; one file per day in --out-dir, resumable
    python bluesky_scraper.py search "fan studies" --start 2024-03-01 --end 2024-04-30 --out-dir fs_days --out fs_all.csv

    # Compile saved day files from one or more folders into one file
    python bluesky_scraper.py combine fs_days older_fs_days --out fs_all.csv

    # Replies
    python bluesky_scraper.py replies "https://bsky.app/profile/handle.bsky.social/post/ABC123" --depth 3 --out replies.csv

    # Quotes
    python bluesky_scraper.py quotes "https://bsky.app/profile/handle.bsky.social/post/ABC123" --limit 100 --out quotes.csv

Credentials
-----------
Set via environment variables (recommended) or --handle / --password CLI flags:

    export BSKY_HANDLE="yourhandle.bsky.social"
    export BSKY_APP_PASSWORD="xxxx-xxxx-xxxx-xxxx"
"""

import argparse
import json
import os
import re
import time
from typing import Optional

import pandas as pd
import requests

# ── base URLs ────────────────────────────────────────────────────────────────
PUBLIC_PDS = "https://public.api.bsky.app"
SESSION_PDS = "https://bsky.social"  # overridden to user's actual PDS after login

SESSION = requests.Session()
SESSION.headers.update({"Accept": "application/json"})
AUTHED = False
REFRESH_JWT = ""      # used to renew the login during long runs
REQUEST_DELAY = 0.0   # seconds to wait before each request (search_range sets this)
REQUEST_COUNT = 0     # requests sent so far (for progress reports)


# ── authentication ────────────────────────────────────────────────────────────

def authenticate(handle: str, app_password: str) -> None:
    """
    Authenticate with Bluesky and set the session Authorization header.
    Updates SESSION_PDS to the user's actual PDS endpoint.
    """
    global SESSION_PDS, AUTHED, REFRESH_JWT

    resp = requests.post(
        "https://bsky.social/xrpc/com.atproto.server.createSession",
        json={"identifier": handle, "password": app_password},
        timeout=15,
    )
    resp.raise_for_status()
    data = resp.json()
    token = data.get("accessJwt", "")
    pds_url = (
        data.get("didDoc", {})
        .get("service", [{}])[0]
        .get("serviceEndpoint", "https://bsky.social")
    )
    if token:
        SESSION.headers["Authorization"] = f"Bearer {token}"
        SESSION_PDS = pds_url.rstrip("/")
        REFRESH_JWT = data.get("refreshJwt", "")
        AUTHED = True
        print(f"✓ Authenticated as {handle}")
        print(f"  Routing authenticated requests via: {SESSION_PDS}")
    else:
        print("⚠ Login succeeded but no token returned. Check credentials.")


# ── helpers ───────────────────────────────────────────────────────────────────

def _refresh_session() -> None:
    """
    Swap the refresh token for a new access token. Access tokens only last a
    couple of hours, so long collections need this; it avoids logging in again
    (logins are rate-limited much more strictly than searches).
    """
    global REFRESH_JWT
    if not REFRESH_JWT:
        raise PermissionError("Bluesky login expired and no refresh token is available — log in again.")
    r = requests.post(
        f"{SESSION_PDS}/xrpc/com.atproto.server.refreshSession",
        headers={"Authorization": f"Bearer {REFRESH_JWT}"},
        timeout=15,
    )
    if r.status_code != 200:
        raise PermissionError(f"Could not renew the Bluesky login ({r.status_code}): {r.text[:200]}")
    data = r.json()
    SESSION.headers["Authorization"] = f"Bearer {data['accessJwt']}"
    REFRESH_JWT = data.get("refreshJwt", REFRESH_JWT)
    print("  ↻ Renewed Bluesky login")


def _token_expired(r: requests.Response) -> bool:
    """True if the response says the access token has expired or is invalid."""
    if r.status_code == 401:
        return True
    if r.status_code == 400:
        try:
            return r.json().get("error") in ("ExpiredToken", "InvalidToken")
        except ValueError:
            return False
    return False


def _rate_limit_wait(r: requests.Response) -> float:
    """Seconds to wait after a 429, from Retry-After or Bluesky's ratelimit-reset header."""
    if r.headers.get("Retry-After", "").isdigit():
        return max(1, int(r.headers["Retry-After"]))
    reset = r.headers.get("ratelimit-reset", "")
    if reset.isdigit():
        return min(max(1, int(reset) - time.time() + 1), 900)
    return 30


def _get(endpoint: str, params: dict, retries: int = 5, force_public: bool = False) -> dict:
    """
    GET from the AT Protocol.
    - Unauthenticated endpoints always use PUBLIC_PDS.
    - Authenticated app.bsky.* calls route through the user's PDS so it can
      proxy them to the AppView with a valid service JWT.
    - Waits out rate limits (429) for as long as the server asks, renews an
      expired login once, and retries network errors and 5xx responses with
      exponential backoff. Waits REQUEST_DELAY seconds before every request.
    """
    if AUTHED and not force_public and endpoint.startswith("app.bsky."):
        base = SESSION_PDS
    else:
        base = PUBLIC_PDS
    url = f"{base}/xrpc/{endpoint}"
    global REQUEST_COUNT
    failures, refreshed = 0, False
    while True:
        if REQUEST_DELAY:
            time.sleep(REQUEST_DELAY)
        REQUEST_COUNT += 1
        try:
            r = SESSION.get(url, params=params, timeout=30)
        except requests.RequestException as e:
            failures += 1
            if failures >= retries:
                raise
            print(f"  Network problem ({type(e).__name__}) — retrying in {2 ** failures}s…")
            time.sleep(2 ** failures)
            continue
        if r.status_code == 429:
            wait = _rate_limit_wait(r)
            print(f"  Rate limited — waiting {wait:.0f}s…")
            time.sleep(wait)
            continue
        if AUTHED and not refreshed and _token_expired(r):
            _refresh_session()
            refreshed = True
            continue
        if r.status_code in (401, 403):
            raise PermissionError(
                f"{r.status_code} on {endpoint}. "
                "Set BSKY_HANDLE and BSKY_APP_PASSWORD (or use --handle / --password)."
            )
        if r.status_code >= 500:
            failures += 1
            if failures >= retries:
                r.raise_for_status()
            print(f"  Bluesky server error {r.status_code} — retrying in {2 ** failures}s…")
            time.sleep(2 ** failures)
            continue
        r.raise_for_status()
        return r.json()


def resolve_handle(handle: str) -> str:
    """Resolve a Bluesky handle to a DID."""
    return _get(
        "com.atproto.identity.resolveHandle",
        {"handle": handle},
        force_public=True,
    )["did"]


def url_to_at_uri(input_str: str) -> str:
    """Accept a bsky.app URL or an at:// URI and return a normalised AT URI."""
    input_str = input_str.strip()
    if input_str.startswith("at://"):
        return input_str
    m = re.search(r"bsky\.app/profile/([^/]+)/post/([A-Za-z0-9]+)", input_str)
    if not m:
        raise ValueError("Provide a bsky.app URL or an at:// URI.")
    actor, rkey = m.group(1), m.group(2)
    did = actor if actor.startswith("did:") else resolve_handle(actor)
    return f"at://{did}/app.bsky.feed.post/{rkey}"


def _normalise_post(post: dict) -> dict:
    """Flatten a raw post object into a tidy record."""
    author = post.get("author", {})
    record = post.get("record") or post.get("value") or {}
    uri = post.get("uri", "")
    web_url = ""
    if uri.startswith("at://"):
        parts = uri[5:].split("/")
        if len(parts) == 3:
            web_url = f"https://bsky.app/profile/{parts[0]}/post/{parts[2]}"
    return {
        "uri":                 uri,
        "cid":                 post.get("cid", ""),
        "web_url":             web_url,
        "author_did":          author.get("did", ""),
        "author_handle":       author.get("handle", ""),
        "author_display_name": author.get("displayName", ""),
        "text":                record.get("text", ""),
        "created_at":          record.get("createdAt", ""),
        "indexed_at":          post.get("indexedAt", ""),
        "like_count":          post.get("likeCount", 0),
        "repost_count":        post.get("repostCount", 0),
        "reply_count":         post.get("replyCount", 0),
        "quote_count":         post.get("quoteCount", 0),
        "langs":               ",".join(record.get("langs") or []),
    }


# ── collection modes ──────────────────────────────────────────────────────────

def search_posts(
    query: str,
    limit: int = 100,
    sort: str = "latest",
    since: Optional[str] = None,
    until: Optional[str] = None,
    lang: Optional[str] = None,
    author: Optional[str] = None,
    verbose: bool = True,
) -> pd.DataFrame:
    """
    Full-text search over public Bluesky posts.

    Parameters
    ----------
    query  : Search string. Supports AND / OR / NOT, quoted phrases,
             #hashtag, from:handle, lang:en, etc.
    limit  : Maximum posts to return (paginates automatically).
    sort   : 'latest' (chronological) or 'top' (by engagement).
    since  : Earliest post timestamp (ISO-8601, e.g. '2024-01-01T00:00:00Z').
    until  : Latest post timestamp (ISO-8601).
    lang   : Filter by language code, e.g. 'en'.
    author : Filter to a specific author handle or DID.
    """
    collected, cursor = [], None
    while len(collected) < limit:
        params = {"q": query, "sort": sort, "limit": min(100, limit - len(collected))}
        if cursor: params["cursor"] = cursor
        if since:  params["since"]  = since
        if until:  params["until"]  = until
        if lang:   params["lang"]   = lang
        if author: params["author"] = author
        data  = _get("app.bsky.feed.searchPosts", params)
        batch = data.get("posts", [])
        collected.extend(batch)
        cursor = data.get("cursor")
        if verbose: print(f"  Fetched {len(collected)} posts…", end="\r")
        if not cursor or not batch: break
    if verbose: print(f"  Done — {len(collected)} posts collected.       ")
    return pd.DataFrame([_normalise_post(p) for p in collected[:limit]])


def _iso_ms(ts: pd.Timestamp) -> str:
    """Format a timestamp as UTC ISO-8601 with milliseconds, e.g. 2024-03-15T00:00:00.000Z."""
    return ts.tz_convert("UTC").strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def _post_times(post: dict) -> dict:
    """A post's candidate sort timestamps: createdAt, indexedAt and the earlier of the two."""
    record = post.get("record") or {}
    created = pd.to_datetime(record.get("createdAt"), utc=True, errors="coerce") if record.get("createdAt") else pd.NaT
    indexed = pd.to_datetime(post.get("indexedAt"), utc=True, errors="coerce") if post.get("indexedAt") else pd.NaT
    both = [t for t in (created, indexed) if not pd.isna(t)]
    return {"created": created, "indexed": indexed, "min": min(both) if both else pd.NaT}


def _sort_key(times: list) -> str:
    """
    Work out which timestamp the search results are ordered by, by checking
    which one runs newest-to-oldest down the list. Posts imported with old
    createdAt dates, or with clocks set wrong, make the choice matter.
    """
    best, best_score = "min", -1.0
    for key in ("min", "indexed", "created"):          # ties go to the first
        vals = [t[key] for t in times if not pd.isna(t[key])]
        pairs = len(vals) - 1
        if pairs < 1:
            continue
        score = sum(a >= b for a, b in zip(vals, vals[1:])) / pairs
        if score > best_score:
            best, best_score = key, score
    return best


def search_day(
    query: str,
    day: str,
    tz: str = "UTC",
    lang: Optional[str] = None,
    author: Optional[str] = None,
    chunk: int = 2000,
    verbose: bool = True,
) -> pd.DataFrame:
    """
    Collect every post matching `query` on one calendar day.

    The search API stops paginating after a certain depth, so a single query
    cannot return thousands of posts. This walks backwards through the day
    instead: fetch up to `chunk` posts newest-first, then search again with
    `until` set just past the oldest post received, until the start of the
    day is reached. Duplicates are removed by URI.

    Stops with an error (rather than running on silently) if the API returns
    posts outside the requested day, or if the walk stops making progress.

    Parameters
    ----------
    query  : Search string (same syntax as search_posts).
    day    : The day to collect, 'YYYY-MM-DD'.
    tz     : Time zone that defines the day's midnight-to-midnight window,
             e.g. 'UTC' (default) or 'America/New_York'.
    lang   : Filter by language code, e.g. 'en'.
    author : Filter to a specific author handle or DID.
    chunk  : Posts to page through before narrowing the window (default 2000).
    """
    start = pd.Timestamp(day).tz_localize(tz)
    end = start + pd.DateOffset(days=1)
    until = end
    step = pd.Timedelta(milliseconds=1)
    collected, seen = [], set()
    stalled = 0
    first_request, started = REQUEST_COUNT, time.time()

    if verbose:
        print(f"  {day}: searching {query!r} from {_iso_ms(start)} to {_iso_ms(end)}")

    while until > start:
        window, cursor, finished = [], None, False
        while len(window) < chunk:
            params = {"q": query, "sort": "latest", "limit": 100,
                      "since": _iso_ms(start), "until": _iso_ms(until)}
            if cursor: params["cursor"] = cursor
            if lang:   params["lang"]   = lang
            if author: params["author"] = author
            try:
                data = _get("app.bsky.feed.searchPosts", params)
            except requests.HTTPError:
                # Paging too deep can be refused; keep what this window has
                # and continue from its oldest post.
                if not window:
                    raise
                break
            batch = data.get("posts", [])
            window.extend(batch)
            cursor = data.get("cursor")
            if not cursor or not batch:
                # A first page that isn't full and has no next page holds
                # everything left in the day. (A paging limit can't be the
                # cause that early, so this is safe to trust.)
                finished = bool(batch) and not cursor and len(window) < params["limit"]
                break

        if not window:
            break

        new = [p for p in window if p.get("uri") not in seen]
        seen.update(p.get("uri") for p in new)
        collected.extend(new)

        times = [_post_times(p) for p in window]
        key = _sort_key(times)
        in_range = [t[key] for t in times if not pd.isna(t[key]) and start <= t[key] < until]
        if finished and in_range:
            break  # the rest of the day came back in one page
        if not in_range and not any(
            start <= t[k] < until for t in times for k in ("created", "indexed") if not pd.isna(t[k])
        ):
            sample = ", ".join(sorted({_iso_ms(t["min"]) for t in times[:3] if not pd.isna(t["min"])}))
            raise RuntimeError(
                f"Bluesky returned posts outside {_iso_ms(start)} – {_iso_ms(until)} "
                f"(e.g. {sample}), so the date filter isn't being applied. Stopping rather than "
                "collecting the wrong dates."
            )
        # Step 1 ms past the oldest post so posts sharing its timestamp are not
        # skipped (duplicates are dropped above). If that wouldn't move the
        # window back, step back 1 ms so the loop always makes progress.
        next_until = (min(in_range) + step) if in_range else until - step
        until = next_until if next_until < until else until - step

        stalled = 0 if new else stalled + 1
        if stalled >= 20:
            raise RuntimeError(
                f"No new posts in the last 20 searches for {day} (stuck near {_iso_ms(until)}). "
                "Stopping rather than looping; the saved days are kept."
            )
        if verbose:
            print(f"    {day}: {len(collected)} posts so far, now before {until.tz_convert(tz).strftime('%H:%M:%S')}")

    if verbose:
        print(f"  {day}: done, {len(collected)} posts "
              f"({REQUEST_COUNT - first_request} requests, {time.time() - started:.0f}s)")
    return pd.DataFrame([_normalise_post(p) for p in collected])


COLUMNS = [
    "uri", "cid", "web_url", "author_did", "author_handle", "author_display_name",
    "text", "created_at", "indexed_at", "like_count", "repost_count",
    "reply_count", "quote_count", "langs",
]
_COUNT_COLUMNS = ["like_count", "repost_count", "reply_count", "quote_count"]


def _read_day_file(path: str) -> pd.DataFrame:
    """Read a saved day file back with the same column types search_day produces."""
    # utf-8-sig also reads files saved by the web version, which start with a BOM for Excel.
    df = pd.read_csv(path, dtype=str, keep_default_na=False, encoding="utf-8-sig")
    for col in _COUNT_COLUMNS:
        if col in df:
            df[col] = pd.to_numeric(df[col], errors="coerce").fillna(0).astype(int)
    return df


def search_range(
    query: str,
    start: str,
    end: str,
    out_dir: str,
    tz: str = "UTC",
    lang: Optional[str] = None,
    author: Optional[str] = None,
    delay: float = 0.2,
    verbose: bool = True,
) -> pd.DataFrame:
    """
    Collect every post matching `query` from `start` to `end` (both inclusive),
    one day at a time, saving each day to `out_dir/YYYY-MM-DD.csv`.

    Built for long runs (weeks, hundreds of thousands of posts):
    - Resumable: days that already have a file are skipped, so after a crash
      or interruption, run the same call again to carry on.
    - Each day file is written only once that day is complete.
    - An expired login is renewed automatically; rate limits are waited out.
    - `delay` seconds are added before every request to stay well under limits.

    The query and filters are recorded in `out_dir/_search.json`; reusing the
    folder for a different search raises an error rather than mixing results.

    Returns all days combined (duplicates removed) and prints a per-day summary.
    """
    global REQUEST_DELAY
    days = [d.strftime("%Y-%m-%d") for d in pd.date_range(start, end, freq="D")]
    if not days:
        raise ValueError(f"end ({end}) is before start ({start}).")

    os.makedirs(out_dir, exist_ok=True)
    settings = {"query": query, "tz": tz, "lang": lang, "author": author}
    settings_path = os.path.join(out_dir, "_search.json")
    if os.path.exists(settings_path):
        with open(settings_path) as f:
            saved = json.load(f)
        if saved != settings:
            raise ValueError(
                f"{out_dir} holds results for a different search:\n  {saved}\n"
                f"Use a new folder for:\n  {settings}"
            )
    else:
        with open(settings_path, "w") as f:
            json.dump(settings, f, indent=2)

    counts = {}
    previous_delay, REQUEST_DELAY = REQUEST_DELAY, delay
    started = time.time()
    try:
        for i, day in enumerate(days, 1):
            path = os.path.join(out_dir, f"{day}.csv")
            if os.path.exists(path):
                counts[day] = len(_read_day_file(path))
                if verbose:
                    print(f"[{i}/{len(days)}] {day}: already saved ({counts[day]} posts), skipping")
                continue
            for attempt in range(3):
                try:
                    df = search_day(query, day, tz=tz, lang=lang, author=author, verbose=verbose)
                    break
                except requests.RequestException as e:
                    if attempt == 2:
                        raise
                    print(f"  ⚠ {day} failed ({e}); retrying the day in 60s…")
                    time.sleep(60)
            df = df.reindex(columns=COLUMNS)
            df.to_csv(path + ".part", index=False)
            os.replace(path + ".part", path)
            counts[day] = len(df)
            if verbose:
                mins = (time.time() - started) / 60
                print(f"[{i}/{len(days)}] {day}: {len(df)} posts  ({sum(counts.values())} total, {mins:.0f} min)")
    except BaseException:
        print(f"\n✗ Stopped while collecting {day}. Completed days are saved in {out_dir}/ — "
              "run the same search again to resume.")
        raise
    finally:
        REQUEST_DELAY = previous_delay

    # Combine every day saved in this folder, including earlier runs over
    # other dates, so repeated runs build one growing dataset.
    combined = combine_days(out_dir, verbose=False)

    if verbose:
        per_day = pd.Series(counts)
        median = per_day.median()
        print(f"\n✓ {sum(counts.values())} posts over {len(days)} days this run "
              f"(per day: min {per_day.min()}, median {median:.0f}, max {per_day.max()})")
        low = per_day[per_day < 0.1 * median] if median else per_day.iloc[0:0]
        if len(low):
            print("  Days with under 10% of the median — worth checking:")
            for d, n in low.items():
                print(f"    {d}: {n} posts")
        earlier = [n for n in os.listdir(out_dir)
                   if _DAY_FILE.match(n) and n[:-4] not in set(days)]
        if earlier:
            print(f"  With {len(earlier)} more day(s) from earlier runs in {out_dir}/, "
                  f"the combined result has {len(combined)} posts.")
    return combined


_DAY_FILE = re.compile(r"^(\d{4}-\d{2}-\d{2})\.csv$")


def combine_days(folders, out: Optional[str] = None, verbose: bool = True) -> pd.DataFrame:
    """
    Combine every saved day file (YYYY-MM-DD.csv) from one or more
    search_range folders into a single DataFrame, oldest day first, with
    duplicate posts removed. Use it to compile several runs that went
    farther and farther back, whichever folders they were saved in.

    Parameters
    ----------
    folders : A folder path, or a list of folder paths.
    out     : Optional file to save the result to (.csv or .json).

    Prints the date span covered and any days missing inside it. Warns if
    the folders were collected with different searches.
    """
    if isinstance(folders, str):
        folders = [folders]
    files, searches = [], {}
    for folder in folders:
        if not os.path.isdir(folder):
            raise FileNotFoundError(f"No such folder: {folder}")
        for name in os.listdir(folder):
            m = _DAY_FILE.match(name)
            if m:
                files.append((m.group(1), os.path.join(folder, name)))
        settings_path = os.path.join(folder, "_search.json")
        if os.path.exists(settings_path):
            with open(settings_path) as f:
                searches[folder] = json.load(f)
    if not files:
        raise FileNotFoundError(f"No YYYY-MM-DD.csv day files found in: {', '.join(folders)}")

    if len({json.dumps(s, sort_keys=True) for s in searches.values()}) > 1:
        print("⚠ These folders were collected with different searches:")
        for folder, s in searches.items():
            print(f"    {folder}: {s}")

    files.sort()
    combined = pd.concat([_read_day_file(path) for _, path in files], ignore_index=True)
    combined = combined.reindex(columns=COLUMNS).drop_duplicates("uri", ignore_index=True)

    if verbose:
        days = sorted({d for d, _ in files})
        span = pd.date_range(days[0], days[-1], freq="D").strftime("%Y-%m-%d")
        missing = [d for d in span if d not in set(days)]
        print(f"✓ Combined {len(combined)} posts from {len(days)} days "
              f"({days[0]} to {days[-1]}) in {len(folders)} folder(s)")
        if missing:
            shown = ", ".join(missing[:10]) + (f" … and {len(missing) - 10} more" if len(missing) > 10 else "")
            print(f"  ⚠ {len(missing)} day(s) in that span have no file: {shown}")
    if out:
        save(combined, out)
    return combined


def get_replies(post: str, depth: int = 3, verbose: bool = True) -> pd.DataFrame:
    """
    Fetch replies to a post (and replies-to-replies up to `depth` levels).

    Parameters
    ----------
    post  : bsky.app URL or AT URI of the root post.
    depth : Reply levels to traverse (1 = direct replies only).
    """
    uri  = url_to_at_uri(post)
    data = _get("app.bsky.feed.getPostThread", {"uri": uri, "depth": depth, "parentHeight": 0})

    def flatten(node, d=0):
        posts = []
        if not node: return posts
        if d > 0 and node.get("post"): posts.append(node["post"])
        for reply in node.get("replies", []): posts.extend(flatten(reply, d + 1))
        return posts

    raw = flatten(data.get("thread", {}))
    if verbose: print(f"  Done — {len(raw)} replies collected.")
    return pd.DataFrame([_normalise_post(p) for p in raw])


def get_quotes(post: str, limit: int = 100, verbose: bool = True) -> pd.DataFrame:
    """
    Collect posts that quote-embed a given post.

    Parameters
    ----------
    post  : bsky.app URL or AT URI of the post being quoted.
    limit : Maximum number of quote posts to return.
    """
    uri = url_to_at_uri(post)
    collected, cursor = [], None
    while len(collected) < limit:
        params = {"uri": uri, "limit": min(100, limit - len(collected))}
        if cursor: params["cursor"] = cursor
        data  = _get("app.bsky.feed.getQuotes", params)
        batch = data.get("posts", [])
        collected.extend(batch)
        cursor = data.get("cursor")
        if verbose: print(f"  Fetched {len(collected)} quote posts…", end="\r")
        if not cursor or not batch: break
    if verbose: print(f"  Done — {len(collected)} quote posts collected.       ")
    return pd.DataFrame([_normalise_post(p) for p in collected[:limit]])


# ── export ────────────────────────────────────────────────────────────────────

def save(df: pd.DataFrame, path: str) -> None:
    """Save DataFrame to CSV or JSON based on file extension."""
    if path.endswith(".json"):
        df.to_json(path, orient="records", indent=2, force_ascii=False)
    else:
        df.to_csv(path, index=False)
    print(f"Saved → {path}  ({len(df)} rows)")


# ── CLI ───────────────────────────────────────────────────────────────────────

def _build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        description="Collect Bluesky posts via the AT Protocol API.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=__doc__,
    )
    p.add_argument("--handle",   default=os.environ.get("BSKY_HANDLE", ""),
                   help="Bluesky handle (or set BSKY_HANDLE env var)")
    p.add_argument("--password", default=os.environ.get("BSKY_APP_PASSWORD", ""),
                   help="App password (or set BSKY_APP_PASSWORD env var)")

    sub = p.add_subparsers(dest="mode", required=True)

    # search
    s = sub.add_parser("search", help="Full-text keyword search")
    s.add_argument("query")
    s.add_argument("--limit",  type=int, default=100)
    s.add_argument("--sort",   default="latest", choices=["latest", "top"])
    s.add_argument("--since",  default=None, help="ISO-8601 start date")
    s.add_argument("--until",  default=None, help="ISO-8601 end date")
    s.add_argument("--day",    default=None,
                   help="Collect every matching post on this day (YYYY-MM-DD); "
                        "ignores --limit, --sort, --since and --until")
    s.add_argument("--start",  default=None,
                   help="First day (YYYY-MM-DD) of a multi-day collection; use with --end")
    s.add_argument("--end",    default=None,
                   help="Last day (YYYY-MM-DD, inclusive) of a multi-day collection")
    s.add_argument("--out-dir", default=None,
                   help="Folder for the per-day files of --start/--end (default: bluesky_<start>_<end>)")
    s.add_argument("--delay",  type=float, default=0.2,
                   help="Seconds to pause before each request in --start/--end runs (default 0.2)")
    s.add_argument("--tz",     default="UTC",
                   help="Time zone defining the --day / --start / --end days, e.g. America/New_York (default UTC)")
    s.add_argument("--lang",   default=None)
    s.add_argument("--author", default=None)
    s.add_argument("--out",    default="bluesky_search.csv")

    # replies
    r = sub.add_parser("replies", help="Collect replies to a post")
    r.add_argument("post", help="bsky.app URL or at:// URI")
    r.add_argument("--depth", type=int, default=3)
    r.add_argument("--out",   default="bluesky_replies.csv")

    # quotes
    q = sub.add_parser("quotes", help="Collect quote posts for a post")
    q.add_argument("post", help="bsky.app URL or at:// URI")
    q.add_argument("--limit", type=int, default=100)
    q.add_argument("--out",   default="bluesky_quotes.csv")

    # combine
    c = sub.add_parser("combine", help="Compile saved day files from one or more folders into one file")
    c.add_argument("folders", nargs="+", help="Folders of YYYY-MM-DD.csv files from --start/--end runs")
    c.add_argument("--out",   default="bluesky_combined.csv")

    return p


def main() -> None:
    args = _build_parser().parse_args()

    if args.mode == "combine":
        combine_days(args.folders, out=args.out)
        return

    if args.handle and args.password:
        authenticate(args.handle, args.password)
    else:
        print("ℹ No credentials — replies and quotes will work; search will return 403.")

    if args.mode == "search" and (args.start or args.end):
        if not (args.start and args.end):
            raise SystemExit("--start and --end must be used together.")
        if args.day or args.since or args.until:
            raise SystemExit("--start/--end cannot be combined with --day, --since or --until.")
        df = search_range(
            query=args.query,
            start=args.start,
            end=args.end,
            out_dir=args.out_dir or f"bluesky_{args.start}_{args.end}",
            tz=args.tz,
            lang=args.lang,
            author=args.author,
            delay=args.delay,
        )
    elif args.mode == "search" and args.day:
        if args.since or args.until:
            raise SystemExit("--day cannot be combined with --since / --until.")
        df = search_day(
            query=args.query,
            day=args.day,
            tz=args.tz,
            lang=args.lang,
            author=args.author,
        )
    elif args.mode == "search":
        df = search_posts(
            query=args.query,
            limit=args.limit,
            sort=args.sort,
            since=args.since,
            until=args.until,
            lang=args.lang,
            author=args.author,
        )
    elif args.mode == "replies":
        df = get_replies(post=args.post, depth=args.depth)
    elif args.mode == "quotes":
        df = get_quotes(post=args.post, limit=args.limit)

    save(df, args.out)


if __name__ == "__main__":
    main()
