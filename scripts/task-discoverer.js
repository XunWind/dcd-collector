/**
 * 任务发现器
 * 多页扫描任务列表，按日期过滤，返回最近完成的任务
 */

import { getTaskList, isTaskRecentlyCompleted, sleepWithJitter, config } from './api-client.js';

/**
 * 发现符合条件的最近完成任务
 * @param {Object} options - 选项
 * @param {number} options.maxTasks - 最大任务数（默认40）
 * @param {number} options.startPage - 起始页码（默认1）
 * @param {number} options.pageSize - 每页数量（默认12）
 * @param {number} options.maxPages - 最大扫描页数（默认50）
 * @param {number} options.withinDays - 任务结束天数范围（默认7）
 * @returns {Promise<Array>} 符合条件的任务列表，按 end_date 降序
 */
export async function discoverEligibleTasks(options = {}) {
  const {
    maxTasks = 40,
    startPage = 1,
    pageSize = 12,
    maxPages = 50,
    withinDays = 7,
  } = options;

  const eligible = [];
  let consecutiveEmptyPages = 0;
  let page = startPage;

  console.log(`[TaskDiscoverer] 开始扫描任务列表（范围: ${withinDays}天内完成，最多取 ${maxTasks} 个）`);

  while (page < startPage + maxPages) {
    let taskList;
    try {
      taskList = await getTaskList(page, pageSize);
    } catch (err) {
      console.error(`[TaskDiscoverer] 第 ${page} 页获取失败: ${err.message}`);
      break;
    }

    // 空页面 → 停止
    if (!taskList || taskList.length === 0) {
      console.log(`[TaskDiscoverer] 第 ${page} 页为空，停止扫描`);
      break;
    }

    let foundThisPage = 0;
    for (const task of taskList) {
      if (isTaskRecentlyCompleted(task, withinDays)) {
        eligible.push(task);
        foundThisPage++;
      }
    }

    if (foundThisPage > 0) {
      consecutiveEmptyPages = 0;
      console.log(`[TaskDiscoverer] 第 ${page} 页: 找到 ${foundThisPage} 个符合条件的任务（累计 ${eligible.length}）`);
    } else {
      consecutiveEmptyPages++;
      console.log(`[TaskDiscoverer] 第 ${page} 页: 无符合条件的任务（连续空页: ${consecutiveEmptyPages}）`);
    }

    // 提前终止：连续3页无结果 且 已找到足够任务
    if (consecutiveEmptyPages >= 3 && eligible.length >= maxTasks) {
      console.log(`[TaskDiscoverer] 连续 ${consecutiveEmptyPages} 页无结果且已找到 ${eligible.length} 个任务，提前停止`);
      break;
    }

    // 连续5页无结果 → 强制停止（即使任务数不够）
    if (consecutiveEmptyPages >= 5) {
      console.log(`[TaskDiscoverer] 连续 ${consecutiveEmptyPages} 页无结果，停止扫描`);
      break;
    }

    page++;

    // 页间延迟
    if (page < startPage + maxPages) {
      await sleepWithJitter(config.requestInterval);
    }
  }

  // 按 end_date 降序排序
  eligible.sort((a, b) => {
    const dateA = new Date((a.end_date || '').replace(/\//g, '-'));
    const dateB = new Date((b.end_date || '').replace(/\//g, '-'));
    return dateB - dateA;
  });

  // 取前 maxTasks 个
  const result = eligible.slice(0, maxTasks);

  console.log(`[TaskDiscoverer] 扫描完成: 共扫描 ${page - startPage} 页，找到 ${eligible.length} 个符合条件的任务，取前 ${result.length} 个`);

  return result;
}
