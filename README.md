# 懂车帝文章数据采集器

批量采集懂车帝（dongchedi.com）平台已完成任务的图文文章数据。

## 功能

- **任务自动发现** — 扫描 API 任务列表，筛选已完成且结束超过 7 天的任务
- **浏览器池并行抓取** — 8 个 Chromium 实例并行采集，~80 篇/分钟
- **多账号轮换** — 4 个账号预配置 cookie + aadvid，任务间自动轮换，失败自动切换
- **代理管理** — 集成 Clash API，延迟排序选节点，每 50 请求自动换 IP，Global 模式绕过直连规则
- **反检测** — Playwright stealth 注入（隐藏 webdriver、模拟 Chrome 插件/WebGL/语言等）
- **断点续采** — 每篇文章完成后保存进度，崩溃/中断后 `--resume` 恢复
- **智能重试** — 失败率低于阈值时跳过重试，高于阈值时仅重采失败文章
- **三级缓存** — 任务列表、文章列表、文章进度分层缓存，避免重复 API 调用

## 技术栈

- Node.js 22+（ES Modules）
- Playwright（Chromium 无头浏览器 + stealth 反检测）
- Axios（API 请求）
- Commander.js（CLI 参数解析）
- Clash（代理管理，通过 RESTful API 集成）

## 安装

```bash
npm install
npx playwright install chromium
```

## 配置

### 1. 账号配置

在 `config.json` 的 `accounts` 数组中添加账号信息：

```json
{
  "accounts": [
    {
      "name": "账号名称",
      "aadvid": "从懂车帝获取的aadvid",
      "cookie": "mp.dcdapp.com 的登录 Cookie"
    }
  ]
}
```

> 支持多个账号，系统会在任务间自动轮换。连续 5 次 API 错误的账号会被临时禁用 5 分钟。

### 2. 代理配置（推荐）

使用本地 Clash 代理可大幅提升速度和稳定性：

```json
{
  "proxy": {
    "enabled": true,
    "clashApiUrl": "http://127.0.0.1:9090",
    "clashProxyUrl": "http://127.0.0.1:7890",
    "clashSecret": "你的Clash密钥",
    "groupName": "代理组名称",
    "useGlobalMode": true,
    "rotateEvery": 50,
    "rotateOnErrorCount": 3
  }
}
```

| 字段 | 说明 |
|------|------|
| `clashApiUrl` | Clash 外部控制器地址（external-controller） |
| `clashProxyUrl` | Clash HTTP 代理地址 |
| `clashSecret` | Clash API 密钥（配置文件中的 `secret` 字段） |
| `groupName` | 代理组名称（如 `Proxy`、`🔰国外流量` 等） |
| `useGlobalMode` | 是否切换到 Global 模式（懂车帝默认走直连规则，需开启） |
| `rotateEvery` | 每 N 个请求轮换代理节点（0=不自动轮换） |
| `rotateOnErrorCount` | 连续 N 次错误后轮换节点 |

> 启用代理后，请求间隔会自动减半（1500ms → 800ms），采集速度约提升 10 倍。

### 3. 采集参数

```json
{
  "requestInterval": 1500,
  "jitter": 500,
  "maxRetries": 3,
  "pageSize": 200,
  "batch": {
    "maxTasks": 40,
    "concurrency": 8,
    "withinDays": 7,
    "retryThresholdPercent": 10,
    "consecutiveErrorPause": 5,
    "pauseDurationMs": 10000
  }
}
```

| 字段 | 说明 | 默认值 |
|------|------|--------|
| `requestInterval` | 请求间隔（ms），代理启用时自动减半 | 1500 |
| `jitter` | 随机抖动（ms） | 500 |
| `maxRetries` | 单篇文章最大重试次数 | 3 |
| `batch.concurrency` | 浏览器池大小 | 8 |
| `batch.withinDays` | 任务结束需超过的天数 | 7 |
| `batch.retryThresholdPercent` | 失败率阈值（%），低于此值跳过重试 | 10 |
| `batch.consecutiveErrorPause` | 连续失败暂停阈值 | 5 |
| `batch.pauseDurationMs` | 暂停时长（ms） | 10000 |

CLI 参数 > config.json > 内置默认值。

## 使用

### 批量采集（推荐）

```bash
# 查看可采集任务（不实际抓取）
node scripts/batch-collector.js --dry-run

# 完整批量采集（使用 config.json 默认配置）
node scripts/batch-collector.js

# 自定义参数：10 个任务，4 并行，14 天范围
node scripts/batch-collector.js -n 10 -c 4 -w 14

# 从中断处恢复
node scripts/batch-collector.js --resume

# 强制重新扫描任务列表（忽略缓存）
node scripts/batch-collector.js --rediscover

# 小规模测试（2 个任务，每个最多 5 篇）
node scripts/batch-collector.js -n 2 -c 1 --max-articles 5
```

**CLI 参数：**

| 参数 | 说明 | 默认值 |
|------|------|--------|
| `-n, --max-tasks` | 最大任务数 | 40 |
| `-c, --concurrency` | 并行浏览器数 | 8 |
| `-w, --within-days` | 任务结束需超过的天数 | 7 |
| `-o, --output` | 输出目录 | `./data/dongchedi` |
| `--retry-threshold` | 失败率阈值（%），低于此值跳过重试 | 10 |
| `--max-articles` | 每个任务最大采集文章数（测试用） | 0（不限） |
| `--use-proxy` | 强制使用代理（config.proxy.enabled=true 时自动启用） | false |
| `--resume` | 从已有状态恢复 | false |
| `--rediscover` | 强制重新扫描任务列表 | false |
| `--dry-run` | 仅发现任务，不采集 | false |

### 单篇文章采集

```bash
# 抓取单篇文章
node scripts/article-fetcher.js <article_id>

# 使用代理抓取
node scripts/article-fetcher.js <article_id> --use-proxy
```

### 认证测试

```bash
# 测试账号认证是否正常
node scripts/auth-helper.js
```

## 采集流程

```
┌─────────────────────────────────────────────────────────┐
│  阶段1: 任务发现                                         │
│  API 分页扫描 → task_status=2 + end_date 过滤           │
│  → 按 end_date 降序排序 → 缓存至 discovered-tasks.json  │
└────────────────────────┬────────────────────────────────┘
                         ▼
┌─────────────────────────────────────────────────────────┐
│  阶段2a: 代理初始化                                      │
│  连接 Clash API → 延迟测速排序 → 切换 Global 模式       │
│  → 选择最快节点（如 香港 32ms）                          │
├─────────────────────────────────────────────────────────┤
│  阶段2b: 浏览器池初始化                                  │
│  启动 8 个 Chromium → 注入 stealth 脚本 → 设置代理      │
└────────────────────────┬────────────────────────────────┘
                         ▼
┌─────────────────────────────────────────────────────────┐
│  阶段3: 逐任务采集                                       │
│                                                          │
│  对每个任务（任务间串行 + 账号轮换 + 代理轮换）：         │
│    ① 获取任务详情 + 文章列表（API，结果缓存）            │
│    ② 筛选 content_type=4 的图文文章                      │
│    ③ 8 个 Worker 并行抓取（共享浏览器池）                │
│       Worker → acquirePage → 加载文章页 → 提取数据       │
│              → 保存 JSON → releasePage                   │
│    ④ 每篇完成即更新 task-progress.json                   │
│    ⑤ 每 50 请求自动轮换代理节点                          │
└────────────────────────┬────────────────────────────────┘
                         ▼
┌─────────────────────────────────────────────────────────┐
│  阶段4: 智能重试                                         │
│  失败率 < 10% → 跳过重试（标记 retry_skipped）           │
│  失败率 ≥ 10% → 仅重采失败文章（最多 3 次）             │
└────────────────────────┬────────────────────────────────┘
                         ▼
┌─────────────────────────────────────────────────────────┐
│  阶段5: 汇总报告                                         │
│  各任务耗时/速率 + 账号使用统计 + 总体成功率              │
│  → 恢复 Clash 原始模式 → 关闭浏览器池                    │
└─────────────────────────────────────────────────────────┘
```

## 项目结构

```
scripts/
  batch-collector.js    # 主编排器：5阶段流水线（发现→代理→采集→重试→报告）
  account-manager.js    # 多账号管理：轮换、失败切换、自动禁用/恢复
  proxy-manager.js      # 代理管理：Clash API 集成、延迟排序、IP 轮换
  browser-pool.js       # 浏览器池：Chromium 复用 + stealth 反检测
  task-discoverer.js    # 任务发现：多页扫描 + 日期过滤 + 提前终止
  article-fetcher.js    # 文章抓取：__NEXT_DATA__ 解析 + DOM 回退
  api-client.js         # API 客户端：认证、限速、多账号集成
  auth-helper.js        # 认证助手：Nonce → Token（支持外部 cookie/aadvid）
  collect.js            # 原始串行采集器（已废弃，保留兼容）
config.json             # 配置（账号、代理、采集参数）
```

## 输出结构

```
{outputDir}/
  batch-state.json              # 批次状态（任务进度 + 耗时统计）
  batch.log                     # 结构化日志（JSON Lines）
  discovered-tasks.json         # 任务发现缓存（避免重复扫描）
  {task_id}/
    task_info.json              # 任务详情（API 元数据）
    article-list.json           # 文章列表缓存（避免重复分页）
    task-progress.json          # 文章级进度（已完成/失败列表）
    {article_id}.json           # 文章数据（标题/正文/阅读量等）
```

## 性能参考

| 配置 | 速率 | 成功率 | 说明 |
|------|------|--------|------|
| 1 并发，无代理 | ~8 篇/分 | ~95% | 原始模式，易触发反爬 |
| 8 并发 + Clash 代理 + 4 账号 | ~80 篇/分 | ~100% | 推荐配置 |

> 实测：3 个任务 2155 篇文章，26 分钟完成，82.5 篇/分钟，成功率 100%。
