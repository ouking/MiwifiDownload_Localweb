'use strict';
/**
 * 小米路由器管理后台登录（拿 stok）。
 *
 * 背景：stok 是路由器的登录态凭证，会话过期后所有接口都返回
 *   {"code":401,"msg":"Invalid token"}
 * 而 stok 只能由用户在浏览器登录后台获得。本模块让用户**只需输入管理密码**，
 * 工具自己完成登录并取回 stok —— 换设备后不用再手工翻地址栏。
 *
 * 登录协议（来自路由器自带的 web 登录页 JS）：
 *   nonce = "0_<deviceId>_<unix秒>_<0-9999随机>"
 *   password = SHA1( nonce + SHA1(明文密码 + key) )
 *   POST /cgi-bin/luci/api/xqsystem/login
 *     username=admin & password=<password> & logtype=2 & nonce=<nonce>
 *   成功返回 { code:0, token:"<stok>" }
 *
 * 密码只在内存中使用，不会落盘、不写日志、不上传。
 */

const crypto = require('crypto');
const http = require('http');
const https = require('https');
const os = require('os');

// 路由器固件里写死的常量（小米多代固件一致，属于公开的登录协议常量）
const ENC_KEY = 'a2ffa5c9be07488bbb04a3a47d3c5f6a';
const ENC_IV = '64175472480004614961023454661220';

function sha1Hex(str) {
  return crypto.createHash('sha1').update(str, 'utf8').digest('hex');
}

/**
 * 取本机第一个物理网卡的 MAC 作为 deviceId。
 *
 * 路由器登录页的 JS 里，deviceId 是**浏览器所在机器的 MAC**（由路由器注入到页面里）。
 * nonce 的格式是 `0_<deviceId>_<秒级时间戳>_<0-9999随机数>`，
 * 路由器只校验 password 字段的哈希值，deviceId 本身不参与权限判断，
 * 因此这里取本机真实 MAC 即可，无需硬编码任何人的地址。
 *
 * @returns {string} 形如 'aa:bb:cc:dd:ee:ff'
 */
function localDeviceId() {
  const nets = os.networkInterfaces() || {};
  const virtualHints = ['hyper-v', 'vmware', 'virtualbox', 'vethernet', 'docker', 'wsl', 'loopback'];
  for (const [name, addrs] of Object.entries(nets)) {
    if (!addrs) continue;
    const lower = String(name).toLowerCase();
    if (virtualHints.some((h) => lower.includes(h))) continue;
    for (const a of addrs) {
      // internal=true 表示回环/虚拟网卡；MAC 还要排除全 0 与全 F
      if (!a || a.internal || !a.mac || a.mac === '00:00:00:00:00:00') continue;
      if (/^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i.test(a.mac)) {
        return a.mac.toLowerCase().replace(/-/g, ':');
      }
    }
  }
  // 极端情况：找不到物理网卡。返回全 0，路由器不校验该字段，不影响登录。
  return '00:00:00:00:00:00';
}

/** 生成登录 nonce */
function makeNonce() {
  const deviceId = localDeviceId();
  const time = Math.floor(Date.now() / 1000);
  const random = Math.floor(Math.random() * 10000);
  return [0, deviceId, time, random].join('_');
}

/** 明文密码 -> 提交用的 password 字段 */
function encryptPassword(plain, nonce) {
  const inner = sha1Hex(plain + ENC_KEY);
  return sha1Hex(nonce + inner);
}

/**
 * POST 一个表单到路由器
 * @returns {Promise<{status:number,text:string}>}
 */
function postForm(host, path, fields, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    let target = String(host || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    const secure = /^https:\/\//i.test(host || '');
    const body = Object.entries(fields)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join('&');
    const mod = secure ? https : http;
    const opts = {
      hostname: target.split(':')[0],
      port: target.split(':')[1] ? Number(target.split(':')[1]) : (secure ? 443 : 80),
      path,
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body),
        'User-Agent': 'Mozilla/5.0 (compatible; localMiwifi/1.0)',
        Referer: `http://${target}/`,
      },
      timeout: timeoutMs,
    };
    const req = mod.request(opts, (resp) => {
      const chunks = [];
      resp.on('data', (c) => chunks.push(c));
      resp.on('end', () => resolve({
        status: resp.statusCode || 0,
        text: Buffer.concat(chunks).toString('utf8'),
        headers: resp.headers || {},
      }));
    });
    req.on('timeout', () => req.destroy(new Error('连接路由器超时')));
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

/**
 * 用管理密码登录路由器并取回 stok。
 *
 * ⚠️ 重要：小米路由器**连续 4 次密码错误会禁止继续尝试**（登录页 JS 里的
 * pwdErrorCount >= 4 逻辑）。所以这里对失败次数做本地计数，
 * 达到 3 次就停止尝试并提示改用「方式 B：浏览器登录后复制 URL」，
 * 避免把路由器的登录功能锁死。
 *
 * @returns {Promise<{ok:boolean, stok?:string, error?:string, code?:number}>}
 */
const FAILED_LIMIT = 3;
let failedAttempts = 0;

/** 当前进程累计的登录尝试次数（供服务端返回给前端做提示） */
function getFailedAttempts() {
  return failedAttempts;
}

/**
 * 用管理密码登录路由器并取回 stok。
 *
 * ⚠️ 重要：小米路由器**连续 4 次密码错误会禁止继续尝试**（登录页 JS 里的
 * pwdErrorCount >= 4 逻辑）。所以这里对失败次数做本地计数，
 * 达到 3 次就停止尝试并提示改用「方式 B：浏览器登录后复制 URL」，
 * 避免把路由器的登录功能锁死。
 *
 * @param {string} host        路由器地址
 * @param {string} password    管理密码（只在内存中使用，绝不落盘/写日志）
 * @param {object} [opts]
 * @param {(level:string,msg:string,extra?:any)=>void} [opts.logger] 日志回调
 * @returns {Promise<{ok:boolean, stok?:string, error?:string, code?:number, elapsedMs?:number, attempts?:number}>}
 */
async function loginForStok(host, password, opts) {
  const logger = (opts && typeof opts.logger === 'function') ? opts.logger : () => {};
  const started = Date.now();
  const pwd = String(password || '');
  const target = String(host || '').trim();

  logger('INFO', '登录开始', { host: target, 密码长度: pwd.length });

  if (!pwd) {
    logger('WARN', '登录中止：密码为空', { host: target });
    return { ok: false, error: '密码为空', elapsedMs: Date.now() - started, attempts: failedAttempts };
  }

  if (failedAttempts >= FAILED_LIMIT) {
    logger('WARN', `登录中止：已连续失败 ${failedAttempts} 次，为避免锁定路由器不再尝试`, { host: target });
    return {
      ok: false,
      error: `已连续尝试 ${failedAttempts} 次，路由器可能已限制登录。为避免被锁定，请改用「打开后台取 stok」在浏览器里登录后复制地址栏 URL。`,
      elapsedMs: Date.now() - started,
      attempts: failedAttempts,
    };
  }

  const nonce = makeNonce();
  const encPwd = encryptPassword(pwd, nonce);
  logger('DEBUG', 'nonce 已生成并完成密码哈希', {
    host: target,
    nonce前段: String(nonce).slice(0, 12) + '…',
    哈希长度: encPwd.length,
  });

  let res;
  try {
    res = await postForm(target, '/cgi-bin/luci/api/xqsystem/login', {
      username: 'admin',
      password: encPwd,
      logtype: 2,
      nonce,
    });
    logger('DEBUG', '登录请求已返回', { host: target, HTTP状态: res.status, 响应长度: res.text.length });
  } catch (e) {
    logger('ERROR', '登录请求异常', { host: target, 错误: e.message });
    return { ok: false, error: e.message, elapsedMs: Date.now() - started, attempts: failedAttempts };
  }

  let obj = null;
  try { obj = JSON.parse(res.text); } catch (_) {
    logger('WARN', '登录响应不是合法 JSON', { host: target, 原始片段: res.text.slice(0, 160) });
  }

  if (obj && obj.code === 0 && obj.token) {
    failedAttempts = 0;
    const stok = String(obj.token);
    logger('INFO', '登录成功，已取回 stok', {
      host: target,
      stok前段: stok.slice(0, 8) + '…',
      stok长度: stok.length,
      耗时ms: Date.now() - started,
    });
    return { ok: true, stok, elapsedMs: Date.now() - started, attempts: 0 };
  }

  if (obj && obj.code === 401) {
    failedAttempts++;
    logger('WARN', '登录失败：管理密码不正确', { host: target, code: 401, 累计失败次数: failedAttempts });
    return { ok: false, code: 401, error: '管理密码不正确', elapsedMs: Date.now() - started, attempts: failedAttempts };
  }
  if (obj && typeof obj.code === 'number' && obj.code !== 0) {
    failedAttempts++;
    const msgMap = {
      1: '登录被拒绝',
      1582: '登录被路由器拒绝（可能已因多次密码错误被暂时锁定）',
      10000: '管理密码不正确',
      10001: '登录次数过多，请稍后再试',
    };
    logger('WARN', `登录失败：code=${obj.code}`, {
      host: target,
      code: obj.code,
      原始消息: obj.msg || '',
      累计失败次数: failedAttempts,
    });
    return {
      ok: false,
      code: obj.code,
      error: msgMap[obj.code] || `登录失败（code=${obj.code}）`,
      elapsedMs: Date.now() - started,
      attempts: failedAttempts,
    };
  }

  logger('ERROR', '登录返回异常内容', { host: target, 原始片段: res.text.slice(0, 160) });
  return {
    ok: false,
    error: '登录返回异常：' + res.text.slice(0, 120),
    elapsedMs: Date.now() - started,
    attempts: failedAttempts,
  };
}

/** 重置失败计数（换了密码后可调用） */
function resetLoginAttempts() {
  failedAttempts = 0;
}

module.exports = {
  loginForStok,
  resetLoginAttempts,
  getFailedAttempts,
  encryptPassword,
  makeNonce,
  sha1Hex,
  ENC_KEY,
  ENC_IV,
};
