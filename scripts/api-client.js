#!/usr/bin/env node
/**
 * 懂车帝 API 客户端
 * 封装任务列表、任务详情、文章列表等接口调用
 */

import axios from 'axios';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAuthenticatedHeaders, tryGetAuthenticatedHeaders, fetchAadvid } from './auth-helper.js';
import { AccountManager } from './account-manager.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

// 加载配置
let config;
try {
  const configPath = join(__dirname, '..', 'config.json');
  config = JSON.parse(readFileSync(configPath, 'utf-8'));
} catch (err) {
  console.error('读取配置文件失败，请检查 config.json:', err.message);
  process.exit(1);
}

// ─── 多账号管理器 ───────────────────────────────────────────
// 使用 config.accounts 中的预配置 cookie + aadvid，跳过 fetchAadvid 调用

let accountManager = null;

if (config.accounts && config.accounts.length > 0) {
  accountManager = new AccountManager(config.accounts);
} else if (config.cookie) {
  // 向后兼容：单 cookie 模式（不推荐）
  accountManager = new AccountManager([{ name: 'default', aadvid: '', cookie: config.cookie }]);
}

/**
 * 获取认证请求头 + aadvid（通过账号管理器）
 * 使用预配置的 aadvid，不调用 fetchAadvid API
 * @returns {Promise<{headers: Object, aadvid: string}>}
 */
async function getAuthHeaders() {
  if (accountManager) {
    const cookie = accountManager.getCookie();
    const aadvid = accountManager.getAadvid();
    const headers = await getAuthenticatedHeaders(cookie, aadvid || null);
    return { headers, aadvid: aadvid || headers['aadvid'] || '' };
  }
  // 无账号配置时回退到旧流程
  const headers = await tryGetAuthenticatedHeaders();
  if (!headers) throw new Error('认证失败，请在 config.json 中配置 accounts');
  const aadvid = await fetchAadvid(headers);
  return { headers, aadvid: aadvid || '' };
}

/**
 * 延时函数
 */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * 带抖动的延时
 */
async function sleepWithJitter(baseMs) {
  const jitter = Math.floor(Math.random() * (config.jitter || 500));
  await sleep(baseMs + jitter);
}

/**
 * 获取任务列表
 * @param {number} page - 页码（从1开始）
 * @param {number} limit - 每页数量
 * @returns {Promise<Array>} 任务列表
 */
export async function getTaskList(page = 1, limit = 12) {
  try {
    const { headers, aadvid } = await getAuthHeaders();
    const url = `${config.apiBaseUrl}/motor/ad/match_talent_api/task/square/task/list?aadvid=${aadvid}`;
    
    const data = {
      page_num: page,
      page_size: limit
    };
    
    const response = await axios.post(url, data, {
      headers,
      timeout: 30000
    });

    if (response.data && response.data.status === 0 && response.data.message === 'success') {
      if (accountManager) accountManager.onSuccess();
      return response.data.data?.task_list || [];
    }

    console.warn('获取任务列表失败:', response.data?.message || '未知错误');
    return [];
  } catch (err) {
    if (accountManager) accountManager.onError();
    console.error('请求任务列表出错:', err.message);
    throw err;
  }
}

/**
 * 获取任务详情
 * @param {string} taskId - 任务 ID
 * @returns {Promise<Object>} 任务详情
 */
export async function getTaskDetail(taskId) {
  try {
    const { headers, aadvid } = await getAuthHeaders();
    const url = `${config.apiBaseUrl}/motor/ad/match_talent_api/task/square/task/detail?aadvid=${aadvid}&task_id=${taskId}`;
    
    const response = await axios.get(url, {
      headers,
      timeout: 30000
    });

    if (response.data && response.data.status === 0 && response.data.message === 'success') {
      if (accountManager) accountManager.onSuccess();
      return response.data.data;
    }

    console.warn(`获取任务详情失败 [${taskId}]:`, response.data?.message || '未知错误');
    return null;
  } catch (err) {
    if (accountManager) accountManager.onError();
    console.error(`请求任务详情出错 [${taskId}]:`, err.message);
    throw err;
  }
}

/**
 * 获取任务下的文章列表（精选图文）
 * @param {string} taskId - 任务 ID
 * @param {number} page - 页码（从1开始）
 * @param {number} limit - 每页数量
 * @returns {Promise<Object>} { list: 文章列表, total: 总数, hasMore: 是否还有更多 }
 */
export async function getTaskArticles(taskId, page = 1, limit = 10) {
  try {
    const { headers, aadvid } = await getAuthHeaders();
    const url = `${config.apiBaseUrl}/motor/ad/match_talent_api/task/square/task/content/detail?aadvid=${aadvid}`;
    
    const data = {
      task_id: taskId,
      page_num: page,
      page_size: limit
    };
    
    const response = await axios.post(url, data, {
      headers,
      timeout: 30000
    });

    if (response.data && response.data.status === 0 && response.data.message === 'success') {
      if (accountManager) accountManager.onSuccess();
      const respData = response.data.data || {};
      const list = respData.task_list || [];
      // 尝试不同的总数字段名
      const total = respData.total_count || respData.total || list.length;
      const hasMore = list.length === limit && (page * limit) < total;
      
      return { list, total, hasMore, page };
    }
    
    console.warn(`获取任务文章列表失败 [${taskId}]:`, response.data?.message || '未知错误');
    return { list: [], total: 0, hasMore: false, page };
  } catch (err) {
    if (accountManager) accountManager.onError();
    console.error(`请求任务文章列表出错 [${taskId}]:`, err.message);
    throw err;
  }
}

/**
 * 获取任务下的所有文章（自动分页）
 * @param {string} taskId - 任务 ID
 * @param {number} pageSize - 每页数量（默认50）
 * @param {Function} onProgress - 进度回调 (current, total, page)
 * @returns {Promise<Array>} 所有文章列表
 */
export async function getAllTaskArticles(taskId, pageSize = 50, onProgress = null) {
  const allArticles = [];
  let page = 1;
  let hasMore = true;
  let total = 0;
  
  console.log(`开始获取任务 [${taskId}] 的所有文章...`);
  
  while (hasMore) {
    const result = await getTaskArticles(taskId, page, pageSize);
    
    if (page === 1) {
      total = result.total;
      console.log(`任务共有 ${total} 篇文章，每页 ${pageSize} 篇，预计 ${Math.ceil(total/pageSize)} 页`);
    }
    
    if (result.list.length > 0) {
      allArticles.push(...result.list);
      
      // 每5页或最后一页输出进度
      if (page % 5 === 0 || !result.hasMore) {
        const percent = ((allArticles.length / total) * 100).toFixed(1);
        console.log(`进度: ${allArticles.length}/${total} (${percent}%) - 第 ${page} 页`);
      }
      
      if (onProgress) {
        onProgress(allArticles.length, total, page);
      }
    }
    
    hasMore = result.hasMore;
    
    if (hasMore) {
      page++;
      // 请求间隔 + 随机抖动（1-2秒）
      await sleepWithJitter(1000);
    }
  }
  
  console.log(`✅ 全部获取完成！共 ${allArticles.length} 篇文章`);
  return allArticles;
}

/**
 * 检查任务是否符合采集条件
 * @param {Object} task - 任务对象
 * @returns {boolean} 是否符合条件
 */
export function isTaskEligible(task) {
  // 只采集已完成的任务（task_status = 2）
  if (task.task_status !== 2) {
    return false;
  }

  return true;
}

/**
 * 检查任务是否为已完成且结束时间已超过 N 天的任务
 * 条件: task_status === 2 且 end_date + withinDays < 今天
 * @param {Object} task - 任务对象
 * @param {number} withinDays - 结束后需经过的天数（默认7天）
 * @returns {boolean} 是否符合条件
 */
export function isTaskRecentlyCompleted(task, withinDays = 7) {
  if (task.task_status !== 2) return false;
  if (!task.end_date) return false;
  const endDate = new Date(task.end_date.replace(/\//g, '-'));
  if (isNaN(endDate.getTime())) return false;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const diffDays = (today - endDate) / (1000 * 60 * 60 * 24);
  return diffDays > withinDays;
}

/**
 * 获取代理配置（用于文章详情抓取）
 * @returns {string|null} 代理 URL
 */
export function getProxy() {
  if (!config.proxyPool || config.proxyPool.length === 0) {
    return null;
  }
  const index = Math.floor(Math.random() * config.proxyPool.length);
  return config.proxyPool[index];
}

export { config, sleepWithJitter, accountManager };
