#!/usr/bin/env node
/**
 * 批量采集系统 — 主编排器
 *
 * 功能：
 * - 自动发现最近 N 天内完成的任务（最多取 Top M 个）
 * - 使用浏览器池并行抓取文章
 * - 断点续采（崩溃后恢复）
 * - 智能重试（低失败率跳过重试）
 *
 * 用法:
 *   node scripts/batch-collector.js [options]
 *   node scripts/batch-collector.js --dry-run
 *   node scripts/batch-collector.js -n 2 -c 1 --max-articles 5
 *   node scripts/batch-collector.js --resume
 */

import { Command } from 'commander';
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { config, sleepWithJitter, getTaskDetail, getAllTaskArticles, accountManager } from './api-client.js';
import { fetchArticleWithPage } from './article-fetcher.js';
import { BrowserPool } from './browser-pool.js';
import { discoverEligibleTasks } from './task-discoverer.js';
import { ProxyManager } from './proxy-manager.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const batchConfig = config.batch || {};

// ─── 日志系统 ──────────────────────────────────────────────────

let _logFilePath = null;

function initLogger(outputDir) {
  mkdirSync(outputDir, { recursive: true });
  _logFilePath = join(outputDir, 'batch.log');
}

/**
 * 结构化日志：同时输出到控制台和日志文件
 * @param {'INFO'|'WARN'|'ERROR'} level
 * @param {string} event - 事件名（如 BATCH_START, TASK_DONE, ARTICLE_OK）
 * @param {Object} data - 结构化数据
 */
function log(level, event, data = {}) {
  const entry = {
    ts: new Date().toISOString(),
    level,
    event,
    ...data,
  };
  const line = JSON.stringify(entry);
  if (_logFilePath) {
    try { appendFileSync(_logFilePath, line + '\n', 'utf-8'); } catch {}
  }
}

// ─── 工具函数 ──────────────────────────────────────────────────

function timestamp() {
  return new Date().toISOString();
}

function formatDuration(ms) {
  if (ms < 1000) return `${ms}ms`;
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const secs = seconds % 60;
  if (minutes < 60) return `${minutes}m${secs}s`;
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  return `${hours}h${mins}m${secs}s`;
}

function generateBatchId() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `batch-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf-8'));
  } catch {
    return null;
  }
}

function writeJson(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');
}

function extractArticleId(article) {
  // 从 content_url 中提取文章 ID
  if (article.content_id) return String(article.content_id);
  const url = article.content_url || article.url || '';
  const match = url.match(/\/article\/(\d+)/);
  return match ? match[1] : null;
}

// ─── 批次状态管理 ──────────────────────────────────────────────

function loadBatchState(outputDir) {
  const statePath = join(outputDir, 'batch-state.json');
  return readJsonSafe(statePath);
}

function saveBatchState(outputDir, state) {
  const statePath = join(outputDir, 'batch-state.json');
  state.lastUpdated = timestamp();
  writeJson(statePath, state);
}

function createBatchState(discoveredTasks, opts) {
  const taskStatus = {};
  for (const task of discoveredTasks) {
    const taskId = String(task.task_id);
    taskStatus[taskId] = {
      status: 'pending',
      totalArticles: 0,
      successCount: 0,
      failedCount: 0,
      failureRate: 0,
    };
  }

  return {
    batchId: generateBatchId(),
    createdAt: timestamp(),
    config: {
      maxTasks: opts.maxTasks,
      concurrency: opts.concurrency,
      withinDays: opts.withinDays,
      retryThresholdPercent: opts.retryThreshold,
      maxRetries: config.maxRetries || 3,
    },
    discoveredTasks: discoveredTasks.map(t => ({
      task_id: String(t.task_id),
      task_name: t.task_name || '',
      end_date: t.end_date || '',
    })),
    taskStatus,
  };
}

// ─── 任务进度管理 ──────────────────────────────────────────────

function loadTaskProgress(taskDir, taskId) {
  const progressPath = join(taskDir, 'task-progress.json');
  const existing = readJsonSafe(progressPath);
  if (existing && existing.taskId === taskId) return existing;

  return {
    taskId,
    totalArticles: 0,
    completed: [],
    failed: {},
    timing: {
      articleDurations: {},  // { articleId: ms }
    },
    lastUpdated: timestamp(),
  };
}

function saveTaskProgress(taskDir, progress) {
  progress.lastUpdated = timestamp();
  const progressPath = join(taskDir, 'task-progress.json');
  writeJson(progressPath, progress);
}

// ─── 并行文章采集 ──────────────────────────────────────────────

async function processArticlesConcurrently(articles, pool, taskDir, taskProgress, options) {
  const { concurrency, retryAttempt = false, proxyManager = null } = options;
  let index = 0;
  let consecutiveErrors = 0;
  const consecutiveErrorPause = batchConfig.consecutiveErrorPause || 5;
  const pauseDurationMs = batchConfig.pauseDurationMs || 10000;

  async function worker(workerId) {
    while (index < articles.length) {
      const i = index++;
      const article = articles[i];
      const articleId = extractArticleId(article);

      if (!articleId) {
        console.warn(`  [Worker ${workerId}] 无法提取文章 ID，跳过`);
        continue;
      }

      // 跳过已完成
      if (taskProgress.completed.includes(articleId)) {
        continue;
      }

      // 重试模式下，跳过未失败的
      if (retryAttempt && !taskProgress.failed[articleId]) {
        continue;
      }

      // 检查重试次数
      const failInfo = taskProgress.failed[articleId];
      if (failInfo && failInfo.attempts >= (config.maxRetries || 3)) {
        continue;
      }

      let acquired = null;
      try {
        acquired = await pool.acquirePage();
        const { page, releaseKey, _context } = acquired;

        const articleStart = Date.now();
        console.log(`  [Worker ${workerId}] (${i + 1}/${articles.length}) 抓取文章: ${articleId}`);

        const articleData = await fetchArticleWithPage(page, articleId, { timeout: 60000 });
        const articleDuration = Date.now() - articleStart;

        // 保存文章数据
        const articlePath = join(taskDir, `${articleId}.json`);
        writeJson(articlePath, articleData);

        // 更新进度（含耗时）
        taskProgress.completed.push(articleId);
        if (!taskProgress.timing) taskProgress.timing = { articleDurations: {} };
        taskProgress.timing.articleDurations[articleId] = articleDuration;
        delete taskProgress.failed[articleId];
        saveTaskProgress(taskDir, taskProgress);

        consecutiveErrors = 0;
        console.log(`  [Worker ${workerId}] 完成 ${articleId} (${formatDuration(articleDuration)})`);
        log('INFO', 'ARTICLE_OK', { taskId: taskProgress.taskId, articleId, durationMs: articleDuration, worker: workerId });

        await pool.releasePage(releaseKey, _context);

        // 通知代理管理器：请求成功（触发定期轮换）
        if (proxyManager) {
          try { await proxyManager.onRequestComplete(); } catch {}
        }
      } catch (err) {
        console.error(`  [Worker ${workerId}] 抓取失败 [${articleId}]: ${err.message}`);
        log('ERROR', 'ARTICLE_FAIL', { taskId: taskProgress.taskId, articleId, error: err.message, attempts: (taskProgress.failed[articleId]?.attempts || 0) + 1, worker: workerId });

        // 记录失败
        const prevAttempts = taskProgress.failed[articleId]?.attempts || 0;
        taskProgress.failed[articleId] = {
          error: err.message,
          attempts: prevAttempts + 1,
          lastAttempt: timestamp(),
        };
        saveTaskProgress(taskDir, taskProgress);

        consecutiveErrors++;

        if (acquired) {
          try { await pool.releasePage(acquired.releaseKey, acquired._context); } catch {}
        }

        // 通知代理管理器：请求失败（触发错误轮换）
        if (proxyManager) {
          try { await proxyManager.onError(); } catch {}
        }

        // 连续失败暂停
        if (consecutiveErrors >= consecutiveErrorPause) {
          console.warn(`  [Worker ${workerId}] 连续 ${consecutiveErrors} 次失败，全局暂停 ${pauseDurationMs / 1000}s...`);
          log('WARN', 'CONSECUTIVE_ERROR_PAUSE', { taskId: taskProgress.taskId, consecutiveErrors, pauseMs: pauseDurationMs, worker: workerId });
          await new Promise(r => setTimeout(r, pauseDurationMs));
          consecutiveErrors = 0;
        }
      }

      // 请求间延迟
      await sleepWithJitter(config.requestInterval);
    }
  }

  // 启动 N 个 worker
  const workerCount = Math.min(concurrency, articles.length);
  await Promise.all(Array.from({ length: workerCount }, (_, i) => worker(i)));
}

// ─── 单任务处理 ──────────────────────────────────────────────

async function processTask(task, pool, outputDir, options) {
  const taskId = String(task.task_id);
  const taskDir = join(outputDir, taskId);
  mkdirSync(taskDir, { recursive: true });

  const taskStartTime = Date.now();

  console.log(`\n${'='.repeat(60)}`);
  console.log(`处理任务: ${task.task_name || taskId}`);
  console.log(`任务ID: ${taskId} | 结束日期: ${task.end_date || '未知'}`);
  console.log('='.repeat(60));
  log('INFO', 'TASK_START', { taskId, taskName: task.task_name || '', endDate: task.end_date || '' });

  // 获取任务详情并保存
  let taskDetail;
  try {
    taskDetail = await getTaskDetail(taskId);
    if (taskDetail) {
      writeJson(join(taskDir, 'task_info.json'), taskDetail);
    }
  } catch (err) {
    console.error(`获取任务详情失败: ${err.message}`);
  }

  await sleepWithJitter(config.requestInterval);

  // 获取所有文章（优先使用缓存）
  const articleListPath = join(taskDir, 'article-list.json');
  let allArticles;
  const cachedList = readJsonSafe(articleListPath);

  if (cachedList && Array.isArray(cachedList.articles) && cachedList.articles.length > 0) {
    allArticles = cachedList.articles;
    console.log(`文章列表已缓存: ${allArticles.length} 篇（跳过 API 分页）`);
  } else {
    console.log('正在获取文章列表...');
    try {
      allArticles = await getAllTaskArticles(taskId, config.pageSize || 200);
    } catch (err) {
      console.error(`获取文章列表失败: ${err.message}`);
      return { status: 'failed', totalArticles: 0, successCount: 0, failedCount: 0 };
    }
    // 缓存文章列表
    writeJson(articleListPath, {
      taskId,
      savedAt: timestamp(),
      totalCount: allArticles.length,
      articles: allArticles.map(a => ({
        content_id: a.content_id,
        content_type: a.content_type,
        content_url: a.content_url,
      })),
    });
    console.log(`文章列表已缓存至: article-list.json`);
  }

  // 筛选图文文章（content_type === "4" 或 4）
  const textArticles = allArticles.filter(a => {
    const ct = String(a.content_type || '');
    return ct === '4';
  });

  // maxArticles 限制（测试用）
  let articlesToProcess = textArticles;
  if (options.maxArticles && options.maxArticles > 0) {
    articlesToProcess = textArticles.slice(0, options.maxArticles);
  }

  console.log(`共 ${allArticles.length} 篇文章，${textArticles.length} 篇图文，本次处理 ${articlesToProcess.length} 篇`);

  if (articlesToProcess.length === 0) {
    return { status: 'completed', totalArticles: 0, successCount: 0, failedCount: 0 };
  }

  // 加载/创建任务进度
  const taskProgress = loadTaskProgress(taskDir, taskId);
  taskProgress.totalArticles = articlesToProcess.length;
  saveTaskProgress(taskDir, taskProgress);

  // 并行采集文章
  await processArticlesConcurrently(articlesToProcess, pool, taskDir, taskProgress, options);

  const successCount = taskProgress.completed.length;
  const failedCount = Object.keys(taskProgress.failed).length;
  const failureRate = articlesToProcess.length > 0
    ? (failedCount / articlesToProcess.length * 100)
    : 0;

  const taskDuration = Date.now() - taskStartTime;

  // 计算文章平均耗时
  const durations = Object.values(taskProgress.timing?.articleDurations || {});
  const avgArticleDuration = durations.length > 0
    ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length)
    : 0;

  console.log(`\n任务 ${taskId} 采集完成: 成功 ${successCount}, 失败 ${failedCount} (${failureRate.toFixed(1)}%)`);
  console.log(`  耗时: ${formatDuration(taskDuration)} | 平均 ${formatDuration(avgArticleDuration)}/篇 | 速率 ${taskDuration > 0 ? (successCount / (taskDuration / 60000)).toFixed(1) : 0} 篇/分钟`);
  log('INFO', 'TASK_DONE', { taskId, successCount, failedCount, failureRate: parseFloat(failureRate.toFixed(1)), durationMs: taskDuration, avgArticleDurationMs: avgArticleDuration, totalArticles: articlesToProcess.length });

  return {
    status: failedCount === 0 ? 'completed' : 'completed_with_errors',
    totalArticles: articlesToProcess.length,
    successCount,
    failedCount,
    failureRate,
    startTime: new Date(taskStartTime).toISOString(),
    durationMs: taskDuration,
    avgArticleDurationMs: avgArticleDuration,
  };
}

// ─── 智能重试 ──────────────────────────────────────────────────

async function smartRetry(task, pool, outputDir, batchState, options) {
  const taskId = String(task.task_id);
  const taskDir = join(outputDir, taskId);
  const taskStatus = batchState.taskStatus[taskId];
  const retryThreshold = options.retryThreshold;
  const maxRetries = config.maxRetries || 3;

  if (taskStatus.failureRate < retryThreshold) {
    console.log(`\n[重试] 任务 ${taskId}: ${taskStatus.failedCount}/${taskStatus.totalArticles} 失败 (${taskStatus.failureRate.toFixed(1)}%) — 低于阈值 ${retryThreshold}%，跳过重试`);
    log('INFO', 'RETRY_SKIP', { taskId, failedCount: taskStatus.failedCount, totalArticles: taskStatus.totalArticles, failureRate: taskStatus.failureRate, threshold: retryThreshold });
    taskStatus.status = 'retry_skipped';
    return;
  }

  console.log(`\n[重试] 任务 ${taskId}: ${taskStatus.failedCount} 篇失败 (${taskStatus.failureRate.toFixed(1)}%) — 达到阈值，开始重试`);
  log('INFO', 'RETRY_START', { taskId, failedCount: taskStatus.failedCount, failureRate: taskStatus.failureRate, retryableCount: 0 });

  const taskProgress = loadTaskProgress(taskDir, taskId);

  // 找出还能重试的失败文章
  const retryableArticles = [];
  for (const [articleId, info] of Object.entries(taskProgress.failed)) {
    if (info.attempts < maxRetries) {
      retryableArticles.push({ content_id: articleId });
    }
  }

  if (retryableArticles.length === 0) {
    console.log(`[重试] 任务 ${taskId}: 所有失败文章已达到最大重试次数(${maxRetries})，标记为失败`);
    taskStatus.status = 'failed';
    return;
  }

  console.log(`[重试] 重采 ${retryableArticles.length} 篇失败文章...`);

  await processArticlesConcurrently(retryableArticles, pool, taskDir, taskProgress, {
    ...options,
    retryAttempt: true,
  });

  // 重新评估
  const newFailedCount = Object.keys(taskProgress.failed).length;
  const newFailureRate = taskStatus.totalArticles > 0
    ? (newFailedCount / taskStatus.totalArticles * 100)
    : 0;

  taskStatus.successCount = taskProgress.completed.length;
  taskStatus.failedCount = newFailedCount;
  taskStatus.failureRate = newFailureRate;

  if (newFailedCount === 0) {
    taskStatus.status = 'completed';
  } else if (newFailureRate < retryThreshold) {
    taskStatus.status = 'retry_skipped';
    console.log(`[重试] 任务 ${taskId}: 重试后失败率降至 ${newFailureRate.toFixed(1)}%，低于阈值，接受结果`);
  } else {
    taskStatus.status = 'failed';
    console.log(`[重试] 任务 ${taskId}: 重试后仍有 ${newFailedCount} 篇失败 (${newFailureRate.toFixed(1)}%)`);
  }
}

const parseIntSafe = (v) => parseInt(v, 10);
const parseFloatSafe = (v) => parseFloat(v);

// ─── 主流程 ──────────────────────────────────────────────────

async function main() {
  const program = new Command();
  program
    .name('batch-collector')
    .description('批量采集最近完成的任务文章')
    .option('-n, --max-tasks <number>', '最大任务数', parseIntSafe, batchConfig.maxTasks || 40)
    .option('-c, --concurrency <number>', '并行浏览器数', parseIntSafe, batchConfig.concurrency || 3)
    .option('-o, --output <path>', '输出目录', config.outputDir || './data/dongchedi')
    .option('-w, --within-days <number>', '任务结束天数范围', parseIntSafe, batchConfig.withinDays || 7)
    .option('--retry-threshold <number>', '失败率阈值%', parseFloatSafe, batchConfig.retryThresholdPercent || 10)
    .option('--use-proxy', '使用 Clash 代理（自动切换 IP）', false)
    .option('--resume', '从已有状态恢复', false)
    .option('--dry-run', '仅发现任务不采集', false)
    .option('--rediscover', '强制重新扫描任务（忽略缓存）', false)
    .option('--max-articles <number>', '每个任务最大采集文章数（测试用）', parseIntSafe, 0)
    .parse(process.argv);

  const opts = program.opts();
  const outputDir = resolve(opts.output);
  mkdirSync(outputDir, { recursive: true });
  initLogger(outputDir);

  console.log('╔══════════════════════════════════════════════════════════╗');
  console.log('║              懂车帝 — 批量采集系统                      ║');
  console.log('╚══════════════════════════════════════════════════════════╝');
  console.log(`配置: 最多 ${opts.maxTasks} 个任务, ${opts.concurrency} 并行, ${opts.withinDays} 天内`);
  console.log(`输出: ${outputDir}`);
  if (accountManager) {
    console.log(`账号: ${accountManager.totalCount} 个 (${config.accounts.map(a => a.name).join(', ')})`);
  }
  if (opts.resume) console.log('模式: 断点续采');
  if (opts.dryRun) console.log('模式: Dry Run（仅发现任务）');
  console.log();
  log('INFO', 'BATCH_START', { maxTasks: opts.maxTasks, concurrency: opts.concurrency, withinDays: opts.withinDays, resume: opts.resume, dryRun: opts.dryRun, outputDir });

  // ── 阶段1: 任务发现或恢复 ──

  let batchState;
  const discoveredTasksPath = join(outputDir, 'discovered-tasks.json');

  if (opts.resume) {
    batchState = loadBatchState(outputDir);
    if (!batchState) {
      console.error('未找到 batch-state.json，无法恢复。请不带 --resume 重新运行。');
      process.exit(1);
    }
    console.log(`恢复批次: ${batchState.batchId}`);
    console.log(`已发现 ${batchState.discoveredTasks.length} 个任务`);

    // 汇总恢复状态
    const statusCounts = {};
    for (const ts of Object.values(batchState.taskStatus)) {
      statusCounts[ts.status] = (statusCounts[ts.status] || 0) + 1;
    }
    console.log('任务状态:', JSON.stringify(statusCounts));
  } else {
    console.log('── 阶段1: 任务发现 ──');

    let discoveredTasks = null;

    // 尝试加载缓存的发现结果（非 --rediscover 模式）
    if (!opts.rediscover) {
      const cached = readJsonSafe(discoveredTasksPath);
      if (cached && Array.isArray(cached.tasks) && cached.tasks.length > 0) {
        const cacheAge = Date.now() - new Date(cached.savedAt).getTime();
        const cacheAgeHours = (cacheAge / (1000 * 60 * 60)).toFixed(1);
        console.log(`发现缓存: ${cached.tasks.length} 个任务 (${cacheAgeHours}小时前保存)`);
        console.log(`  参数: withinDays=${cached.withinDays}`);
        console.log(`  跳过 API 扫描，直接使用缓存。如需重新扫描请加 --rediscover`);
        discoveredTasks = cached.tasks;
      }
    }

    // 无缓存或强制重新扫描 — 扫描全部符合条件的任务
    if (!discoveredTasks) {
      if (opts.rediscover) {
        console.log('强制重新扫描任务列表...');
      }
      discoveredTasks = await discoverEligibleTasks({
        maxTasks: 99999,  // 不限制，全部扫描并缓存
        withinDays: opts.withinDays,
        maxPages: batchConfig.maxScanPages || 50,
      });

      // 保存发现结果到独立缓存文件
      if (discoveredTasks.length > 0) {
        writeJson(discoveredTasksPath, {
          savedAt: timestamp(),
          withinDays: opts.withinDays,
          totalFound: discoveredTasks.length,
          tasks: discoveredTasks.map(t => ({
            task_id: String(t.task_id),
            task_name: t.task_name || '',
            end_date: t.end_date || '',
            task_status: t.task_status,
          })),
        });
        console.log(`发现结果已缓存至: ${discoveredTasksPath}`);
      }
    }

    if (discoveredTasks.length === 0) {
      console.log('未发现符合条件的任务，退出。');
      process.exit(0);
    }

    // 按 maxTasks 截取
    const tasksToUse = discoveredTasks.slice(0, opts.maxTasks);

    console.log(`\n使用 ${tasksToUse.length} 个任务 (共发现 ${discoveredTasks.length} 个):`);
    for (const t of tasksToUse) {
      console.log(`  - [${t.task_id}] ${t.task_name || '无名称'} (截止: ${t.end_date || '未知'})`);
    }

    batchState = createBatchState(tasksToUse, opts);
    saveBatchState(outputDir, batchState);
    log('INFO', 'DISCOVERY_DONE', { count: tasksToUse.length, totalFound: discoveredTasks.length, fromCache: !opts.rediscover && discoveredTasks === discoveredTasks, batchId: batchState.batchId });
  }

  if (opts.dryRun) {
    console.log('\n[Dry Run] 任务发现完成，不执行采集。');
    console.log(`批次状态: ${join(outputDir, 'batch-state.json')}`);
    console.log(`任务缓存: ${discoveredTasksPath}`);
    console.log('后续运行将自动使用缓存，无需重新扫描。');
    process.exit(0);
  }

  // ── 阶段2: 初始化代理 + 浏览器池 ──

  let proxyManager = null;
  const proxyConfig = config.proxy || {};

  if (opts.useProxy || proxyConfig.enabled) {
    console.log('\n── 阶段2a: 初始化代理管理器 ──');
    try {
      proxyManager = new ProxyManager({
        clashApiUrl: proxyConfig.clashApiUrl,
        clashProxyUrl: proxyConfig.clashProxyUrl,
        clashSecret: proxyConfig.clashSecret,
        groupName: proxyConfig.groupName,
        useGlobalMode: proxyConfig.useGlobalMode,
        rotateEvery: proxyConfig.rotateEvery,
        rotateOnErrorCount: proxyConfig.rotateOnErrorCount,
      });
      await proxyManager.initialize();
    } catch (err) {
      console.error(`代理初始化失败: ${err.message}`);
      console.log('将以无代理模式继续运行...');
      proxyManager = null;
    }
  }

  // ── 速度优化：代理 + 多账号启用时缩短请求间隔 ──
  if (proxyManager) {
    const originalInterval = config.requestInterval;
    config.requestInterval = Math.max(800, Math.floor(originalInterval * 0.5));
    console.log(`[速度优化] 代理已启用，请求间隔: ${originalInterval}ms → ${config.requestInterval}ms`);
  }

  console.log('\n── 阶段2b: 初始化浏览器池 ──');
  const proxyUrl = proxyManager ? proxyManager.getProxyUrl() : null;
  const pool = new BrowserPool(opts.concurrency, {}, proxyUrl);
  await pool.initialize();

  const batchStartTime = Date.now();

  // 优雅退出处理
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('\n收到退出信号，正在保存状态并关闭...');
    log('WARN', 'BATCH_INTERRUPTED', { batchId: batchState?.batchId });
    saveBatchState(outputDir, batchState);
    await pool.destroyAll();
    if (proxyManager) await proxyManager.cleanup();
    console.log('状态已保存，可通过 --resume 恢复。');
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  try {
    // ── 阶段3: 逐任务采集 ──

    console.log('\n── 阶段3: 逐任务采集 ──');
    const tasksToProcess = batchState.discoveredTasks.filter(t => {
      const status = batchState.taskStatus[t.task_id]?.status;
      return status === 'pending' || status === 'in_progress';
    });

    console.log(`待处理任务: ${tasksToProcess.length} 个`);

    for (const task of tasksToProcess) {
      const taskId = String(task.task_id);
      batchState.taskStatus[taskId].status = 'in_progress';
      saveBatchState(outputDir, batchState);

      // 每个新任务前切换代理节点（分散 IP 压力）
      if (proxyManager) {
        try { await proxyManager.rotateNode(); } catch {}
      }

      // 轮换账号（分散请求压力）
      if (accountManager && tasksToProcess.indexOf(task) > 0) {
        accountManager.rotate();
      }

      const result = await processTask(task, pool, outputDir, { ...opts, proxyManager });

      batchState.taskStatus[taskId].totalArticles = result.totalArticles;
      batchState.taskStatus[taskId].successCount = result.successCount;
      batchState.taskStatus[taskId].failedCount = result.failedCount;
      batchState.taskStatus[taskId].failureRate = result.failureRate || 0;
      batchState.taskStatus[taskId].startTime = result.startTime;
      batchState.taskStatus[taskId].durationMs = result.durationMs;
      batchState.taskStatus[taskId].avgArticleDurationMs = result.avgArticleDurationMs;
      batchState.taskStatus[taskId].status = result.failedCount > 0 ? 'completed_with_errors' : 'completed';
      saveBatchState(outputDir, batchState);

      // 任务间延迟
      await sleepWithJitter(config.taskInterval || 3000);
    }

    // ── 阶段4: 智能重试 ──

    console.log('\n── 阶段4: 智能重试 ──');
    const tasksNeedingRetry = batchState.discoveredTasks.filter(t => {
      const ts = batchState.taskStatus[t.task_id];
      return ts && ts.status === 'completed_with_errors' && ts.failedCount > 0;
    });

    if (tasksNeedingRetry.length === 0) {
      console.log('所有任务均无需重试。');
    } else {
      console.log(`${tasksNeedingRetry.length} 个任务需要评估重试`);
      for (const task of tasksNeedingRetry) {
        await smartRetry(task, pool, outputDir, batchState, { ...opts, proxyManager });
        saveBatchState(outputDir, batchState);
      }
    }

    // ── 阶段5: 汇总报告 ──

    const batchDuration = Date.now() - batchStartTime;

    console.log('\n── 阶段5: 汇总报告 ──');
    console.log('╔══════════════════════════════════════════════════════════╗');
    console.log(`║  批次: ${batchState.batchId}`);
    console.log('╠══════════════════════════════════════════════════════════╣');

    let totalArticles = 0, totalSuccess = 0, totalFailed = 0;
    let totalTaskDuration = 0;
    const statusSummary = { completed: 0, retry_skipped: 0, failed: 0, pending: 0 };

    for (const t of batchState.discoveredTasks) {
      const ts = batchState.taskStatus[t.task_id];
      totalArticles += ts.totalArticles;
      totalSuccess += ts.successCount;
      totalFailed += ts.failedCount;
      totalTaskDuration += ts.durationMs || 0;
      const s = ts.status === 'completed_with_errors' ? 'completed' : ts.status;
      statusSummary[s] = (statusSummary[s] || 0) + 1;
    }

    console.log(`║  任务总计: ${batchState.discoveredTasks.length}`);
    console.log(`║    完成: ${statusSummary.completed}, 跳过重试: ${statusSummary.retry_skipped}, 失败: ${statusSummary.failed}, 待处理: ${statusSummary.pending}`);
    console.log(`║  文章总计: ${totalArticles}`);
    console.log(`║    成功: ${totalSuccess}, 失败: ${totalFailed}`);
    if (totalArticles > 0) {
      console.log(`║    总体成功率: ${(totalSuccess / totalArticles * 100).toFixed(1)}%`);
    }
    console.log('╠══════════════════════════════════════════════════════════╣');
    console.log(`║  总耗时: ${formatDuration(batchDuration)}`);
    if (totalSuccess > 0 && batchDuration > 0) {
      const rate = (totalSuccess / (batchDuration / 60000)).toFixed(1);
      const avgMs = Math.round(totalTaskDuration / totalSuccess);
      console.log(`║  平均速率: ${rate} 篇/分钟`);
      console.log(`║  平均耗时: ${formatDuration(avgMs)}/篇`);
    }
    // 每个任务的耗时明细
    console.log('╠══════════════════════════════════════════════════════════╣');
    console.log('║  各任务耗时:');
    for (const t of batchState.discoveredTasks) {
      const ts = batchState.taskStatus[t.task_id];
      if (ts.durationMs) {
        const taskRate = ts.durationMs > 0 ? (ts.successCount / (ts.durationMs / 60000)).toFixed(1) : '0';
        console.log(`║    ${(t.task_name || t.task_id).slice(0, 28).padEnd(28)} ${formatDuration(ts.durationMs).padStart(8)} | ${ts.successCount}/${ts.totalArticles}篇 | ${taskRate}篇/分`);
      }
    }
    // 账号使用统计
    if (accountManager) {
      console.log('╠══════════════════════════════════════════════════════════╣');
      console.log('║  账号使用统计:');
      for (const acc of accountManager.getStatusSummary()) {
        const status = acc.disabled ? '(禁用)' : acc.active ? '(当前)' : '';
        console.log(`║    ${acc.name.padEnd(16)} 请求: ${String(acc.totalRequests).padStart(5)} | 错误: ${String(acc.totalErrors).padStart(4)} (${acc.errorRate}) ${status}`);
      }
    }
    console.log('╚══════════════════════════════════════════════════════════╝');

    // 将耗时写入 batch-state
    batchState.timing = {
      totalDurationMs: batchDuration,
      totalDuration: formatDuration(batchDuration),
      avgRatePerMin: batchDuration > 0 ? parseFloat((totalSuccess / (batchDuration / 60000)).toFixed(1)) : 0,
    };
    saveBatchState(outputDir, batchState);
    log('INFO', 'BATCH_DONE', { batchId: batchState.batchId, totalTasks: batchState.discoveredTasks.length, totalArticles, totalSuccess, totalFailed, durationMs: batchDuration, avgRatePerMin: batchState.timing.avgRatePerMin });
    console.log(`\n批次状态已保存至: ${join(outputDir, 'batch-state.json')}`);

  } finally {
    await pool.destroyAll();
    if (proxyManager) await proxyManager.cleanup();
  }
}

main().catch(err => {
  console.error('批量采集失败:', err);
  process.exit(1);
});
