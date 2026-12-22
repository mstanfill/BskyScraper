# Bluesky Archiving Google Sheet

A recurring Bluesky collection tool that lives in a Google Sheet. It ports the
[Python scraper](../README.md) in this repository to Google Apps Script and packages it the way
[TAGS](http://tags.hawksey.info) does: a settings sheet, an archive that grows every time it runs,
summary/dashboard sheets, and a menu to run once or on a timer.

Everything is in one file, [`Code.gs`](Code.gs).

## When to use it

The Bluesky Archiving Google Sheet is built for **prospective, real-time collection**: start it before or as a conversation
happens, and it keeps archiving new posts as they appear, for days, weeks or months.

- **Runs on its own.** The schedule runs on Google's servers, so your computer doesn't need to be
  on and nothing needs restarting.
- **Stays clear of rate limits.** Each run asks only for posts newer than the ones already in
  the Archive and stops paging as soon as it reaches them (with the default `latest` sort). Collection is spread over many small
  runs instead of one large burst, so each run makes only a few requests. Logins are reused and
  renewed rather than repeated (Bluesky limits logins much more strictly than searches), and if
  Bluesky does ask it to slow down, it waits and retries.
- **Leaves a record.** The Log sheet shows every run, so gaps or errors in a long collection are
  documented.

It is **not** the right tool for filling in a past date range completely: each run is capped, and
Bluesky's search only pages so far back. For historical collection, use the Python scraper's
`--start` / `--end` or the [browser version](https://mstanfill.github.io/BskyScraper/).

## Install (about 3 minutes)

1. Create a new Google Sheet.
2. **Extensions > Apps Script**. Delete the starter code and paste in all of [`Code.gs`](Code.gs)
   (open it on GitHub and use the **Copy raw file** button). Save.
3. Back in the sheet, reload the page. A **Bluesky Archiving Google Sheet** menu appears (the sheets build themselves
   on first open; if not, use **Bluesky Archiving Google Sheet > Build / repair sheets**). Google will ask you to
   authorise the script the first time you use a menu item.
4. **Bluesky Archiving Google Sheet > Setup Bluesky access**: enter your handle and an
   [app password](https://bsky.app/settings/app-passwords) (never your main password).
   Only needed for *search* mode. Credentials are stored in your private Apps Script user
   properties, so people you share the sheet with cannot see them.
5. On **Readme/Settings**, choose a mode and enter a query or post URL.
6. **Bluesky Archiving Google Sheet > Run now!** for a one-off collection, or
   **Bluesky Archiving Google Sheet > Update archive automatically** (every 15 min / hour / 6 hours / day).

One sheet = one collection. For another query, use **File > Make a copy**, then run Setup and
the schedule again in the copy (credentials and triggers don't copy over).

### Updating an existing sheet

Open **Extensions > Apps Script**, replace all the code with the current [`Code.gs`](Code.gs), save,
and reload the sheet. Then choose **Bluesky Archiving Google Sheet > Build / repair sheets**. This
rewrites the Summary, Dashboard and stats formulas and resets bold text in the Archive and Log.
Your settings, archived posts, log, credentials and schedule are kept.

## Modes

| Mode    | Input                                                 | API endpoint                  | Login? |
|---------|-------------------------------------------------------|-------------------------------|--------|
| search  | query (`"phrase"`, AND/OR/NOT, `#tag`, `from:handle`) | `app.bsky.feed.searchPosts`   | yes    |
| replies | bsky.app post URL or `at://` URI                      | `app.bsky.feed.getPostThread` | no     |
| quotes  | bsky.app post URL or `at://` URI                      | `app.bsky.feed.getQuotes`     | no     |

Bluesky documents its search syntax as unspecified, so check that `AND` / `OR` / `NOT` behave as
expected with a quick test before relying on them for a long collection.

## How recurring collection works

Each run reads the URIs already in **Archive**, fetches newest-first, stops paging once it reaches
posts it has already archived (search with `latest` sort, and quotes), and inserts only new posts
at the top of the Archive. Every run is recorded on the **Log** sheet, so gaps or errors in a
long-running collection are documented.

## Sheets

- **Readme/Settings**: settings, plus stats (posts, unique authors, first/last post, last run, schedule).
- **Archive**: the scraper's 14 columns (`uri` … `langs`) plus `reply_parent_uri`, `reply_root_uri`,
  `quoted_uri`, `hashtags`, `mentions`, `links`, `has_media`, `author_followers` (filled only when
  the follower filter is on), `collected_at`, `collection_mode`. Times display in the
  spreadsheet's time zone (File > Settings).
- **Summary**: top authors, top posts by likes, top hashtags (live formulas).
- **Dashboard**: posts-per-day chart and language breakdown.
- **Log**: one row per run.

## Differences from TAGS and the Python scraper

- Engagement counts are a snapshot at first collection; they are not refreshed later.
- The "Minimum follower count" filter (TAGS' follower filter) needs extra profile lookups, 25 authors per call.
- Each run is capped by "Max new posts per run" and by Apps Script's 6-minute limit
  (the script stops paging at ~4.5 min and picks up on the next run).
- A Google Sheet holds 10 million cells, roughly 400,000 posts at 24 columns. For bigger
  collections, export the Archive to CSV periodically or use the [Python scraper](../README.md).
- It collects going forward from when you start (see [When to use it](#when-to-use-it)).
- If the Log shows runs hitting the per-run cap, schedule more frequent runs so nothing slips past.
  Choose a schedule where one interval's new posts fit comfortably under "Max new posts per run":
  for example, every 15 minutes for a busy hashtag during a live event, daily for a quiet query.

## Ethics

Data collected is public, but consider IRB/ethics requirements before publishing datasets
containing handles or post text.

License: MIT.
