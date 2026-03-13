/**
 * Chromium 浏览器池
 * 管理固定数量的长生命周期浏览器实例，复用浏览器避免频繁启动/关闭
 * 内置反检测（stealth）措施
 */

import { chromium } from 'playwright';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './api-client.js';

const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
];

// ─── 反检测（Stealth）初始化脚本 ──────────────────────────────────
// 注入到每个 BrowserContext，隐藏 Playwright/Headless 自动化特征

const STEALTH_INIT_SCRIPT = `
// 1. 移除 navigator.webdriver 标记
Object.defineProperty(navigator, 'webdriver', {
  get: () => undefined,
});

// 2. 模拟 Chrome 运行时对象（Headless 缺失此对象）
if (!window.chrome) window.chrome = {};
if (!window.chrome.runtime) {
  window.chrome.runtime = {
    onMessage: {
      addListener: function() {},
      removeListener: function() {},
    },
    sendMessage: function() {},
    connect: function() {
      return {
        onMessage: { addListener: function() {} },
        postMessage: function() {},
      };
    },
  };
}

// 3. 模拟真实浏览器插件列表（Headless 默认为空）
Object.defineProperty(navigator, 'plugins', {
  get: () => {
    const plugins = [
      {
        name: 'Chrome PDF Plugin',
        filename: 'internal-pdf-viewer',
        description: 'Portable Document Format',
        length: 1,
        0: { type: 'application/x-google-chrome-pdf', suffixes: 'pdf', description: 'Portable Document Format' },
      },
      {
        name: 'Chrome PDF Viewer',
        filename: 'mhjfbmdgcfjbbpaeojofohoefgiehjai',
        description: '',
        length: 1,
        0: { type: 'application/pdf', suffixes: 'pdf', description: '' },
      },
      {
        name: 'Native Client',
        filename: 'internal-nacl-plugin',
        description: '',
        length: 2,
        0: { type: 'application/x-nacl', suffixes: '', description: 'Native Client Executable' },
        1: { type: 'application/x-pnacl', suffixes: '', description: 'Portable Native Client Executable' },
      },
    ];
    plugins.namedItem = function(name) { return this.find(p => p.name === name) || null; };
    plugins.refresh = function() {};
    return plugins;
  },
});

// 4. 设置真实语言列表
Object.defineProperty(navigator, 'languages', {
  get: () => ['zh-CN', 'zh', 'en-US', 'en'],
});

// 5. 修复 Permissions API（Headless 返回异常值）
if (navigator.permissions && navigator.permissions.query) {
  const originalQuery = navigator.permissions.query.bind(navigator.permissions);
  navigator.permissions.query = (parameters) => {
    if (parameters.name === 'notifications') {
      return Promise.resolve({ state: Notification.permission });
    }
    return originalQuery(parameters);
  };
}

// 6. 模拟 WebGL 渲染器信息（防止通过 GPU 信息识别 Headless）
const getParameterProto = WebGLRenderingContext.prototype.getParameter;
WebGLRenderingContext.prototype.getParameter = function(param) {
  // UNMASKED_VENDOR_WEBGL
  if (param === 37445) return 'Google Inc. (NVIDIA)';
  // UNMASKED_RENDERER_WEBGL
  if (param === 37446) return 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1650 Direct3D11 vs_5_0 ps_5_0, D3D11)';
  return getParameterProto.call(this, param);
};

// 7. 移除 Headless Chrome 特有的 CDP（Chrome DevTools Protocol）痕迹
delete window.cdc_adoQpoasnfa76pfcZLmcfl_Array;
delete window.cdc_adoQpoasnfa76pfcZLmcfl_Promise;
delete window.cdc_adoQpoasnfa76pfcZLmcfl_Symbol;

// 8. 修复 iframe contentWindow 检测
// Headless 下通过 iframe 检测自动化的常见手段
const originalAttachShadow = Element.prototype.attachShadow;
Element.prototype.attachShadow = function() {
  return originalAttachShadow.apply(this, arguments);
};
`;

/**
 * 查找可用的 Chrome 可执行文件路径
 */
function findChromePath() {
  const candidates = [
    // Playwright 标准安装路径
    join(process.env.LOCALAPPDATA || '', 'ms-playwright/chromium-1208/chrome-win64/chrome.exe'),
    // 用户下载路径
    join(process.env.USERPROFILE || '', 'Downloads/chrome-win64/chrome-win64/chrome.exe'),
  ];
  for (const p of candidates) {
    if (p && existsSync(p)) return p;
  }
  return null;
}

export class BrowserPool {
  /**
   * @param {number} poolSize - 浏览器池大小
   * @param {Object} launchOptions - Playwright 启动选项
   * @param {string|null} proxyUrl - 代理 URL（所有浏览器共用，如 Clash 代理）
   */
  constructor(poolSize = 3, launchOptions = {}, proxyUrl = null) {
    this.poolSize = poolSize;
    this.proxyUrl = proxyUrl;

    // 检测可用的 Chrome 路径
    const chromePath = findChromePath();
    const baseOptions = {
      headless: true,
      args: [
        '--disable-gpu',
        '--no-sandbox',
        '--disable-software-rasterizer',
        '--disable-dev-shm-usage',
        '--disable-features=UseDBus,GlobalShortcuts',
        // ─── 反检测关键参数 ───
        '--disable-blink-features=AutomationControlled',
      ],
    };
    if (chromePath) {
      baseOptions.executablePath = chromePath;
    }

    this.launchOptions = { ...baseOptions, ...launchOptions };
    // 每个槽位: { browser, userAgent, proxy, busy }
    this.slots = [];
    // 等待队列: resolve 回调队列
    this._waitQueue = [];
    this._destroyed = false;
  }

  /**
   * 初始化浏览器池，启动 poolSize 个浏览器
   */
  async initialize() {
    console.log(`[BrowserPool] 正在启动 ${this.poolSize} 个浏览器实例...`);
    if (this.proxyUrl) {
      console.log(`[BrowserPool] 代理: ${this.proxyUrl}`);
    }
    console.log('[BrowserPool] 反检测: 已启用 (stealth mode)');

    const proxies = config.proxyPool || [];

    for (let i = 0; i < this.poolSize; i++) {
      const slot = await this._createSlot(i, proxies);
      this.slots.push(slot);
    }

    console.log(`[BrowserPool] ${this.poolSize} 个浏览器已就绪`);
  }

  /**
   * 创建单个浏览器槽位
   */
  async _createSlot(index, proxies) {
    const userAgent = USER_AGENTS[index % USER_AGENTS.length];
    const opts = { ...this.launchOptions };

    // 代理配置优先级: proxyUrl (Clash统一代理) > proxyPool (静态轮换)
    let proxy = null;
    if (this.proxyUrl) {
      proxy = this.proxyUrl;
      opts.proxy = { server: proxy };
    } else if (proxies.length > 0) {
      proxy = proxies[index % proxies.length];
      opts.proxy = { server: proxy };
    }

    const browser = await chromium.launch(opts);
    return { browser, userAgent, proxy, busy: false, index };
  }

  /**
   * 获取一个空闲 Page（带独立 context + stealth 注入）
   * 如果所有槽位都在使用中，等待直到有空闲槽位
   * @returns {Promise<{page: import('playwright').Page, releaseKey: number}>}
   */
  async acquirePage() {
    if (this._destroyed) {
      throw new Error('[BrowserPool] 浏览器池已销毁');
    }

    // 查找空闲槽位
    const freeSlot = this.slots.find(s => !s.busy);
    if (freeSlot) {
      return this._createPageFromSlot(freeSlot);
    }

    // 无空闲，排队等待
    return new Promise((resolve) => {
      this._waitQueue.push(resolve);
    });
  }

  /**
   * 从槽位创建隔离的 context + page，并注入反检测脚本
   */
  async _createPageFromSlot(slot) {
    slot.busy = true;

    try {
      // 检查浏览器是否还活着
      if (!slot.browser.isConnected()) {
        console.log(`[BrowserPool] 槽位 ${slot.index} 的浏览器已断开，正在重启...`);
        const proxies = config.proxyPool || [];
        const newSlot = await this._createSlot(slot.index, proxies);
        Object.assign(slot, { browser: newSlot.browser, userAgent: newSlot.userAgent, proxy: newSlot.proxy });
      }

      const context = await slot.browser.newContext({
        userAgent: slot.userAgent,
        viewport: { width: 1920, height: 1080 },
        locale: 'zh-CN',
        timezoneId: 'Asia/Shanghai',
        // 禁止自动下载（防止反爬触发下载导致卡住）
        acceptDownloads: false,
      });

      // ─── 注入反检测脚本 ───
      await context.addInitScript(STEALTH_INIT_SCRIPT);

      const page = await context.newPage();

      return { page, releaseKey: slot.index, _context: context };
    } catch (err) {
      slot.busy = false;
      this._drainQueue();
      throw err;
    }
  }

  /**
   * 释放 Page（关闭 context，归还槽位）
   * @param {number} releaseKey - acquirePage 返回的 releaseKey
   * @param {import('playwright').BrowserContext} _context - acquirePage 返回的 _context
   */
  async releasePage(releaseKey, _context) {
    try {
      if (_context) {
        await _context.close();
      }
    } catch {
      // context 关闭失败不影响槽位释放
    }

    const slot = this.slots[releaseKey];
    if (slot) {
      slot.busy = false;
    }

    this._drainQueue();
  }

  /**
   * 处理等待队列
   */
  _drainQueue() {
    if (this._waitQueue.length > 0) {
      const freeSlot = this.slots.find(s => !s.busy);
      if (freeSlot) {
        const resolve = this._waitQueue.shift();
        this._createPageFromSlot(freeSlot).then(resolve).catch((err) => {
          // 创建失败时，把错误传递给等待者
          resolve(Promise.reject(err));
        });
      }
    }
  }

  /**
   * 销毁所有浏览器
   */
  async destroyAll() {
    this._destroyed = true;
    console.log(`[BrowserPool] 正在关闭 ${this.slots.length} 个浏览器...`);

    // 拒绝所有等待中的请求
    for (const resolve of this._waitQueue) {
      resolve(Promise.reject(new Error('[BrowserPool] 浏览器池已销毁')));
    }
    this._waitQueue = [];

    const closePromises = this.slots.map(async (slot) => {
      try {
        if (slot.browser.isConnected()) {
          await slot.browser.close();
        }
      } catch {
        // 忽略关闭错误
      }
    });

    await Promise.all(closePromises);
    this.slots = [];
    console.log('[BrowserPool] 所有浏览器已关闭');
  }
}
