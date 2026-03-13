#!/usr/bin/env node
/**
 * 文章详情抓取器
 * 使用 Playwright 抓取文章详情页，支持代理
 */

import { chromium } from 'playwright';
import { config, getProxy } from './api-client.js';

/**
 * 抓取文章详情
 * @param {string} articleId - 文章 ID
 * @param {Object} options - 选项
 * @param {boolean} options.useProxy - 是否使用代理
 * @param {number} options.timeout - 超时时间（毫秒）
 * @returns {Promise<Object>} 文章详情
 */
export async function fetchArticleDetail(articleId, options = {}) {
  const { useProxy = false, timeout = 60000 } = options;
  const articleUrl = `${config.articleBaseUrl}/article/${articleId}`;
  
  console.log(`正在抓取文章: ${articleUrl}`);

  const launchOptions = {
    headless: true,
    args: [
      '--disable-gpu',
      '--no-sandbox',
      '--disable-software-rasterizer',
      '--disable-dev-shm-usage',
      '--disable-features=UseDBus,GlobalShortcuts',
    ],
  };

  // 配置代理
  if (useProxy) {
    const proxy = getProxy();
    if (proxy) {
      console.log(`使用代理: ${proxy}`);
      launchOptions.proxy = { server: proxy };
    }
  }

  const browser = await chromium.launch(launchOptions);
  
  try {
    const context = await browser.newContext({
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
      viewport: { width: 1920, height: 1080 },
    });

    const page = await context.newPage();

    // 设置超时
    page.setDefaultTimeout(timeout);
    page.setDefaultNavigationTimeout(timeout);

    // 导航到文章页
    const response = await page.goto(articleUrl, {
      waitUntil: 'networkidle',
      timeout: timeout,
    });

    if (!response || response.status() !== 200) {
      throw new Error(`页面加载失败: HTTP ${response?.status() || 'unknown'}`);
    }

    // 等待页面加载完成
    await page.waitForLoadState('domcontentloaded');
    
    // 额外等待动态内容加载
    await page.waitForTimeout(3000);

    // 提取文章数据
    const articleData = await page.evaluate(() => {
      const result = {
        title: '',
        content: '',
        readCount: 0,
        publishTime: '',
        author: '',
        rawData: null
      };

      // 尝试从 window 全局变量获取数据（懂车帝通常在此存储数据）
      if (window.__INITIAL_STATE__ || window._SSR_HYDRATED_DATA) {
        const data = window.__INITIAL_STATE__ || window._SSR_HYDRATED_DATA;
        result.rawData = data;
      }

      // 提取标题
      const titleSelectors = [
        'h1.title',
        'h1.article-title',
        '[data-testid="article-title"]',
        '.article-content h1',
        'h1'
      ];
      
      for (const selector of titleSelectors) {
        const el = document.querySelector(selector);
        if (el) {
          result.title = el.textContent.trim();
          break;
        }
      }

      // 提取正文内容
      const contentSelectors = [
        '.article-content',
        '[data-testid="article-content"]',
        '.content-wrapper',
        '#article-content',
        '.article-body'
      ];
      
      for (const selector of contentSelectors) {
        const el = document.querySelector(selector);
        if (el) {
          // 清理脚本和样式标签
          const clone = el.cloneNode(true);
          const scripts = clone.querySelectorAll('script, style, iframe');
          scripts.forEach(s => s.remove());
          
          // 提取纯文本内容
          result.content = clone.textContent.trim();
          
          // 也保留 HTML 结构
          result.contentHtml = el.innerHTML;
          break;
        }
      }

      // 提取阅读量
      const readCountSelectors = [
        '.read-count',
        '[data-testid="read-count"]',
        '.article-stats .read',
        '.meta .views'
      ];
      
      for (const selector of readCountSelectors) {
        const el = document.querySelector(selector);
        if (el) {
          const text = el.textContent.trim();
          // 解析数字（支持 "1.2万" 格式）
          const match = text.match(/(\d+\.?\d*)\s*万?/);
          if (match) {
            let count = parseFloat(match[1]);
            if (text.includes('万')) {
              count *= 10000;
            }
            result.readCount = Math.floor(count);
          }
          break;
        }
      }

      // 提取发布时间和作者（懂车帝文章页结构）
      // 先尝试从 info 容器获取
      const infoContainer = document.querySelector('[class*="details"] [class*="info"]') || 
                           document.querySelector('[class*="info"]:not([class*="comment"])');
      
      if (infoContainer) {
        const infoText = infoContainer.textContent || '';
        
        // 提取时间（格式: 2025-09-24）
        const timeMatch = infoText.match(/(\d{4}-\d{2}-\d{2})/);
        if (timeMatch) {
          result.publishTime = timeMatch[1];
        }
        
        // 提取作者（时间前面的文本）
        const timeEl = infoContainer.querySelector('[class*="time"]');
        if (timeEl) {
          // 获取 time 元素之前的文本
          let authorText = '';
          let prevNode = timeEl.previousSibling;
          while (prevNode) {
            if (prevNode.nodeType === Node.TEXT_NODE) {
              authorText = prevNode.textContent + authorText;
            } else if (prevNode.nodeType === Node.ELEMENT_NODE) {
              authorText = prevNode.textContent + authorText;
            }
            prevNode = prevNode.previousSibling;
          }
          result.author = authorText.replace(/\s+/g, '').trim() || 
                         infoText.split(timeMatch?.[0] || '202')[0].trim();
        } else {
          // 备选：直接从 info 文本中提取作者
          result.author = infoText.split(timeMatch?.[0] || '202')[0].replace('关注', '').trim();
        }
      }
      
      // 备选选择器
      if (!result.publishTime) {
        const timeSelectors = ['time', '[class*="time"]:not([class*="comment"])'];
        for (const selector of timeSelectors) {
          const el = document.querySelector(selector);
          if (el && /\d{4}-\d{2}-\d{2}/.test(el.textContent)) {
            result.publishTime = el.textContent.trim();
            break;
          }
        }
      }

      return result;
    });

    // 如果页面上没有提取到阅读量，尝试从 rawData 中解析
    if (articleData.readCount === 0 && articleData.rawData) {
      const rawReadCount = extractReadCountFromRawData(articleData.rawData);
      if (rawReadCount) {
        articleData.readCount = rawReadCount;
      }
    }

    return {
      articleId,
      url: articleUrl,
      ...articleData,
      fetchedAt: new Date().toISOString()
    };

  } catch (err) {
    console.error(`抓取文章失败 [${articleId}]:`, err.message);
    throw err;
  } finally {
    await browser.close();
  }
}

/**
 * 从原始数据中提取阅读量
 */
function extractReadCountFromRawData(data) {
  try {
    // 尝试不同的数据路径
    const paths = [
      'article.readCount',
      'article.info.readCount',
      'data.article.readCount',
      'article.stats.readCount'
    ];
    
    for (const path of paths) {
      const value = path.split('.').reduce((obj, key) => obj?.[key], data);
      if (value && typeof value === 'number') {
        return value;
      }
    }
  } catch (err) {
    // 忽略解析错误
  }
  return null;
}

/**
 * 批量抓取文章详情
 * @param {Array<string>} articleIds - 文章 ID 列表
 * @param {Object} options - 选项
 * @returns {Promise<Array>} 文章详情列表
 */
export async function batchFetchArticles(articleIds, options = {}) {
  const results = [];
  const errors = [];
  
  for (let i = 0; i < articleIds.length; i++) {
    const articleId = articleIds[i];
    console.log(`[${i + 1}/${articleIds.length}] 抓取文章: ${articleId}`);
    
    try {
      const article = await fetchArticleDetail(articleId, options);
      results.push(article);
      
      // 请求间隔 + 随机抖动（2s + 0-1s）
      if (i < articleIds.length - 1) {
        const delay = 2000 + Math.floor(Math.random() * 1000);
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    } catch (err) {
      console.error(`抓取失败 [${articleId}]:`, err.message);
      errors.push({ articleId, error: err.message });
      
      // 失败后等待更长时间再重试
      const delay = 5000 + Math.floor(Math.random() * 2000);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
  
  console.log(`批量抓取完成: 成功 ${results.length}, 失败 ${errors.length}`);
  return { results, errors };
}

/**
 * 根据阅读量分类文章
 * @param {Array<Object>} articles - 文章列表
 * @returns {Object} 分类结果
 */
export function classifyArticlesByReadCount(articles) {
  const positive = []; // 阅读量 > 100
  const negative = []; // 阅读量 < 20
  const neutral = [];  // 20 <= 阅读量 <= 100
  
  for (const article of articles) {
    const readCount = article.readCount || 0;
    
    if (readCount > 100) {
      positive.push(article);
    } else if (readCount < 20) {
      negative.push(article);
    } else {
      neutral.push(article);
    }
  }
  
  return { positive, negative, neutral };
}

/**
 * 使用已有 Page 对象抓取文章详情（用于浏览器池模式）
 * 不启动/关闭浏览器，由调用方管理生命周期
 * @param {import('playwright').Page} page - 已有的 Playwright Page 对象
 * @param {string} articleId - 文章 ID
 * @param {Object} options - 选项
 * @param {number} options.timeout - 超时时间（毫秒，默认 60000）
 * @returns {Promise<Object>} 文章详情
 */
export async function fetchArticleWithPage(page, articleId, options = {}) {
  const { timeout = 60000 } = options;
  const articleUrl = `${config.articleBaseUrl}/article/${articleId}`;

  // 设置超时
  page.setDefaultTimeout(timeout);
  page.setDefaultNavigationTimeout(timeout);

  // 导航到文章页（使用 domcontentloaded 替代 networkidle，更快）
  const response = await page.goto(articleUrl, {
    waitUntil: 'domcontentloaded',
    timeout: timeout,
  });

  if (!response || response.status() !== 200) {
    throw new Error(`页面加载失败: HTTP ${response?.status() || 'unknown'}`);
  }

  // 缩短等待时间（__NEXT_DATA__ 在 domcontentloaded 时已可用）
  await page.waitForTimeout(800);

  // 提取文章数据
  const articleData = await page.evaluate(() => {
    const result = {
      title: '',
      content: '',
      readCount: 0,
      publishTime: '',
      author: '',
      rawData: null
    };

    // ── 优先从 __NEXT_DATA__ 提取结构化数据 ──
    const nextDataEl = document.querySelector('script#__NEXT_DATA__');
    if (nextDataEl) {
      try {
        const data = JSON.parse(nextDataEl.textContent);
        const pageProps = data?.props?.pageProps || {};
        const article = pageProps.article || {};

        // 阅读量（懂车帝使用 watch_count）
        const rc = article.watch_count || article.read_count || article.readCount || 0;
        if (rc) result.readCount = parseInt(rc, 10);

        // 点赞数和评论数
        if (article.digg_count) result.diggCount = parseInt(article.digg_count, 10);
        if (article.comment_count) result.commentCount = parseInt(article.comment_count, 10);

        // 标题
        if (article.title) result.title = article.title;

        // 作者（从 media_user 对象获取）
        const mediaUser = article.media_user || {};
        if (mediaUser.screen_name) result.author = mediaUser.screen_name;
        if (!result.author && mediaUser.name) result.author = mediaUser.name;

        // 发布时间（Unix 时间戳 → ISO 日期）
        if (article.publish_time) {
          const ts = parseInt(article.publish_time, 10);
          result.publishTime = new Date(ts * 1000).toISOString().split('T')[0];
        }
      } catch {}
    }

    // ── 回退：从全局变量提取 ──
    if (!result.rawData) {
      if (window.__INITIAL_STATE__ || window._SSR_HYDRATED_DATA) {
        result.rawData = window.__INITIAL_STATE__ || window._SSR_HYDRATED_DATA;
      }
    }

    // ── 回退：正则匹配 HTML 中的阅读量 ──
    if (result.readCount === 0) {
      const html = document.documentElement.innerHTML;
      const patterns = [
        /"watch_count"\s*:\s*(\d+)/,
        /"read_count"\s*:\s*(\d+)/,
        /"readCount"\s*:\s*(\d+)/,
      ];
      for (const pat of patterns) {
        const m = html.match(pat);
        if (m && parseInt(m[1], 10) > 0) {
          result.readCount = parseInt(m[1], 10);
          break;
        }
      }
    }

    // ── DOM 选择器提取（补充 __NEXT_DATA__ 缺失的字段）──
    if (!result.title) {
      for (const sel of ['h1.title', 'h1.article-title', '.article-content h1', 'h1']) {
        const el = document.querySelector(sel);
        if (el) { result.title = el.textContent.trim(); break; }
      }
    }

    // 正文内容始终从 DOM 提取（__NEXT_DATA__ 里通常只有摘要）
    const contentSelectors = [
      '.article-content', '[data-testid="article-content"]',
      '.content-wrapper', '#article-content', '.article-body'
    ];
    for (const selector of contentSelectors) {
      const el = document.querySelector(selector);
      if (el) {
        const clone = el.cloneNode(true);
        clone.querySelectorAll('script, style, iframe').forEach(s => s.remove());
        result.content = clone.textContent.trim();
        result.contentHtml = el.innerHTML;
        break;
      }
    }

    // 发布时间和作者的 DOM 回退
    if (!result.publishTime || !result.author) {
      const infoContainer = document.querySelector('[class*="details"] [class*="info"]') ||
                           document.querySelector('[class*="info"]:not([class*="comment"])');
      if (infoContainer) {
        const infoText = infoContainer.textContent || '';
        if (!result.publishTime) {
          const timeMatch = infoText.match(/(\d{4}-\d{2}-\d{2})/);
          if (timeMatch) result.publishTime = timeMatch[1];
        }
        if (!result.author) {
          const timeMatch = infoText.match(/(\d{4}-\d{2}-\d{2})/);
          result.author = infoText.split(timeMatch?.[0] || '202')[0].replace('关注', '').trim();
        }
      }
    }

    // 不序列化巨大的 rawData 到输出文件（只保留关键提取结果）
    result.rawData = null;

    return result;
  });

  // 如果页面上没有提取到阅读量，尝试从 rawData 中解析
  if (articleData.readCount === 0 && articleData.rawData) {
    const rawReadCount = extractReadCountFromRawData(articleData.rawData);
    if (rawReadCount) {
      articleData.readCount = rawReadCount;
    }
  }

  return {
    articleId,
    url: articleUrl,
    ...articleData,
    fetchedAt: new Date().toISOString()
  };
}

// CLI 入口
if (import.meta.url === `file://${process.argv[1]}`) {
  const articleId = process.argv[2];
  if (!articleId) {
    console.error('Usage: node article-fetcher.js <article_id> [--use-proxy]');
    process.exit(1);
  }
  
  const useProxy = process.argv.includes('--use-proxy');
  
  fetchArticleDetail(articleId, { useProxy })
    .then(result => {
      console.log('抓取成功:');
      console.log(JSON.stringify(result, null, 2));
      process.exit(0);
    })
    .catch(err => {
      console.error('抓取失败:', err.message);
      process.exit(1);
    });
}
