# Bluesky Scraper

Collect public Bluesky posts using the [AT Protocol API](https://public.api.bsky.app). Supports three collection modes:

- **Keyword search** — full-text search with sorting, date filtering, and pagination
- **Full-day search** — every post matching a search on one calendar day, however many there are
- **Multi-day search** — every matching post over days or weeks, saved day by day and resumable
- **Replies** — flatten all replies to a given post up to a chosen depth
- **Quote posts** — collect every post that quote-embeds a given post

Results are returned as a pandas DataFrame and exported to CSV or JSON.

---

## No command line? Use it in your browser

**[mstanfill.github.io/BskyScraper](https://mstanfill.github.io/BskyScraper/)** does all of the above from a web page: sign in with an app password, fill in a form, and download a CSV or JSON file. Nothing to install, and it runs entirely in your browser: your sign-in and data go straight to Bluesky, with no server in between.

- **Search posts**: up to a set number, or every post between two dates. Date-range collections are saved in the browser day by day, so you can stop, close the tab, and resume later by running the same search.
- **Replies** and **quotes** of a post, from its link.
- **Combine files**: join CSVs from the page or folders of day files from the Python script into one file, removing duplicates.

Files from the page have the same columns as the script's, so you can mix them. The page's CSVs start with a byte-order mark so Excel shows emoji and accents correctly; read them in pandas with `encoding="utf-8-sig"` (the script's `combine` command already does).

The page lives in [`docs/`](docs/). It's plain HTML and JavaScript with no build step. To run it locally, serve the folder (`python -m http.server -d docs`) and open http://localhost:8000. Tests for its collection logic: `node --test docs/tests/scraper.test.mjs`.

---

## Keep collecting in a Google Sheet

The **[Bluesky Archiving Google Sheet](google-sheets/)** runs the same collection modes inside a Google Sheet, on a timer, in the style of [TAGS](http://tags.hawksey.info). It is the best option for **collecting prospectively, in real time**: start it before or as a conversation unfolds, and every scheduled run adds only new posts to an archive sheet, with summary and dashboard sheets and a log of each run.

- **Runs unattended** on Google's servers, so your computer doesn't need to be on.
- **Avoids rate limits**: each run requests only posts newer than the archive and stops as soon as it reaches them (with the default `latest` sort), so collection is spread over many small runs instead of one large burst. Logins are reused rather than repeated.

For complete *past* date ranges, use the script or the browser page instead. Setup takes about three minutes: paste [`google-sheets/Code.gs`](google-sheets/Code.gs) into a sheet's Apps Script editor. See its [README](google-sheets/README.md).

---

## Requirements

```
pip install requests pandas
```

Python 3.8+.

---

## Authentication

The `searchPosts` endpoint requires a Bluesky account (required since mid-2024). Replies and quote-post collection remain unauthenticated.

1. Create an **App Password** at [bsky.app/settings/app-passwords](https://bsky.app/settings/app-passwords) — use this, **not** your main password.
2. Set credentials via environment variables (recommended) or CLI flags.

```bash
export BSKY_HANDLE="yourhandle.bsky.social"
export BSKY_APP_PASSWORD="xxxx-xxxx-xxxx-xxxx"
```

---

## Usage

### As a command-line script

**Keyword search:**
```bash
python bluesky_scraper.py search "fan studies" --limit 200 --sort latest --out results.csv
python bluesky_scraper.py search '"digital humanities" AND pedagogy' --since 2024-01-01T00:00:00Z --lang en --out dh.csv
```

**Replies to a post:**
```bash
python bluesky_scraper.py replies "https://bsky.app/profile/handle.bsky.social/post/ABC123" --depth 3 --out replies.csv
```

**Quote posts:**
```bash
python bluesky_scraper.py quotes "https://bsky.app/profile/handle.bsky.social/post/ABC123" --limit 100 --out quotes.json
```

**Every matching post on one day:**
```bash
python bluesky_scraper.py search '"fan studies"' --day 2024-03-15 --out fan_studies_2024-03-15.csv
python bluesky_scraper.py search '"fan studies"' --day 2024-03-15 --tz America/New_York --lang en --out fs.csv
```

A single search can only page so deep, so `--day` walks backwards through the day: it fetches the newest posts, then searches again before the oldest post it received, until it reaches midnight. Duplicates are removed. `--day` ignores `--limit` and `--sort` and can't be combined with `--since` / `--until`. The day runs midnight to midnight in UTC unless you pass `--tz`.

**Every matching post over many days or weeks:**
```bash
python bluesky_scraper.py search '"fan studies"' --start 2024-03-01 --end 2024-04-30 --out-dir fs_days --out fs_all.csv
```

This runs the full-day collection for each day from `--start` to `--end` (both included), saving each finished day as `fs_days/YYYY-MM-DD.csv`. When it's done, it writes everything combined (duplicates removed) to `--out` and lists any days with unusually few posts. It's designed for long runs of tens or hundreds of thousands of posts:

- **Resumable.** Days that already have a file are skipped. If a run stops partway, run the same command again and it picks up at the first unfinished day. To redo a day, delete its file.
- **Stays logged in.** Bluesky logins expire after a couple of hours; the scraper renews them automatically instead of logging in again.
- **Respects rate limits.** It waits as long as Bluesky asks, retries server and network errors, and pauses `--delay` seconds (default 0.2) before each request.
- **One search per folder.** The query and filters are recorded in `--out-dir/_search.json`. Reusing a folder for a different search is refused rather than mixing results.

`--out-dir` defaults to `bluesky_<start>_<end>`. `--tz` sets which time zone's midnight starts each day.

**Collecting in several runs** (for example, going farther back each time): give every run the same `--out-dir`. Each run's `--out` file then holds every day saved in that folder so far, not just that run's dates.

**Combining folders you already have:** if earlier runs went to different folders, compile them all into one file:
```bash
python bluesky_scraper.py combine bluesky_2024-03-01_2024-03-31 bluesky_2024-02-01_2024-02-29 --out fs_all.csv
```
This reads every `YYYY-MM-DD.csv` in the folders, sorts oldest first, removes duplicate posts, reports the date span and any days missing inside it, and warns if the folders came from different searches. It needs no login.

### Query syntax (search)

| Syntax | Example |
|---|---|
| Quoted phrase | `"climate tech"` |
| Boolean | `solar AND wind NOT fossil` |
| From a user | `from:jack.bsky.social` |
| Hashtag | `#bluesky` |
| Language filter | pass `--lang en` |
| Date range | pass `--since` / `--until` (ISO-8601) |
| One full day | pass `--day YYYY-MM-DD` (optionally `--tz`) |
| Many days | pass `--start YYYY-MM-DD --end YYYY-MM-DD` (optionally `--out-dir`, `--tz`, `--delay`) |

### As a Python library

```python
from bluesky_scraper import authenticate, search_posts, search_day, search_range, combine_days, get_replies, get_quotes

authenticate("yourhandle.bsky.social", "your-app-password")

# Search
df = search_posts("fandom studies", limit=500, sort="latest")

# Every matching post on one day
df = search_day('"fan studies"', "2024-03-15", tz="America/New_York")

# Every matching post over many days (one file per day in out_dir; rerun to resume)
df = search_range('"fan studies"', "2024-03-01", "2024-04-30", out_dir="fs_days")

# Compile day files from several runs/folders into one file
df = combine_days(["fs_days", "fs_days_older"], out="fs_all.csv")

# Replies
df = get_replies("https://bsky.app/profile/handle.bsky.social/post/ABC123", depth=2)

# Quotes
df = get_quotes("https://bsky.app/profile/handle.bsky.social/post/ABC123", limit=200)

# Export
df.to_csv("results.csv", index=False)
df.to_json("results.json", orient="records", indent=2, force_ascii=False)
```

---

## Output columns

| Column | Description |
|---|---|
| `uri` | AT Protocol URI of the post |
| `cid` | Content ID |
| `web_url` | `bsky.app` link to the post |
| `author_did` | Author's decentralised identifier |
| `author_handle` | Author's handle |
| `author_display_name` | Author's display name |
| `text` | Post text |
| `created_at` | Post creation timestamp (ISO-8601) |
| `indexed_at` | When the AppView indexed the post |
| `like_count` | Number of likes |
| `repost_count` | Number of reposts |
| `reply_count` | Number of replies |
| `quote_count` | Number of quote posts |
| `langs` | Comma-separated language codes |

---

## Notebook

`bluesky_scraper.ipynb` provides the same functionality in an interactive Jupyter environment with inline output previews and an analysis section (post volume over time, top posts by engagement, most active authors).

---

## Rate limits & ethics

- The scraper waits out 429 responses for as long as Bluesky asks (`Retry-After` / `ratelimit-reset`), retries server errors, and renews expired logins.
- Search only returns what Bluesky's search index holds: deleted posts, posts from deleted or suspended accounts, and some moderated content won't appear.
- Collect only what you need. Be a good citizen of the AT Protocol network.
- Data collected is public, but consider your IRB/ethics requirements before publishing datasets containing usernames or post content.

---

## License

MIT
