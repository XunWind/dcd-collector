/**
 * 多账号管理器
 * 管理多个懂车帝账号的 cookie + aadvid，支持轮换和失败切换
 *
 * 使用预配置的 aadvid，跳过 fetchAadvid API 调用（消除噪音日志）
 */

export class AccountManager {
  /**
   * @param {Array<{name: string, aadvid: string, cookie: string}>} accounts
   */
  constructor(accounts = []) {
    if (!accounts || accounts.length === 0) {
      throw new Error('config.accounts 未配置或为空，请在 config.json 中添加账号信息');
    }

    this.accounts = accounts.map((acc, i) => ({
      index: i,
      name: acc.name || `账号${i + 1}`,
      aadvid: String(acc.aadvid || ''),
      cookie: acc.cookie || '',
      consecutiveErrors: 0,
      totalRequests: 0,
      totalErrors: 0,
      disabled: false,
      disabledAt: null,
    }));

    this.currentIndex = 0;
    this._maxConsecutiveErrors = 5;
    this._disableDurationMs = 5 * 60 * 1000; // 禁用 5 分钟后自动恢复

    console.log(`[AccountManager] 已加载 ${this.accounts.length} 个账号: ${this.accounts.map(a => a.name).join(', ')}`);
  }

  /**
   * 获取当前活跃账号（自动跳过已禁用的）
   */
  getCurrent() {
    this._reEnableExpired();
    const acc = this.accounts[this.currentIndex];
    if (acc.disabled) {
      this._switchToNext('当前账号已禁用');
    }
    return this.accounts[this.currentIndex];
  }

  /** 获取当前账号的 cookie */
  getCookie() {
    return this.getCurrent().cookie;
  }

  /** 获取当前账号的 aadvid（预配置，无需 API 调用） */
  getAadvid() {
    return this.getCurrent().aadvid;
  }

  /** 获取当前账号名称 */
  getCurrentName() {
    return this.getCurrent().name;
  }

  /** API 请求成功后调用 */
  onSuccess() {
    const acc = this.accounts[this.currentIndex];
    acc.consecutiveErrors = 0;
    acc.totalRequests++;
  }

  /**
   * API 请求失败后调用 — 连续错误达阈值后自动切换账号
   * @returns {boolean} 是否切换了账号
   */
  onError() {
    const acc = this.accounts[this.currentIndex];
    acc.consecutiveErrors++;
    acc.totalErrors++;
    acc.totalRequests++;

    if (acc.consecutiveErrors >= this._maxConsecutiveErrors) {
      acc.disabled = true;
      acc.disabledAt = Date.now();
      console.warn(`[AccountManager] 账号 "${acc.name}" 连续 ${acc.consecutiveErrors} 次错误，临时禁用 ${this._disableDurationMs / 60000} 分钟`);
      return this._switchToNext('连续错误');
    }
    return false;
  }

  /**
   * 主动轮换到下一个可用账号（用于任务间分散压力）
   */
  rotate() {
    this._reEnableExpired();
    const oldName = this.accounts[this.currentIndex].name;

    let nextIndex = (this.currentIndex + 1) % this.accounts.length;
    let attempts = 0;
    while (attempts < this.accounts.length) {
      if (!this.accounts[nextIndex].disabled) {
        if (nextIndex !== this.currentIndex) {
          this.currentIndex = nextIndex;
          console.log(`[AccountManager] 轮换账号: ${oldName} → ${this.accounts[nextIndex].name}`);
        }
        return;
      }
      nextIndex = (nextIndex + 1) % this.accounts.length;
      attempts++;
    }
  }

  /** @private 切换到下一个可用账号 */
  _switchToNext(reason) {
    const oldName = this.accounts[this.currentIndex].name;
    let nextIndex = (this.currentIndex + 1) % this.accounts.length;
    let attempts = 0;

    while (attempts < this.accounts.length) {
      const candidate = this.accounts[nextIndex];
      if (!candidate.disabled) {
        this.currentIndex = nextIndex;
        console.log(`[AccountManager] 切换账号: ${oldName} → ${candidate.name} (原因: ${reason})`);
        return true;
      }
      nextIndex = (nextIndex + 1) % this.accounts.length;
      attempts++;
    }

    // 所有账号都禁用了，强制恢复第一个
    console.warn('[AccountManager] 所有账号都已禁用，强制恢复第一个账号');
    this.accounts[0].disabled = false;
    this.accounts[0].consecutiveErrors = 0;
    this.currentIndex = 0;
    return true;
  }

  /** @private 恢复过期禁用的账号 */
  _reEnableExpired() {
    const now = Date.now();
    for (const acc of this.accounts) {
      if (acc.disabled && acc.disabledAt && (now - acc.disabledAt >= this._disableDurationMs)) {
        acc.disabled = false;
        acc.consecutiveErrors = 0;
        console.log(`[AccountManager] 账号 "${acc.name}" 禁用已过期，重新启用`);
      }
    }
  }

  /** 获取所有账号状态摘要 */
  getStatusSummary() {
    return this.accounts.map(acc => ({
      name: acc.name,
      aadvid: acc.aadvid,
      active: this.accounts[this.currentIndex] === acc,
      disabled: acc.disabled,
      totalRequests: acc.totalRequests,
      totalErrors: acc.totalErrors,
      errorRate: acc.totalRequests > 0
        ? `${(acc.totalErrors / acc.totalRequests * 100).toFixed(1)}%`
        : '0%',
    }));
  }

  /** 可用账号数 */
  get availableCount() {
    this._reEnableExpired();
    return this.accounts.filter(a => !a.disabled).length;
  }

  /** 总账号数 */
  get totalCount() {
    return this.accounts.length;
  }
}
