#!/usr/bin/env node
/**
 * 懂车帝 API 认证助手
 * 实现 cookie + nonce + ticket 认证机制
 */

import axios from 'axios';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

// 加载配置
let config;
try {
  const configPath = join(__dirname, '..', 'config.json');
  config = JSON.parse(readFileSync(configPath, 'utf-8'));
} catch (err) {
  console.error('读取配置文件失败:', err.message);
  process.exit(1);
}

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const TOKEN_URL = 'https://mp.dcdapp.com/motor/mp_index/api/ad_match/token';
const USER_INFO_URL = 'https://mp.dcdapp.com/motor/ad/match_talent_api/user/info_v2';

/**
 * 生成 21 位随机 nonce
 */
export function generateNonce() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let nonce = '';
  for (let i = 0; i < 21; i++) {
    nonce += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return nonce;
}

/**
 * 获取认证 token
 * @param {string} nonce - 随机 nonce
 * @param {string} [cookie] - 账号 cookie（不传则使用 config.cookie）
 * @returns {Promise<string>} token
 */
export async function fetchToken(nonce, cookie = null) {
  const useCookie = cookie || config.cookie || '';
  try {
    const response = await axios.get(`${TOKEN_URL}?nonce=${nonce}`, {
      headers: {
        'Cookie': useCookie,
        'User-Agent': USER_AGENT,
        'Accept': 'application/json, text/plain, */*',
        'Referer': 'https://mp.dcdapp.com/profile_v2/income/income-center/juguang-detail',
      },
      timeout: 10000,
    });

    if (response.status === 200 && response.data?.status === 0) {
      const token = response.data.data?.token;
      if (token) {
        return token;
      }
    }

    console.warn('Token API 返回错误:', response.data?.message || '未知错误');
    return '';
  } catch (err) {
    console.error('获取 token 失败:', err.message);
    return '';
  }
}

/**
 * 获取 aadvid（从 user info API）
 * @param {Object} headers - 已认证的请求头
 * @returns {Promise<string>} aadvid
 */
export async function fetchAadvid(headers) {
  try {
    const response = await axios.get(USER_INFO_URL, {
      headers,
      timeout: 10000,
    });

    if (response.status === 200 && response.data?.status === 0) {
      const aadvid = response.data.data?.aadvid;
      if (aadvid) {
        console.log(`✅ 获取到 aadvid: ${aadvid}`);
        return String(aadvid);
      }
    }
    
    console.warn('User info API 返回异常:', response.data);
    return '';
  } catch (err) {
    console.error('获取 aadvid 失败:', err.message);
    return '';
  }
}

/**
 * 获取完整的认证请求头
 * @param {string} [cookie] - 账号 cookie（不传则使用 config.cookie）
 * @param {string} [aadvid] - 预配置的 aadvid（不传则调用 fetchAadvid API）
 * @returns {Promise<Object>} 认证请求头
 */
export async function getAuthenticatedHeaders(cookie = null, aadvid = null) {
  const useCookie = cookie || config.cookie || '';
  const nonce = generateNonce();

  const token = await fetchToken(nonce, useCookie);
  if (!token) {
    throw new Error('获取认证 token 失败，请检查 cookie 是否过期');
  }

  const headers = {
    'Cookie': useCookie,
    'User-Agent': USER_AGENT,
    'Accept': 'application/json, text/plain, */*',
    'Content-Type': 'application/json',
    'Referer': 'https://mp.dcdapp.com/ad_match_creator/task-square/task-detail',
    'ad-match-talent-ticket': token,
    'ad-match-talent-nonce': nonce,
    'light-talent-price-v2': '1',
  };

  if (aadvid) {
    // 使用预配置的 aadvid（跳过 API 调用）
    headers['aadvid'] = aadvid;
  } else {
    // 回退：从 API 获取 aadvid
    const fetchedAadvid = await fetchAadvid(headers);
    if (fetchedAadvid) {
      headers['aadvid'] = fetchedAadvid;
    }
  }

  return headers;
}

/**
 * 尝试获取认证头（失败返回 null 而非抛异常）
 * @returns {Promise<Object|null>} 认证请求头或 null
 */
export async function tryGetAuthenticatedHeaders() {
  try {
    return await getAuthenticatedHeaders();
  } catch (err) {
    console.warn('认证失败:', err.message);
    return null;
  }
}

// CLI 测试入口
if (import.meta.url === `file://${process.argv[1]}`) {
  console.log('========================================');
  console.log('懂车帝认证测试');
  console.log('========================================\n');

  const account = config.accounts?.[0];
  const cookie = account?.cookie || config.cookie;
  const aadvid = account?.aadvid ? String(account.aadvid) : null;

  if (account) {
    console.log(`使用账号: ${account.name} (aadvid: ${aadvid || '未配置'})`);
  }

  getAuthenticatedHeaders(cookie, aadvid)
    .then(headers => {
      console.log('\n认证成功！');
      console.log('请求头:');
      // 不输出完整 cookie（太长）
      const display = { ...headers, Cookie: headers.Cookie?.substring(0, 50) + '...' };
      console.log(JSON.stringify(display, null, 2));
      process.exit(0);
    })
    .catch(err => {
      console.error('\n认证失败:', err.message);
      process.exit(1);
    });
}
