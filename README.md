# 懂车帝文章数据采集器

批量采集懂车帝（dongchedi.com）平台已完成任务的图文文章数据。

## 功能

- **任务自动发现** — 扫描 API 任务列表，筛选已完成且结束超过 7 天的任务
- **浏览器池并行抓取** — 复用 Chromium 实例，多 worker 并行采集文章详情
- **断点续采** — 每篇文章完成后保存进度，崩溃/中断后 `--resume` 恢复
- **智能重试** — 失败率低于阈值时跳过重试，高于阈值时仅重采失败文章
- **反爬策略** — 请求间隔 + 随机抖动、UA 轮换、context 隔离、连续失败暂停

## 技术栈

- Node.js 22+（ES Modules）
- Playwright（Chromium 无头浏览器）
- Axios（API 请求）
- Commander.js（CLI 参数解析）

## 安装

```bash
npm install
npx playwright install chromium
```

## 使用

### 批量采集（推荐）

```bash
# 查看可采集任务（不实际抓取）
node scripts/batch-collector.js --dry-run

# 采集最近 40 个符合条件的任务（默认 3 个浏览器并行）
node scripts/batch-collector.js

# 自定义参数
node scripts/batch-collector.js -n 10 -c 2 -w 14

# 从中断处恢复
node scripts/batch-collector.js --resume

# 小规模测试（1 个任务，每个任务最多 5 篇）
node scripts/batch-collector.js -n 1 -c 1 --max-articles 5
```

**CLI 参数：**

| 参数 | 说明 | 默认值 |
|------|------|--------|
| `-n, --max-tasks` | 最大任务数 | 40 |
| `-c, --concurrency` | 并行浏览器数 | 3 |
| `-w, --within-days` | 任务结束需超过的天数 | 7 |
| `-o, --output` | 输出目录 | `./data/dongchedi` |
| `--retry-threshold` | 失败率阈值（%），低于此值跳过重试 | 10 |
| `--max-articles` | 每个任务最大采集文章数（测试用） | 0（不限） |
| `--use-proxy` | 使用代理 | false |
| `--resume` | 从已有状态恢复 | false |
| `--dry-run` | 仅发现任务，不采集 | false |

### 单任务采集

```bash
# 原始串行采集器
node scripts/collect.js --page 1 --limit 5 --max-articles 10

# 抓取单篇文章
node scripts/article-fetcher.js <article_id>
```

## 项目结构

```
scripts/
  batch-collector.js    # 主编排器：任务发现 → 并行采集 → 智能重试
  task-discoverer.js    # 任务发现：多页扫描 + 日期过滤
  browser-pool.js       # 浏览器池：复用 Chromium 实例
  article-fetcher.js    # 文章抓取：Playwright 页面解析
  api-client.js         # API 客户端：任务/文章接口 + 限速
  auth-helper.js        # 认证：Nonce → Token → Aadvid
  collect.js            # 原始串行采集器
config.json             # 配置（Cookie、间隔、批量参数）
```

## 数据流

```
任务发现（API 分页扫描）
  → 筛选：task_status=2 且 end_date+7天 < 今天
  → 按 end_date 降序取前 N 个

逐任务采集（任务间串行）
  → 获取任务详情 + 文章列表（API 自动分页）
  → 筛选 content_type=4 的图文

文章并行抓取（共享浏览器池）
  → N 个 worker 从池中获取 Page → 加载文章页 → 提取数据 → 保存 JSON → 释放 Page
```

## 输出结构

```
{outputDir}/
  batch-state.json              # 批次状态（任务发现结果 + 各任务进度）
  {task_id}/
    task_info.json              # 任务详情
    task-progress.json          # 文章级进度（已完成/失败列表）
    {article_id}.json           # 文章数据
```

## 配置说明

`config.json` 核心字段：

| 字段 | 说明 |
|------|------|
| `cookie` | mp.dcdapp.com 的登录 Cookie（过期需更新） |
| `requestInterval` | 请求间隔（ms），默认 2000 |
| `jitter` | 随机抖动（ms），默认 500 |
| `maxRetries` | 单篇文章最大重试次数，默认 3 |
| `batch.concurrency` | 浏览器池大小，默认 3 |
| `batch.retryThresholdPercent` | 失败率阈值（%），默认 10 |
| `batch.consecutiveErrorPause` | 连续失败暂停阈值，默认 5 |
| `batch.pauseDurationMs` | 暂停时长（ms），默认 10000 |

CLI 参数 > config.json > 内置默认值。
