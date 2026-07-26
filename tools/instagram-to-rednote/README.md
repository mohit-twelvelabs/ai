# instagram-to-rednote (`ig2xhs`)

Mirror your own Instagram posts — media plus captions — to RedNote / Xiaohongshu
(小红书).

Built for a one-time back-catalogue migration and for keeping the two accounts in
sync afterwards. It is resumable, it never publishes the same post twice, and it
will show you exactly what it is about to post before it posts anything.

> This tool is for mirroring **your own** content between **your own** accounts.

## What it does

```
Instagram                     transform                    Xiaohongshu
─────────                     ─────────                    ───────────
data export ZIP  ─┐                                    ┌─ image note (1-18 images)
                  ├─→ posts ─→ title (≤20 chars)  ─────┤
Graph API       ─┘             body  (≤1000 chars)      └─ video note (1 video)
                               topics (from hashtags)
                               media (download, convert)
```

Concretely, per post it: picks the caption out of whichever field the export put
it in, repairs the mojibake Meta's exporter produces, splits the caption into a
title and a body that fit Xiaohongshu's limits, turns Instagram hashtags into
Xiaohongshu topics, resolves and format-converts the media, then drives the
creator studio to publish it — pacing itself and recording progress as it goes.

## Setup

```bash
cd tools/instagram-to-rednote
pnpm install
npx playwright install chromium   # only needed for the publish step
cp .env.example .env              # optional
```

Requires Node 22+. `sharp` is optional — it is only used to convert formats
Xiaohongshu rejects (HEIC from iPhone, oversized images).

## Getting your Instagram posts

**Option A — data export (recommended).** Works for every account including
personal ones, and it is the only way to reach your full back catalogue.

In Instagram: Settings → Accounts Center → Your information and permissions →
Download your information. Request **JSON** (not HTML), all your posts, media
quality high. Meta emails a ZIP within a few hours.

```bash
pnpm ig2xhs unpack --zip ~/Downloads/instagram-export.zip
```

**Option B — Graph API.** Business/Creator accounts only, and it returns only
what is currently live on the account. Put a long-lived token in `.env` as
`IG_ACCESS_TOKEN` and pass `--token` or leave it to the environment.

## Usage

The flow is deliberately staged: look, then draft, then publish.

```bash
# 1. See what was found
pnpm ig2xhs fetch --export .ig2xhs/unpacked-export

# 2. Build every note and write it to .ig2xhs/drafts — no browser, no upload
pnpm ig2xhs plan --export .ig2xhs/unpacked-export

# 3. Log in to Xiaohongshu once (QR scan). The session is saved.
pnpm ig2xhs login

# 4. Push the first few as Xiaohongshu drafts and check them in the app
pnpm ig2xhs publish --export .ig2xhs/unpacked-export --draft --limit 5

# 5. Publish for real, oldest first, slowly
pnpm ig2xhs publish --export .ig2xhs/unpacked-export --delay 180

# Anytime
pnpm ig2xhs status     # what is published, pending, failed
pnpm ig2xhs retry      # reset failed posts to pending
pnpm ig2xhs doctor     # is the session still good? are selectors matching?
```

Run `pnpm ig2xhs --help` for the full flag list.

### Recommended first run

```bash
pnpm ig2xhs plan --export .ig2xhs/unpacked-export
pnpm ig2xhs publish --export .ig2xhs/unpacked-export --draft --limit 3
```

Then open Xiaohongshu, look at the three drafts, and adjust `--footer`,
`--topics`, `--carousel`, or `--translate` before doing the rest.

## How captions are mapped

An Instagram caption becomes three things:

| Instagram                     | Xiaohongshu                                          |
| ----------------------------- | ---------------------------------------------------- |
| First sentence of the caption | Title, truncated to 20 characters on a word boundary |
| Full caption                  | Body, truncated to 1000 characters                   |
| Trailing `#hashtag` block     | Topics, capped at 10, typed into the editor          |
| Inline `#hashtag`             | Word kept, `#` dropped, tag also added as a topic    |
| `@mention`                    | Name kept, `@` dropped (`--mentions` to change)      |

Character limits are counted the way Xiaohongshu counts them — per
user-perceived character, so a family emoji is 1, not 11. Truncation never
splits an emoji and never cuts a latin word in half if backing up to the
previous space keeps most of the budget. Topics are protected from truncation:
the body is trimmed around them, because they are what drives discovery.

`--translate` additionally rewrites the copy into Chinese and proposes Chinese
topics (needs `ANTHROPIC_API_KEY`). It is off by default because it changes your
words. Add `--keep-original` to keep the English underneath. If the API fails for
a post, that post keeps its original caption rather than failing the run.

## Media handling

- **Carousels** → an image note with up to 18 images.
- **Reels / videos** → a video note (one video per note).
- **Mixed carousels** cannot be represented; `--carousel` picks
  `images-first` (default), `video-first`, or `skip`.
- **HEIC and oversized images** are re-encoded to JPEG via `sharp`, with EXIF
  rotation applied — without that, iPhone portrait shots upload sideways.
- Anything that still will not fit is dropped from the note with a warning that
  names the file and the reason. A single bad file never fails a whole post.
- Graph API media URLs expire, so remote files are downloaded and cached by URL
  hash under `.ig2xhs/cache` before upload.

## Safety and resumability

The state file (`.ig2xhs/state.json`) records the outcome of every post and is
rewritten atomically after each one. This is what makes the tool safe to
re-run — a post marked `published` is never uploaded again, so an interrupted
run costs at most the post in flight.

Draft mode and dry runs are deliberately recorded as `pending`, not
`published`, so reviewing in draft mode does not cause the real run to skip
everything.

Publishing is paced: `--delay` (default 120s) plus `--jitter` (default up to
60s) between posts, `--max-per-run` to cap a session. A burst of uploads from
one session is the clearest possible automation signal, and pacing is the point.

## A note on the publish mechanism

Xiaohongshu has no open publishing API for ordinary creators — the documented one
on `open.xiaohongshu.com` is gated behind an approved partner account. So the
publisher drives the real creator studio in Chromium using your own QR-scanned
session.

That means two things. First, automating a creator account is a grey area under
Xiaohongshu's terms of service; this tool acts as you, at human pace, on your own
account, but the account risk is yours. Start with `--draft`. Second, the creator
studio is a private SPA with hashed class names that changes without notice.

When it changes, you do not need to patch the code:

```bash
pnpm ig2xhs doctor                              # check session and selectors
pnpm ig2xhs publish --selectors ./selectors.json  # override selectors
```

`selectors.json` takes the same keys as `src/targets/selectors.ts`; your entries
are tried first, the built-in ones remain as fallbacks. Failures also save a
full-page screenshot to `.ig2xhs/artifacts/` so you can see what the page
actually looked like.

If the machine running the mirror has no display for a QR scan, log in on
another machine and import the cookies:

```bash
pnpm ig2xhs login --cookies ./xhs-cookies.json
```

## Layout

```
src/
├── cli.ts                        commands and flag parsing
├── config.ts                     resolved run configuration, .env loading
├── limits.ts                     Xiaohongshu's limits, all overridable
├── pipeline.ts                   fetch → select → transform → publish → record
├── state.ts                      atomic, resumable publish ledger
├── transform.ts                  caption/media → note
├── translate.ts                  optional Chinese localisation
├── media.ts                      download, cache, format-convert
├── sources/
│   ├── instagram-export.ts       Meta data export reader
│   └── instagram-graph.ts        Graph API client, paged and retrying
├── targets/
│   ├── xhs-web.ts                creator studio publisher (Playwright)
│   ├── selectors.ts              selector candidates and overrides
│   └── dry-run.ts                writes notes to disk instead
└── util/
    ├── text.ts                   grapheme counting, mojibake repair, hashtags
    ├── zip.ts                    dependency-free streaming zip reader
    └── log.ts                    leveled logger
```

This directory is intentionally **not** a workspace package of the surrounding
TanStack AI monorepo — `tools/` is outside the root workspace globs, so Nx,
sherif, and knip never see it, and its own `pnpm-workspace.yaml` stops installs
here from reaching the monorepo.

## Tests

```bash
pnpm test              # 120 unit tests, ~2s
pnpm test:types        # tsc --noEmit
pnpm test:integration  # 4 browser tests, ~2.5min (needs chromium)
```

The unit suite covers caption/title/body transformation and every limit,
grapheme-safe truncation, Meta mojibake repair, hashtag splitting, both export
layouts, Graph API paging and retry/auth behaviour, the zip reader against real
archive bytes, state durability and idempotency, pipeline filtering and failure
isolation, and translation fallbacks.

The integration suite drives the real Playwright publisher against a local
fixture page that mimics the creator studio's DOM — the same visible labels,
hidden file input, Quill-style contenteditable, `#` topic dropdown, and success
marker. It covers tab selection, upload waiting, typing, topic binding, draft
versus publish, and the error path when the page isn't the creator studio. It
cannot catch Xiaohongshu changing its markup — nothing local can, which is what
`doctor`, `--selectors`, and `--draft` are for — but it does cover the flow
logic. It is what caught topic binding silently dropping every tag after the
first.
