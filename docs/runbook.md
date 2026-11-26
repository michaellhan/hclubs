# Maintainer runbook

Everything a maintainer needs to rebuild, refresh and publish hclubs from a fresh checkout. The command reference is in `CLAUDE.md` §19; this page gives the order and the things that aren't in git.

## What lives outside git

| Path                                           | What                                                                                                                 | Back it up?                     |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| `data/pglite/`                                 | **The database**: every claim, source, merge, rejection and editorial decision. The site is built from it.           | **Yes, this is the only copy.** |
| `data/snapshots/`                              | Raw fetched pages (immutable evidence). Rebuildable only by re-crawling, and pages change.                           | Yes                             |
| `data/imports/soco.txt`                        | The owner's hand-saved copy of the College directory (ADR 0030). Never fetched; can't be re-created by the pipeline. | Yes, privately                  |
| `data/published-next-static/`                  | JS/CSS from recent publishes, re-uploaded so open tabs keep working (launch audit).                                  | No                              |
| `data/published/`, `data/state/`               | The last two published sites (for rollback), the last publish's summary, saved projections.                          | No                              |
| `data/backups/`                                | `scripts/backup.sh` output when no destination is given.                                                             | Copy it off this machine        |
| `.env`                                         | Contact email, form URLs, analytics code, API keys.                                                                  | Yes, privately (secrets)        |
| `data/reports/`, `data/exports/`, `data/logs/` | Generated output.                                                                                                    | No                              |

### Backup and restore

`scripts/backup.sh` backs up the database and the snapshot archive while the database runs (ADR 0039). It is free and makes no requests:

```bash
scripts/backup.sh                         # data/backups/<time>/db + data/backups/snapshots
scripts/backup.sh /Volumes/Backup/hclubs  # anywhere else, e.g. an external drive
```

- **Database:** one gzipped NDJSON file per table, plus `manifest.json` with row counts and SHA-256 checksums (`pnpm hci backup`).
- **Snapshots:** they are content-addressed, so only new files are copied. `pnpm hci snapshots verify` runs first and checks every file against its hash.
- **Not copied:** `.env` and `data/imports/soco.txt`. Keep those privately yourself.

To restore on another machine or into a fresh database:

1. Check out the repo and run `pnpm install`.
2. Run `pnpm db:start` with an empty `data/pglite/`, then `pnpm db:migrate`.
3. Run `pnpm hci restore <backup>/<time>/db`. It refuses a database that already has clubs and any file whose checksum differs.
4. Copy `<backup>/snapshots/` to `data/snapshots/` and run `pnpm hci snapshots verify`.

The round trip is tested (`packages/pipeline/test/backup.test.ts`).

## Working without spending money

`.env` holds real Anthropic and Brave keys, and some commands spend them. Since 2026-10-04 `.env` sets `HCI_PAID_APIS=off`, so every paid API is off by default: Anthropic and Brave providers refuse before any request. To spend on purpose, turn it on for one command (a shell variable wins over `.env`):

```bash
HCI_PAID_APIS=on pnpm hci enrich --llm --budget=2
```

With the switch off, cached LLM results still replay, cache misses fail cleanly, and search stages stop as if credit ran out. `scripts/refresh.sh` then skips its LLM steps (the run is free); `HCI_PAID_APIS=on scripts/refresh.sh` restores its `REFRESH_LLM_BUDGET`. `REFRESH_LLM_BUDGET=0` also makes a refresh free.

| Free (local or polite public fetches)                                                                      | May spend Brave credit                                        | May spend Anthropic credit                     |
| ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ---------------------------------------------- |
| `pnpm check`, `pnpm test`, builds, `privacy-scan`                                                          | `find-sites --search`, `find-sites --instagram`               | `enrich --llm` (budget `--budget`, default $1) |
| `stats`, `coverage`, `audit` (`--apply` too), `explain`, `queue`, `opportunities`, `snapshots search`      | `discover-web --search`                                       | `recruiting` without `--no-ai`                 |
| `enrich --offline` (stored pages only, no requests)                                                        | `press` with `--publisher=crimson` (the default includes it)  | `summarize`, `categorize` (not `--from-names`) |
| `link-graph` (`--fetch=N` fetches home pages politely)                                                     | `name-only --search-budget=N`, `recruiting --search-budget=N` |                                                |
| `lifecycle`, `curate`, `import-soco`, `categorize --from-names`                                            |                                                               |                                                |
| `enrich` without `--llm`, `press --publisher=independent,hpr`, `discover-web --outlinks` (polite crawling) |                                                               |                                                |

Every Brave command is capped by `--max-queries` (default 100); every Anthropic command by its `--budget`. Each attempt is reserved at its worst-case cost before it is sent, and unpriced models are refused.

### Improving sources for free

1. `pnpm hci link-graph --dry-run`: website and account leads from pages already stored; read `data/reports/link-candidates.md`, then run without `--dry-run` (add `--fetch=20` to check unstored home pages).
2. `pnpm hci enrich --club=<slugs>`: crawl newly attached sites (no `--llm`).
3. After an extractor change:
   1. Bump its version.
   2. Run `pnpm hci projection save`, then `pnpm hci enrich --offline`.
   3. Run `pnpm hci retract-unreproduced --extractor=… --version=… --field=…`.
   4. Run `pnpm hci resolve`, then `pnpm hci projection diff` and read `data/reports/projection-diff.md`.

   Every pass is recorded (`snapshot_extraction`), so a page where the new version finds nothing counts. A claim rejected only as "not reproduced" comes back by itself if a later version produces it again.

4. Name-only clubs: `pnpm hci name-only --diagnose` groups them by why they're name-only, with the next action for each.
5. An organization that ended: `pnpm hci lifecycle --candidates` lists leads from stored pages. Add a real one to `packages/pipeline/src/curated/lifecycle.ts` with a page and verbatim quotes, then run `pnpm hci lifecycle`. A rename of the same club is a merge.
6. `pnpm hci audit`, then `--apply` for the high-confidence fixes.
7. A website that isn't the club's (a national parent organization, another group): `pnpm hci reject-link <slug> <url> --reason="…"`. For a website, this also releases the site's pages and rejects every claim only they supported, so its description, accounts and forms leave the profile too. Read the projection diff afterwards.

Any change to trust, ownership or extraction can rewrite many displayed values. Run `pnpm hci resolve --diff` (or `projection save` / `projection diff` around any command) and read the list before publishing.

## Fresh setup without a backup

This rebuilds the index from public sources. Editorial decisions (merges, rejections, dismissals, accepted submissions) are **not** recoverable this way.

```bash
pnpm install
cp .env.example .env              # fill in CONTACT_EMAIL, NEXT_PUBLIC_SITE_URL, form URLs
pnpm db:start                     # keep running in its own terminal
pnpm db:migrate
pnpm db:seed --taxonomy-only      # categories only; never demo clubs in a real database
pnpm ingest:discover              # 13 source adapters, official Harvard pages first
pnpm hci import-soco data/imports/soco.txt   # only if you have the owner's saved copy
pnpm hci curate                   # the editor's club list (packages/pipeline/src/curated/list.ts)
pnpm ingest:find-sites            # add --search to spend Brave credit (capped by --max-queries)
pnpm ingest:enrich                # verify sites, crawl, extract; --llm --budget=N for the LLM pass
pnpm hci recruiting               # targeted recruiting pass
pnpm hci press                    # student-newspaper mentions
pnpm hci summarize --budget=2     # one-line summaries (Anthropic credentials)
pnpm hci categorize --budget=1 && pnpm hci categorize --from-names
pnpm ingest:reconcile             # cross-club duplicates + full re-resolve
pnpm hci audit                    # read data/reports/audit.md; then --apply for high-confidence fixes
pnpm ingest:stats
```

## Routine refresh

```bash
scripts/refresh.sh --no-publish   # form answers that fill blanks, crawl what's due, LLM on changed pages ($1 cap), audit fact/recruiting fixes, reconcile
pnpm hci audit                    # review the rest (links, categories); --apply for high-confidence fixes
pnpm hci submissions list          # answers that waited for a person (refresh.sh pulls and auto-accepts the rest; docs/contributions.md)
```

## Check, build, publish

```bash
pnpm check                                    # lint, typecheck, tests, build
pnpm hci recruiting-review                    # every live deadline with its source and quote: read it all
pnpm hci privacy-scan                         # no personal data in apps/web/out (must print 0 findings)
pnpm --filter @hci/web preview                # look at http://127.0.0.1:4173
scripts/publish-pages.sh michaellhan/hclubs-site ""   # build + publish to https://hclubs.app/
```

`publish-pages.sh` refuses to push unless all of these hold (ADR 0038):

- the target is `PAGES_REPO` (default `michaellhan/hclubs-site`);
- projections rebuild;
- the audit has no critical finding;
- the build has its pages;
- `privacy-scan` is clean;
- `scripts/publish-check.mjs` finds no collapse against the last publish. It also prints the changes: club pages, clubs, websites, cycles, files and bytes. If a big drop was deliberate (a bulk hide, say), set `PUBLISH_ALLOW_DROP=1`.

If a bad publish goes out, `scripts/rollback-pages.sh michaellhan/hclubs-site` pushes the previous build again (kept in `data/published/previous`). Running it twice undoes the rollback.

After publishing, open a club page, the directory and `/compare` on the live site. GitHub Pages caches files for 10 minutes.
