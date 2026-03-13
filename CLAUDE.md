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

1. **`collect.js`** — Original sequential mode. One Chromium instance per article (slow, ~8 articles/min).
2. **`batch-collector.js`** — Batch mode with 5-phase pipeline (~80+ articles/min with proxy):
   - Phase 1: Task discovery (scan API pages, filter by `task_status===2` + `end_date` within N days)
   - Phase 2a: Proxy init (Clash API → latency sort → Global mode → select fastest node)
   - Phase 2b: Browser pool init (8 long-lived Chromium instances with stealth + proxy)
   - Phase 3: Per-task article fetching (tasks serial with account rotation, articles parallel via 8 workers)
   - Phase 4: Smart retry (skip if failure rate < threshold, else retry only failed articles)
   - Phase 5: Summary report (with per-task speed stats and account usage)

### Module Dependency Graph

```
batch-collector.js → api-client.js → auth-helper.js → config.json
                   → article-fetcher.js        ↑
                   → browser-pool.js    account-manager.js
                   → task-discoverer.js
                   → proxy-manager.js → Clash API
```

### Key Modules

- **`api-client.js`** — Central API layer. All DongCheDi endpoints, rate limiting (`sleepWithJitter`), config loading. Initializes `AccountManager` from `config.accounts[]`. Exports `config`, `accountManager`.
- **`account-manager.js`** — Multi-account rotation. Uses pre-configured cookie + aadvid from `config.accounts[]`, skips `fetchAadvid()` API calls. Auto-disables accounts on 5 consecutive errors (re-enables after 5 min). Rotates between tasks.
- **`auth-helper.js`** — Two-step auth: generate nonce → fetch token. Accepts external cookie + aadvid params. When aadvid is pre-configured, skips the `fetchAadvid()` call entirely.
- **`proxy-manager.js`** — Clash API integration. Latency-sorted node selection, automatic IP rotation (every N requests or on errors), Global mode switching to bypass DIRECT rules. Auto-restores Clash mode on cleanup.
- **`article-fetcher.js`** — Two functions: `fetchArticleDetail()` (standalone browser) and `fetchArticleWithPage()` (reuses existing Playwright Page from pool). Extracts data via `__NEXT_DATA__` + CSS selector fallback chains.
- **`browser-pool.js`** — Semaphore-based Chromium pool with stealth/anti-detection. Slot management, wait queue, per-slot UA rotation, auto-reconnect on browser crash. Proxy support via Clash.
- **`task-discoverer.js`** — Multi-page task list scanning with `isTaskRecentlyCompleted()` filter and early termination.
- **`batch-collector.js`** — Orchestrator. CLI via Commander.js. Manages `batch-state.json` (crash recovery) and per-task `task-progress.json` (article-level resume). Coordinates proxy, accounts, and browser pool.

### State Files

- `{outputDir}/batch-state.json` — Batch-level state: discovered tasks, per-task status/timing/speed stats
- `{outputDir}/discovered-tasks.json` — Cached task discovery results (avoids re-scanning API)
- `{outputDir}/{taskId}/task-progress.json` — Article-level progress: completed IDs, failed IDs with attempt counts
- `{outputDir}/{taskId}/article-list.json` — Cached article list for task (avoids re-paginating API)
- `{outputDir}/{taskId}/{articleId}.json` — Scraped article data
- `{outputDir}/{taskId}/task_info.json` — Task metadata from API

## Config

`config.json` at project root. Key fields:
- `accounts[]` — **Sensitive.** Array of `{name, aadvid, cookie}` for multi-account rotation. Pre-configured aadvid skips API auth calls.
- `proxy` — Clash integration: `{clashApiUrl, clashProxyUrl, clashSecret, groupName, useGlobalMode, rotateEvery, rotateOnErrorCount}`
- `requestInterval` / `jitter` — Anti-detection delays (1500ms + 0-500ms jitter; halved automatically when proxy is active)
- `batch.concurrency` — Browser pool size (default 8 with proxy)
- `batch.retryThresholdPercent` — Below this failure rate, skip retrying (default 10%)
- `maxRetries` — Max attempts per failed article (default 3)

CLI args override config values override defaults.

## Important Patterns

- **Commander.js + parseInt pitfall:** Never pass `parseInt` directly as Commander's parse function — it receives `(value, previousValue)` and `parseInt` treats `previousValue` as radix. Use `(v) => parseInt(v, 10)`.
- **Article content_type filtering:** Only `content_type === "4"` (or `4`) are image+text articles worth scraping.
- **Article ID extraction:** Articles use `content_id` field, or extract from `content_url` via regex `/article/(\d+)/`.
- **Playwright executable:** On Windows, `browser-pool.js` auto-detects Chrome from `ms-playwright/chromium-1208/` or user Downloads. If Playwright install fails, manually place Chrome and ensure the path is found by `findChromePath()`.
- **Three-level caching:** discovered-tasks.json (task list), article-list.json (per-task article list), task-progress.json (per-article completion). Use `--rediscover` to force re-scan tasks.
- **Anti-detection stack:** Clash Global mode (bypass DIRECT rules) + stealth init script (webdriver, chrome.runtime, plugins, WebGL, languages, permissions) + `--disable-blink-features=AutomationControlled`.
- **Speed tuning:** With proxy enabled, `requestInterval` is auto-halved. 8 concurrent browsers + 4 accounts + 83 proxy nodes achieves ~80 articles/min at ~100% success rate.
