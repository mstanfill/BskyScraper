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
- get_replies    : flatten all replies to a given post up to a chosen depth
- get_quotes     : collect every post that quote-embeds a given post

Results are returned as a pandas DataFrame and can be exported to CSV or JSON.

Usage examples
--------------
    # Search
    python bluesky_scraper.py search "fan studies" --limit 200 --sort latest --out results.csv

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


# ── authentication ────────────────────────────────────────────────────────────

def authenticate(handle: str, app_password: str) -> None:
    """
    Authenticate with Bluesky and set the session Authorization header.
    Updates SESSION_PDS to the user's actual PDS endpoint.
    """
    global SESSION_PDS, AUTHED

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
        AUTHED = True
        print(f"✓ Authenticated as {handle}")
        print(f"  Routing authenticated requests via: {SESSION_PDS}")
    else:
        print("⚠ Login succeeded but no token returned. Check credentials.")


# ── helpers ───────────────────────────────────────────────────────────────────

def _get(endpoint: str, params: dict, retries: int = 3, force_public: bool = False) -> dict:
    """
    GET from the AT Protocol.
    - Unauthenticated endpoints always use PUBLIC_PDS.
    - Authenticated app.bsky.* calls route through the user's PDS so it can
      proxy them to the AppView with a valid service JWT.
    """
    if AUTHED and not force_public and endpoint.startswith("app.bsky."):
        base = SESSION_PDS
    else:
        base = PUBLIC_PDS
    url = f"{base}/xrpc/{endpoint}"
    for attempt in range(retries):
        try:
            r = SESSION.get(url, params=params, timeout=15)
            if r.status_code == 429:
                wait = int(r.headers.get("Retry-After", 5))
                print(f"  Rate limited — waiting {wait}s…")
                time.sleep(wait)
                continue
            if r.status_code in (401, 403):
                raise PermissionError(
                    f"{r.status_code} on {endpoint}. "
                    "Set BSKY_HANDLE and BSKY_APP_PASSWORD (or use --handle / --password)."
                )
            r.raise_for_status()
            return r.json()
        except requests.RequestException:
            if attempt == retries - 1:
                raise
            time.sleep(2 ** attempt)
    return {}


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

    return p


def main() -> None:
    args = _build_parser().parse_args()

    if args.handle and args.password:
        authenticate(args.handle, args.password)
    else:
        print("ℹ No credentials — replies and quotes will work; search will return 403.")

    if args.mode == "search":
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
