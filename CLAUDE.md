# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

DongCheDi (懂车帝) article data collector. Scrapes automotive content from dongchedi.com's content creator platform (mp.dcdapp.com) via API + headless Chromium.

- **Runtime:** Node.js 22+, ES Modules (`"type": "module"` — use `import`/`export` everywhere)
- **Language:** Code in English, comments/logs/docs in Chinese
- **Dependencies:** `axios` (HTTP), `playwright` (Chromium), `commander` (CLI)

## Commands

```bash
npm install                                          # Install dependencies
npx playwright install chromium                      # Install Chromium (required for article scraping)
node scripts/batch-collector.js --dry-run             # Discover tasks without scraping
node scripts/batch-collector.js -n 2 -c 1 --max-articles 5  # Small test run
node scripts/batch-collector.js --resume              # Resume from crash/interrupt
node scripts/batch-collector.js                       # Full batch run (defaults from config.json)
node scripts/collect.js                               # Original sequential collector
node scripts/article-fetcher.js <article_id>          # Scrape a single article
```

No formal test framework — integration tests run against live APIs via `node scripts/test-*.js` and `node scripts/quick-test.js`.

## Architecture

### Data Flow

```
Task Discovery (API) → Article List (API, paginated) → Article Detail (Playwright) → JSON files
```

### Two Collection Modes

1. **`collect.js`** — Original sequential mode. One Chromium instance per article (slow).
2. **`batch-collector.js`** — Batch mode with 5-phase pipeline:
   - Phase 1: Task discovery (scan API pages, filter by `task_status===2` + `end_date` within N days)
   - Phase 2: Browser pool initialization (N long-lived Chromium instances)
   - Phase 3: Per-task article fetching (tasks serial, articles parallel via worker pool)
   - Phase 4: Smart retry (skip if failure rate < threshold, else retry only failed articles)
   - Phase 5: Summary report

### Module Dependency Graph

```
batch-collector.js → api-client.js → auth-helper.js → config.json
                   → article-fetcher.js
                   → browser-pool.js
                   → task-discoverer.js
```

### Key Modules

- **`api-client.js`** — Central API layer. All DongCheDi endpoints, rate limiting (`sleepWithJitter`), config loading. Exports `config` object used everywhere.
- **`auth-helper.js`** — Three-step auth: generate nonce → fetch token → fetch aadvid. Headers: `ad-match-talent-ticket`, `ad-match-talent-nonce`, cookie.
- **`article-fetcher.js`** — Two functions: `fetchArticleDetail()` (standalone browser) and `fetchArticleWithPage()` (reuses existing Playwright Page from pool). Extracts data via CSS selector fallback chains + `window.__INITIAL_STATE__`.
- **`browser-pool.js`** — Semaphore-based Chromium pool. Slot management, wait queue, per-slot UA rotation, auto-reconnect on browser crash. Auto-detects Chrome executable path.
- **`task-discoverer.js`** — Multi-page task list scanning with `isTaskRecentlyCompleted()` filter and early termination.
- **`batch-collector.js`** — Orchestrator. CLI via Commander.js. Manages `batch-state.json` (crash recovery) and per-task `task-progress.json` (article-level resume).

### State Files

- `{outputDir}/batch-state.json` — Batch-level state: discovered tasks, per-task status (pending/in_progress/completed/retry_skipped/failed)
- `{outputDir}/{taskId}/task-progress.json` — Article-level progress: completed IDs, failed IDs with attempt counts
- `{outputDir}/{taskId}/{articleId}.json` — Scraped article data
- `{outputDir}/{taskId}/task_info.json` — Task metadata from API

## Config

`config.json` at project root. Key fields:
- `cookie` — **Sensitive.** Session cookie for mp.dcdapp.com authentication. Must be refreshed when expired.
- `requestInterval` / `jitter` — Anti-detection delays (2s + 0-500ms jitter)
- `batch.concurrency` — Browser pool size (default 3)
- `batch.retryThresholdPercent` — Below this failure rate, skip retrying (default 10%)
- `maxRetries` — Max attempts per failed article (default 3)

CLI args override config values override defaults.

## Important Patterns

- **Commander.js + parseInt pitfall:** Never pass `parseInt` directly as Commander's parse function — it receives `(value, previousValue)` and `parseInt` treats `previousValue` as radix. Use `(v) => parseInt(v, 10)`.
- **Article content_type filtering:** Only `content_type === "4"` (or `4`) are image+text articles worth scraping.
- **Article ID extraction:** Articles use `content_id` field, or extract from `content_url` via regex `/article/(\d+)/`.
- **Playwright executable:** On Windows, `browser-pool.js` auto-detects Chrome from `ms-playwright/chromium-1208/` or user Downloads. If Playwright install fails, manually place Chrome and ensure the path is found by `findChromePath()`.
