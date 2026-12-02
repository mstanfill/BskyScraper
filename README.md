# Bluesky Scraper

Collect public Bluesky posts using the [AT Protocol API](https://public.api.bsky.app). Supports three collection modes:

- **Keyword search** — full-text search with sorting, date filtering, and pagination
- **Full-day search** — every post matching a search on one calendar day, however many there are
- **Replies** — flatten all replies to a given post up to a chosen depth
- **Quote posts** — collect every post that quote-embeds a given post

Results are returned as a pandas DataFrame and exported to CSV or JSON.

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

### As a Python library

```python
from bluesky_scraper import authenticate, search_posts, search_day, get_replies, get_quotes

authenticate("yourhandle.bsky.social", "your-app-password")

# Search
df = search_posts("fandom studies", limit=500, sort="latest")

# Every matching post on one day
df = search_day('"fan studies"', "2024-03-15", tz="America/New_York")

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

- The scraper respects `Retry-After` headers on 429 responses.
- Collect only what you need. Be a good citizen of the AT Protocol network.
- Data collected is public, but consider your IRB/ethics requirements before publishing datasets containing usernames or post content.

---

## License

MIT
