/**
 * 代理管理器 — Clash API 集成
 * 支持延迟排序、自动切换 IP、Global 模式切换、节点轮换
 */

import axios from 'axios';

export class ProxyManager {
  /**
   * @param {Object} options
   * @param {string} options.clashApiUrl - Clash 外部控制器地址
   * @param {string} options.clashProxyUrl - Clash HTTP 代理地址
   * @param {string} options.clashSecret - Clash API 密钥
   * @param {string} options.groupName - 代理组名称
   * @param {boolean} options.useGlobalMode - 是否切换到 Global 模式（绕过懂车帝直连规则）
   * @param {number} options.rotateEvery - 每 N 个请求轮换节点（0=不自动轮换）
   * @param {number} options.rotateOnErrorCount - 连续 N 次错误后轮换
   */
  constructor(options = {}) {
    this.clashApiUrl = options.clashApiUrl || 'http://127.0.0.1:9090';
    this.clashProxyUrl = options.clashProxyUrl || 'http://127.0.0.1:7890';
    this.clashSecret = options.clashSecret || '';
    this.groupName = options.groupName || 'Proxy';
    this.useGlobalMode = options.useGlobalMode ?? true;
    this.rotateEvery = options.rotateEvery ?? 50;
    this.rotateOnErrorCount = options.rotateOnErrorCount ?? 3;

    this.nodes = [];
    this.currentNodeIndex = 0;
    this.originalMode = null;
    this.requestCount = 0;
    this.consecutiveErrors = 0;
    this.initialized = false;
    this._rotating = false;
  }

  /** @private */
  _headers() {
    const h = { 'Content-Type': 'application/json' };
    if (this.clashSecret) {
      h['Authorization'] = `Bearer ${this.clashSecret}`;
    }
    return h;
  }

  /** @private */
  async _get(path, timeout = 5000) {
    const resp = await axios.get(`${this.clashApiUrl}${path}`, {
      headers: this._headers(),
      timeout,
    });
    return resp.data;
  }

  /** @private */
  async _put(path, data) {
    await axios.put(`${this.clashApiUrl}${path}`, data, {
      headers: this._headers(),
      timeout: 5000,
    });
  }

  /** @private */
  async _patch(path, data) {
    await axios.patch(`${this.clashApiUrl}${path}`, data, {
      headers: this._headers(),
      timeout: 5000,
    });
  }

  /**
   * 初始化：连接 Clash → 获取节点 → 延迟测速排序 → 切换 Global → 选择最快节点
   */
  async initialize() {
    console.log(`[ProxyManager] 连接 Clash API: ${this.clashApiUrl}`);

    // 1. 验证连接 + 记录原始模式
    let configs;
    try {
      configs = await this._get('/configs');
      this.originalMode = configs.mode;
      console.log(`[ProxyManager] Clash 模式: ${this.originalMode}`);
    } catch (err) {
      const status = err.response?.status;
      if (status === 401) {
        throw new Error(
          `Clash API 认证失败 (401)。请在 config.json 的 proxy.clashSecret 中填入 Clash 密钥。\n` +
          '密钥位于 Clash 配置文件中的 "secret" 字段。'
        );
      }
      throw new Error(
        `无法连接 Clash API (${this.clashApiUrl}): ${err.message}\n` +
        '请确认:\n' +
        '  1. Clash 正在运行\n' +
        '  2. 外部控制器已启用 (external-controller)\n' +
        '  3. 端口配置正确 (默认 9090)'
      );
    }

    // 2. 获取所有代理信息（一次请求）
    const allProxies = await this._get('/proxies');
    const proxies = allProxies.proxies || {};

    // 3. 查找目标代理组
    const group = proxies[this.groupName];
    if (!group || !Array.isArray(group.all)) {
      const availableGroups = Object.entries(proxies)
        .filter(([, v]) => Array.isArray(v.all))
        .map(([k]) => k);
      throw new Error(
        `代理组 "${this.groupName}" 不存在或非选择器类型。\n` +
        `可用代理组: ${availableGroups.join(', ')}`
      );
    }

    // 4. 筛选实际代理节点，读取已有延迟数据
    this.nodes = [];
    for (const name of group.all) {
      const node = proxies[name];
      if (!node) continue;
      if (Array.isArray(node.all)) continue;
      if (node.type === 'Direct' || node.type === 'Reject') continue;
      // 从 history 中取最新延迟（0 或空表示超时/未测）
      const history = node.history || [];
      const lastDelay = history.length > 0 ? history[history.length - 1].delay : 0;
      this.nodes.push({ name: node.name || name, type: node.type, delay: lastDelay });
    }

    if (this.nodes.length === 0) {
      throw new Error(`代理组 "${this.groupName}" 中无可用代理节点`);
    }

    console.log(`[ProxyManager] 代理组 "${this.groupName}" 共 ${this.nodes.length} 个节点`);

    // 5. 触发延迟测速（批量测试所有节点）
    await this._testAndSortByDelay(proxies);

    // 6. 切换到 Global 模式（使懂车帝流量走代理而非直连规则）
    if (this.useGlobalMode && this.originalMode !== 'global') {
      console.log(`[ProxyManager] 切换 Clash → Global 模式（原: ${this.originalMode}）`);
      console.log('[ProxyManager] 注意: Global 模式下所有流量走代理，采集结束后自动恢复');
      await this._patch('/configs', { mode: 'global' });
      try {
        await this._put('/proxies/GLOBAL', { name: this.groupName });
      } catch {
        // 某些 Clash 版本不需要此步骤
      }
    }

    // 7. 选择延迟最低的节点（排序后第一个）
    await this._selectNode(0);

    this.initialized = true;
    const topNode = this.nodes[0];
    console.log(`[ProxyManager] 初始化完成，当前节点: ${topNode.name} (${topNode.delay}ms)`);
  }

  /**
   * 触发延迟测速并按延迟升序排列节点
   * @private
   */
  async _testAndSortByDelay(proxies) {
    // 检查是否有足够的已有延迟数据
    const nodesWithDelay = this.nodes.filter(n => n.delay > 0);

    if (nodesWithDelay.length < this.nodes.length * 0.5) {
      // 超过一半节点没有延迟数据，触发批量测速
      console.log('[ProxyManager] 正在测速（可能需要 10-20 秒）...');
      try {
        const testUrl = 'https://www.gstatic.com/generate_204';
        const delays = await this._get(
          `/group/${encodeURIComponent(this.groupName)}/delay?url=${encodeURIComponent(testUrl)}&timeout=5000`,
          30000 // 测速需要更长超时
        );
        // delays 格式: { "节点名": 延迟ms, ... }（超时的不在结果中或值为0）
        for (const node of this.nodes) {
          if (delays[node.name] !== undefined && delays[node.name] > 0) {
            node.delay = delays[node.name];
          }
        }
        console.log('[ProxyManager] 测速完成');
      } catch (err) {
        console.warn(`[ProxyManager] 批量测速失败: ${err.message}，使用已有数据`);
      }
    } else {
      console.log(`[ProxyManager] 已有延迟数据: ${nodesWithDelay.length}/${this.nodes.length} 个节点`);
    }

    // 按延迟排序：有延迟的按升序，无延迟的(0)放末尾
    this.nodes.sort((a, b) => {
      if (a.delay > 0 && b.delay > 0) return a.delay - b.delay;
      if (a.delay > 0) return -1;
      if (b.delay > 0) return 1;
      return 0;
    });

    // 输出 Top 10
    const top = this.nodes.slice(0, 10);
    const reachable = this.nodes.filter(n => n.delay > 0).length;
    console.log(`[ProxyManager] 可达节点: ${reachable}/${this.nodes.length}，延迟排序 Top 10:`);
    for (let i = 0; i < top.length; i++) {
      const n = top[i];
      const delayStr = n.delay > 0 ? `${n.delay}ms` : 'N/A';
      console.log(`  ${String(i + 1).padStart(2)}. ${n.name} — ${delayStr}`);
    }
  }

  /** @private 切换到指定索引的节点 */
  async _selectNode(index) {
    this.currentNodeIndex = index % this.nodes.length;
    const node = this.nodes[this.currentNodeIndex];
    await this._put(
      `/proxies/${encodeURIComponent(this.groupName)}`,
      { name: node.name }
    );
    // 等待连接建立
    await new Promise(r => setTimeout(r, 500));
  }

  /**
   * 轮换到下一个节点（带锁防止并发重复轮换）
   * 按延迟排序顺序依次切换
   */
  async rotateNode() {
    if (this._rotating) return;
    this._rotating = true;
    try {
      // 跳过延迟为 0（不可达）的节点
      let nextIndex = (this.currentNodeIndex + 1) % this.nodes.length;
      let attempts = 0;
      while (this.nodes[nextIndex].delay === 0 && attempts < this.nodes.length) {
        nextIndex = (nextIndex + 1) % this.nodes.length;
        attempts++;
      }
      const nextNode = this.nodes[nextIndex];
      const delayStr = nextNode.delay > 0 ? `${nextNode.delay}ms` : 'N/A';
      console.log(`[ProxyManager] 轮换: ${this.getCurrentNodeName()} → ${nextNode.name} (${delayStr})`);
      await this._selectNode(nextIndex);
    } finally {
      this._rotating = false;
    }
  }

  /** 获取当前节点名称 */
  getCurrentNodeName() {
    const node = this.nodes[this.currentNodeIndex];
    return node ? node.name : 'unknown';
  }

  /** 获取当前节点延迟 */
  getCurrentNodeDelay() {
    return this.nodes[this.currentNodeIndex]?.delay || 0;
  }

  /** 获取 Playwright 使用的代理 URL */
  getProxyUrl() {
    return this.clashProxyUrl;
  }

  /** 请求成功后调用 — 计数并在达到阈值时自动轮换 */
  async onRequestComplete() {
    this.requestCount++;
    this.consecutiveErrors = 0;
    if (this.rotateEvery > 0 && this.requestCount % this.rotateEvery === 0) {
      console.log(`[ProxyManager] 已完成 ${this.requestCount} 请求，自动轮换节点`);
      await this.rotateNode();
    }
  }

  /** 请求失败后调用 — 连续错误达阈值时轮换 */
  async onError() {
    this.consecutiveErrors++;
    if (this.rotateOnErrorCount > 0 && this.consecutiveErrors >= this.rotateOnErrorCount) {
      console.log(`[ProxyManager] 连续 ${this.consecutiveErrors} 次错误，轮换节点`);
      await this.rotateNode();
      this.consecutiveErrors = 0;
    }
  }

  /** 清理 — 恢复 Clash 原始模式 */
  async cleanup() {
    if (!this.initialized) return;

    if (this.useGlobalMode && this.originalMode && this.originalMode !== 'global') {
      console.log(`[ProxyManager] 恢复 Clash 模式: ${this.originalMode}`);
      try {
        await this._patch('/configs', { mode: this.originalMode });
        console.log(`[ProxyManager] 已恢复为 ${this.originalMode} 模式`);
      } catch (err) {
        console.error(`[ProxyManager] 恢复失败: ${err.message}`);
        console.error(`请手动将 Clash 切换回 "${this.originalMode}" 模式`);
      }
    }

    this.initialized = false;
  }
}
