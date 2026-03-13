#!/usr/bin/env node
/**
 * 懂车帝文章采集主脚本
 * 完整采集流程：任务列表 -> 任务详情 -> 文章列表 -> 文章详情
 */

import { Command } from 'commander';
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  getTaskList,
  getTaskDetail,
  getTaskArticles,
  getAllTaskArticles,
  isTaskEligible,
  sleepWithJitter,
  config
} from './api-client.js';
import {
  fetchArticleDetail,
  classifyArticlesByReadCount
} from './article-fetcher.js';

const program = new Command();

// 存储已采集的文章 ID（用于增量采集）
const collectedArticleIds = new Set();

/**
 * 加载已采集的文章 ID
 */
function loadCollectedArticleIds(outputDir) {
  try {
    const recordFile = join(outputDir, 'collected_articles.json');
    if (existsSync(recordFile)) {
      const data = JSON.parse(readFileSync(recordFile, 'utf-8'));
      data.forEach(id => collectedArticleIds.add(id));
      console.log(`已加载 ${collectedArticleIds.size} 条已采集记录`);
    }
  } catch (err) {
    console.warn('加载已采集记录失败:', err.message);
  }
}

/**
 * 保存已采集的文章 ID
 */
function saveCollectedArticleIds(outputDir) {
  try {
    const recordFile = join(outputDir, 'collected_articles.json');
    writeFileSync(recordFile, JSON.stringify([...collectedArticleIds], null, 2));
  } catch (err) {
    console.warn('保存采集记录失败:', err.message);
  }
}

/**
 * 创建任务输出目录
 */
function createTaskDirectory(outputDir, taskId) {
  const taskDir = join(outputDir, taskId);
  const positiveDir = join(taskDir, 'positive');
  const negativeDir = join(taskDir, 'negative');
  
  if (!existsSync(positiveDir)) {
    mkdirSync(positiveDir, { recursive: true });
  }
  if (!existsSync(negativeDir)) {
    mkdirSync(negativeDir, { recursive: true });
  }
  
  return { taskDir, positiveDir, negativeDir };
}

/**
 * 保存文章数据
 * @param {Object} article - 文章数据 (支持 API 格式或抓取器格式)
 * @param {Object} directories - 目录配置
 * @param {Object} taskInfo - 任务信息
 * @param {string} articleId - 文章 ID
 */
function saveArticle(article, directories, taskInfo, articleId) {
  const { positiveDir, negativeDir } = directories;
  
  // 支持两种数据格式:
  // 1. API 返回格式: {title, content, avatar_urls, content_url, user_name, ...}
  // 2. 抓取器格式: {articleId, title, content, contentHtml, readCount, ...}
  
  const id = articleId || article.articleId || article.article_id || '';
  const title = article.title || '';
  const content = article.content || '';
  const contentHtml = article.contentHtml || article.content_html || '';
  const readCount = article.readCount || article.read_count || 0;
  const publishTime = article.publishTime || article.publish_time || '';
  const author = article.author || article.user_name || '';
  const url = article.url || article.content_url || '';
  const avatarUrls = article.avatarUrls || article.avatar_urls || [];
  
  // 构建文章数据
  const articleData = {
    article_id: id,
    title: title,
    content: content,
    content_html: contentHtml,
    avatar_urls: avatarUrls,
    read_count: readCount,
    publish_time: publishTime,
    author: author,
    content_url: url,
    task_info: {
      task_id: taskInfo.taskId,
      task_name: taskInfo.taskName,
      task_rules: taskInfo.taskRules,
      series_id: taskInfo.seriesId,
      series_name: taskInfo.seriesName,
      promo_terms: taskInfo.promoTerms
    },
    collected_at: new Date().toISOString()
  };
  
  // 根据阅读量选择目录 (如果没有阅读量，默认保存到 positive)
  let targetDir;
  if (readCount > 100) {
    targetDir = positiveDir;
  } else if (readCount < 20 && readCount > 0) {
    targetDir = negativeDir;
  } else {
    // 没有阅读量数据或阅读量在 20-100 之间，默认保存到 positive
    targetDir = positiveDir;
  }
  
  const filePath = join(targetDir, `${id}.json`);
  writeFileSync(filePath, JSON.stringify(articleData, null, 2), 'utf-8');
  
  // 记录已采集
  collectedArticleIds.add(id);
  
  return true;
}

/**
 * 保存任务信息
 */
function saveTaskInfo(directories, taskInfo) {
  const { taskDir } = directories;
  const filePath = join(taskDir, 'task_info.json');
  writeFileSync(filePath, JSON.stringify(taskInfo, null, 2), 'utf-8');
}

/**
 * 采集单个任务的所有文章
 */
async function collectTask(task, options) {
  const { outputDir, useProxy, maxArticles = 0 } = options;
  const taskId = task.task_id;
  
  console.log(`\n========== 开始采集任务: ${task.task_name || taskId} ==========`);
  console.log(`任务 ID: ${taskId}`);
  console.log(`结束日期: ${task.end_date}`);
  
  // 1. 获取任务详情
  console.log('获取任务详情...');
  let taskDetail;
  try {
    taskDetail = await getTaskDetail(taskId);
    await sleepWithJitter(config.requestInterval);
  } catch (err) {
    console.error('获取任务详情失败:', err.message);
    return { success: false, error: err.message };
  }
  
  if (!taskDetail) {
    console.warn('任务详情为空，跳过');
    return { success: false, error: 'Empty task detail' };
  }
  
  // 提取关键信息（适配新数据结构）
  const taskInfo = {
    taskId,
    taskName: taskDetail.title || task.task_name,
    taskRules: taskDetail.task_rules ? JSON.stringify(taskDetail.task_rules) : '',
    seriesId: taskDetail.car_series?.map(s => s.id).join(',') || '',
    seriesName: taskDetail.car_series?.map(s => s.name).join(',') || '',
    carSeries: taskDetail.car_series || [],
    award: taskDetail.award || '',
    taskTime: taskDetail.task_time || '',
    endDate: task.end_date,
    mySubmittedCount: taskDetail.my_submitted_count || 0,
    auditPass: taskDetail.audit_pass || 0
  };
  
  console.log(`关联车系: ${taskInfo.seriesName}`);
  console.log(`内容要求: ${taskInfo.taskRules.substring(0, 100)}...`);
  console.log(`我的投稿: ${taskInfo.mySubmittedCount} | 审核通过: ${taskInfo.auditPass}`);
  
  // 创建目录结构
  const directories = createTaskDirectory(outputDir, taskId);
  saveTaskInfo(directories, taskInfo);
  
  // 2. 获取任务下所有文章（自动分页）
  console.log('获取任务文章列表（全量）...');
  let allArticles = [];
  try {
    allArticles = await getAllTaskArticles(taskId, 20, (current, total, page) => {
      // 进度回调
    });
  } catch (err) {
    console.error('获取文章列表失败:', err.message);
    return { success: false, error: err.message };
  }
  
  // 3. 筛选图文内容（content_type = "4" 表示图文）
  let textImageArticles = allArticles.filter(a => a.content_type === "4" || a.content_type === 4);
  console.log(`其中图文内容: ${textImageArticles.length} 篇`);
  
  // 应用最大采集数量限制
  if (maxArticles > 0 && textImageArticles.length > maxArticles) {
    console.log(`限制采集前 ${maxArticles} 篇文章（--max-articles=${maxArticles}）`);
    textImageArticles = textImageArticles.slice(0, maxArticles);
  }
  
  // 4. 采集文章详情
  let successCount = 0;
  let skipCount = 0;
  let errorCount = 0;
  
  for (let i = 0; i < textImageArticles.length; i++) {
    const article = textImageArticles[i];
    
    // 从 content_url 提取文章 ID
    // URL 格式: https://www.dongchedi.com/article/7391234567890123456
    let articleId = '';
    const contentUrl = article.content_url || '';
    const match = contentUrl.match(/\/article\/(\d+)/);
    if (match) {
      articleId = match[1];
    }
    
    if (!articleId) {
      console.log(`\n[${i + 1}/${textImageArticles.length}] 无法提取文章ID: ${contentUrl}`);
      errorCount++;
      continue;
    }
    
    console.log(`\n[${i + 1}/${textImageArticles.length}] 处理文章: ${article.title || articleId}`);
    
    // 增量采集检查
    if (collectedArticleIds.has(articleId)) {
      console.log('文章已采集过，跳过');
      skipCount++;
      continue;
    }
    
    try {
      // 抓取文章详情
      let articleDetail;
      try {
        articleDetail = await fetchArticleDetail(articleId, { useProxy });
      } catch (fetchErr) {
        // 如果抓取失败，使用 API 返回的基础数据作为备选
        console.log(`文章详情抓取失败，使用 API 基础数据: ${fetchErr.message}`);
        articleDetail = {
          ...article,
          articleId: articleId
        };
      }
      
      // 保存文章
      const saved = saveArticle(articleDetail, directories, taskInfo, articleId);
      if (saved) {
        console.log(`✓ 保存成功 [阅读量: ${articleDetail.readCount || articleDetail.read_count || 0}]`);
        successCount++;
      } else {
        console.log(`○ 跳过保存 [阅读量: ${articleDetail.readCount || articleDetail.read_count || 0}]`);
        skipCount++;
      }
      
      // 请求间隔（2s + 随机抖动）
      if (i < textImageArticles.length - 1) {
        await sleepWithJitter(config.requestInterval);
      }
    } catch (err) {
      console.error(`✗ 处理失败:`, err.message);
      errorCount++;
      
      // 失败后等待更长时间
      await sleepWithJitter(config.requestInterval * 2);
    }
  }
  
  // 保存采集记录
  saveCollectedArticleIds(outputDir);
  
  console.log(`\n========== 任务采集完成: ${taskInfo.taskName} ==========`);
  console.log(`成功: ${successCount} | 跳过: ${skipCount} | 失败: ${errorCount}`);
  
  return {
    success: true,
    taskId,
    total: textImageArticles.length,
    successCount,
    skipCount,
    errorCount
  };
}

/**
 * 主采集流程
 */
async function main(options) {
  const { page = 1, limit = 12, maxArticles = 0, outputDir = config.outputDir, useProxy = false } = options;
  
  console.log('========================================');
  console.log('懂车帝文章数据采集器');
  console.log('========================================');
  console.log(`输出目录: ${outputDir}`);
  console.log(`使用代理: ${useProxy ? '是' : '否'}`);
  console.log(`起始页码: ${page}`);
  console.log(`每页数量: ${limit}`);
  console.log('========================================\n');
  
  // 创建输出目录
  if (!existsSync(outputDir)) {
    mkdirSync(outputDir, { recursive: true });
  }
  
  // 加载已采集记录
  loadCollectedArticleIds(outputDir);
  
  // 获取任务列表
  console.log('获取任务列表...');
  let tasks;
  try {
    tasks = await getTaskList(page, limit);
    console.log(`获取到 ${tasks.length} 个任务\n`);
  } catch (err) {
    console.error('获取任务列表失败:', err.message);
    process.exit(1);
  }
  
  // 筛选符合条件的任务
  const eligibleTasks = tasks.filter(isTaskEligible);
  console.log(`符合采集条件的任务: ${eligibleTasks.length} 个`);
  console.log(`筛选条件: 任务状态=已结束, 结束日期+7天 < 今天\n`);
  
  if (eligibleTasks.length === 0) {
    console.log('没有符合条件的任务，退出');
    process.exit(0);
  }
  
  // 采集每个任务
  const results = [];
  for (let i = 0; i < eligibleTasks.length; i++) {
    const task = eligibleTasks[i];
    console.log(`\n[任务 ${i + 1}/${eligibleTasks.length}]`);
    
    const result = await collectTask(task, { outputDir, useProxy, maxArticles });
    results.push(result);
    
    // 任务间间隔（3s）
    if (i < eligibleTasks.length - 1) {
      console.log(`\n等待 ${config.taskInterval}ms 后继续下一个任务...`);
      await sleepWithJitter(config.taskInterval);
    }
  }
  
  // 汇总统计
  console.log('\n========================================');
  console.log('采集完成！汇总统计:');
  console.log('========================================');
  const totalSuccess = results.reduce((sum, r) => sum + (r.successCount || 0), 0);
  const totalErrors = results.reduce((sum, r) => sum + (r.errorCount || 0), 0);
  console.log(`总任务数: ${results.length}`);
  console.log(`总成功: ${totalSuccess}`);
  console.log(`总失败: ${totalErrors}`);
  console.log(`输出目录: ${outputDir}`);
  console.log('========================================');
}

// CLI 配置
program
  .name('collect')
  .description('懂车帝文章数据采集器\n\n提示: 已完成任务通常从第20页开始，建议从 --page 20 开始采集')
  .option('-p, --page <number>', '起始页码（从1开始, 建议从20开始采集已完成任务）', '1')
  .option('-l, --limit <number>', '每页任务数', '12')
  .option('-o, --output <path>', '输出目录', config.outputDir)
  .option('-m, --max-articles <number>', '每个任务最多采集文章数（0=不限制）', '0')
  .option('--use-proxy', '使用代理抓取文章详情', false)
  .parse();

const options = program.opts();

// 运行主程序
main({
  page: parseInt(options.page),
  limit: parseInt(options.limit),
  maxArticles: parseInt(options.maxArticles),
  outputDir: options.output,
  useProxy: options.useProxy
}).catch(err => {
  console.error('程序执行出错:', err);
  process.exit(1);
});
