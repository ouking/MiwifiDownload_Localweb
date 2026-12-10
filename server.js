'use strict';
/**
 * localMiwifi - 局域网小米路由器下载助手（后端）
 *
 * 零依赖：只用 Node.js 内置模块，直接 node server.js 即可运行。
 * 职责：
 *   1. 静态托管前端页面
 *   2. 代理转发路由器 API（浏览器直连会被 CORS 拦截，必须走服务端）
 *   3. 转发种子文件 multipart 上传
 *
 * 关键事实（来自 xqapp.apk 静态分析 + 小米固件 Lua 源码）：
 *   - 添加任务：POST /cgi-bin/luci/;stok=<stok>/api/xqdatacenter/request
 *                body: payload=<URL编码的JSON>
 *   - 上传种子：POST /cgi-bin/luci/;stok=<stok>/api/xqdatacenter/upload
 *                multipart: file=<种子文件>  target=<目标目录>
 *   - payload 里的 api 操作码在路由器 datacenter 二进制中定义，不同固件可能不同，
 *     因此做成可配置，请用手机抓包校准（见 README）。
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PORT = Number(process.env.PORT || 7788);
const HOST = '0.0.0.0'; // 监听所有网卡，局域网内其他电脑可访问
const PUBLIC_DIR = path.join(__dirname, 'public');
const LOG_DIR = path.join(__dirname, 'logs');
if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
const LOG_FILE = path.join(LOG_DIR, 'server.log');
// PID file: lets stop.bat find the process without depending on netstat,
// which lives in %SystemRoot%\System32 and is therefore not reachable
// when the PATH of the launching shell does not include that folder.
const PID_FILE = path.join(LOG_DIR, 'server.pid');
// The path of the runtime that is running this file. stop.bat reads it
// so that it does not have to repeat the whole discovery chain.
const EXE_FILE = path.join(LOG_DIR, 'server.exe');

// ---------- PID file ----------
function writePidFile() {
  try {
    fs.writeFileSync(PID_FILE, String(process.pid), 'utf8');
  } catch (_) { /* the service still works without it */ }
  try {
    fs.writeFileSync(EXE_FILE, process.execPath, 'utf8');
  } catch (_) {}
}
function removePidFile() {
  try {
    if (fs.existsSync(PID_FILE)) fs.unlinkSync(PID_FILE);
  } catch (_) {}
  try {
    if (fs.existsSync(EXE_FILE)) fs.unlinkSync(EXE_FILE);
  } catch (_) {}
}
writePidFile();
// NOTE: registering a listener for SIGINT / SIGTERM REPLACES the default
// behaviour, which is to terminate the process. The handler therefore has
// to exit explicitly, otherwise Ctrl+C would no longer stop the service.
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    removePidFile();
    process.exit(0);
  });
}
process.on('exit', removePidFile);

// ---------- 日志 ----------
// 时间戳用本地时间（此前用 toISOString() 写的是 UTC，日志时间比实际早 8 小时，
// 排查时容易误判"很久没动静了"）
function localTimestamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function log(level, msg, extra) {
  const ts = localTimestamp();
  const line = `[${ts}] [${level}] ${msg}${extra !== undefined ? ' ' + (typeof extra === 'string' ? extra : JSON.stringify(extra)) : ''}\n`;
  fs.appendFile(LOG_FILE, line, () => {});
  if (level === 'ERROR' || level === 'WARN') process.stderr.write(line);
  else process.stdout.write(line);
}

/**
 * 读取日志文件尾部若干行（供页面导出/排障用）。
 * 日志文件可能很大，只取末尾部分，并按行倒序裁剪。
 */
async function readLogTail(maxLines = 300) {
  if (!fs.existsSync(LOG_FILE)) return [];
  const stat = fs.statSync(LOG_FILE);
  // 最多读 256KB 的尾部，足够覆盖几千行
  const maxBytes = 256 * 1024;
  const start = Math.max(0, stat.size - maxBytes);
  const fd = fs.openSync(LOG_FILE, 'r');
  try {
    const buf = Buffer.alloc(stat.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const all = buf.toString('utf8').split(/\r?\n/).filter((l) => l.trim());
    return all.slice(-maxLines);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 从用户粘贴的内容里解析 stok。
 * 用户通常直接复制路由器后台地址栏的整条 URL：
 *   http://192.168.31.1/cgi-bin/luci/;stok=<32位十六进制令牌>/web/home
 * 也可能只复制了 32 位 stok 本身。
 */
function parseStokFromInput(text) {
  const s = String(text || '').trim();
  if (!s) return '';
  const m = s.match(/stok=([0-9a-fA-F]{32})/);
  if (m) return m[1].toLowerCase();
  if (/^[0-9a-fA-F]{32}$/.test(s)) return s.toLowerCase();
  return '';
}

// ---------- 网段自动识别 ----------
// 换设备/换网络后仍要能找到小米路由器，所以不能只取"第一个私有 IPv4"：
//   - 笔记本上常有 Hyper-V / VMware / VirtualBox / Docker / WSL / VPN 等虚拟网卡，
//     它们往往排在真实网卡前面，末位换 .1 会得到错误地址。
// 策略：枚举所有私有 IPv4 → 排除明显的虚拟网卡 → 逐个探测候选是否是小米路由器。
const VIRTUAL_IFACE_HINTS = [
  'vethernet', 'hyper-v', 'vmware', 'virtualbox', 'vbox', 'docker', 'wsl',
  'loopback', 'tap-windows', 'vpn', 'tailscale', 'zerotier', 'npcap',
  'bluetooth', 'teredo', 'isatap', 'pseudo', 'virtual', 'radmin', 'hamachi',
  'openvpn', 'wireguard', 'wintun', 'pptp', 'l2tp', 'sstp', 'zeroconf',
];

/** 判断某个网卡名是否像虚拟网卡 */
function isVirtualIface(name) {
  const n = String(name || '').toLowerCase();
  return VIRTUAL_IFACE_HINTS.some((h) => n.includes(h));
}

/**
 * 枚举本机所有可能通向路由器的私有网段候选。
 * @returns {Array<{ip:string,gateway:string,iface:string,virtual:boolean}>}
 */
function detectGateway() {
  const nets = os.networkInterfaces();
  const candidates = [];
  const seen = new Set();
  for (const name of Object.keys(nets)) {
    for (const ni of nets[name] || []) {
      if (ni.family !== 'IPv4' || ni.internal) continue;
      const ip = ni.address;
      if (!/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)) continue;
      const parts = ip.split('.');
      const gateway = parts.slice(0, 3).concat('1').join('.');
      const key = ip + '|' + name;
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push({ ip, gateway, iface: name, virtual: isVirtualIface(name) });
    }
  }
  // 真实网卡排前面，虚拟网卡排后面
  candidates.sort((a, b) => (a.virtual ? 1 : 0) - (b.virtual ? 1 : 0));
  return candidates;
}

/**
 * 探测某个地址是不是小米路由器（调免登录的 init_info）。
 * @returns {Promise<{ok:boolean,model:string,routerName:string,romversion:string,raw:string}>}
 */
async function probeRouter(host) {
  try {
    const r = await requestRouter({ host, rawPath: '/cgi-bin/luci/api/xqsystem/init_info', method: 'GET' });
    let info = {};
    try { info = JSON.parse(r.text) || {}; } catch (_) {}
    const ok = r.status === 200 && (info.code === 0 || !!info.hardware);
    return {
      ok,
      status: r.status,
      model: info.hardware || info.model || '',
      routerName: info.routername || '',
      romversion: info.romversion || '',
      raw: r.text.slice(0, 300),
    };
  } catch (e) {
    return { ok: false, error: e.message, model: '', routerName: '', romversion: '' };
  }
}


const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
};

function sendJSON(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  });
  res.end(body);
}

function readBody(req, limitBytes = 60 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limitBytes) {
        reject(new Error('请求体超过 60MB 限制'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * 向路由器发起请求
 * @returns {Promise<{status:number, text:string, headers:object}>}
 */
function requestRouter({ host, stok, apiPath, method, body, contentType, rawPath }) {
  return new Promise((resolve, reject) => {
    let targetHost = String(host || '192.168.31.1').trim();
    if (/^https?:\/\//i.test(targetHost)) {
      targetHost = targetHost.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    }
    const safeStok = String(stok || '').trim();
    // rawPath 用于免登录探测（如 init_info 不带 stok 段）
    const urlPath = rawPath || `/cgi-bin/luci/;stok=${encodeURIComponent(safeStok)}/api/${apiPath}`;

    const opts = {
      hostname: targetHost.split(':')[0],
      port: targetHost.split(':')[1] ? Number(targetHost.split(':')[1]) : 80,
      path: urlPath,
      method: method || 'POST',
      headers: {
        Host: targetHost,
        'User-Agent': 'Mozilla/5.0 (compatible; localMiwifi/1.0)',
        Referer: `http://${targetHost}/`,
        Accept: 'application/json, text/plain, */*',
      },
      timeout: 15000,
    };
    if (body != null) {
      opts.headers['Content-Type'] = contentType || 'application/x-www-form-urlencoded';
      opts.headers['Content-Length'] = Buffer.isBuffer(body)
        ? body.length
        : Buffer.byteLength(String(body));
    }

    const req = http.request(opts, (resp) => {
      const chunks = [];
      resp.on('data', (c) => chunks.push(c));
      resp.on('end', () => {
        resolve({
          status: resp.statusCode || 0,
          text: Buffer.concat(chunks).toString('utf8'),
          headers: resp.headers || {},
        });
      });
    });
    req.on('timeout', () => req.destroy(new Error('连接路由器超时（15s）')));
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

/** 判断是否添加成功：宽松解析，兼容不同固件的返回格式 */
function judgeSuccess(text, status) {
  if (status < 200 || status >= 300) return false;
  if (!text) return false;
  let obj;
  try {
    obj = JSON.parse(text);
  } catch (_) {
    // 非 JSON：有些固件返回纯文本
    if (/成功|success|ok/i.test(text) && !/失败|fail|error|invalid/i.test(text)) return true;
    return false;
  }
  if (typeof obj === 'object' && obj !== null) {
    // code === 0 是最常见的成功标志
    if (obj.code === 0) return true;
    // 部分 datacenter 返回 {api:..., code:0} 或带 msg
    if (obj.result === 0 || obj.ret === 0) return true;
    if (typeof obj.msg === 'string' && /成功添加|添加成功|success/i.test(obj.msg)) return true;
  }
  return false;
}

/** 判断路由器返回是否为「stok 已失效」 */
function isInvalidToken(text) {
  if (!text) return false;
  if (/invalid token/i.test(text)) return true;
  try {
    const obj = JSON.parse(text);
    return !!(obj && (obj.code === 401 || obj.code === 403));
  } catch (_) {
    return false;
  }
}

/**
 * 常见浏览器的历史数据库位置（Windows）。
 * 换设备后用户可能用 Chrome / Firefox / 360 / QQ 等，所以要都覆盖。
 */
function browserHistoryPaths() {
  const home = os.homedir();
  const local = path.join(home, 'AppData', 'Local');
  const roaming = path.join(home, 'AppData', 'Roaming');
  const out = [];

  // Chromium 系（Edge / Chrome / 360 / QQ / Brave / Vivaldi / Opera）都遵循 User Data\Default\History
  const chromium = [
    ['Edge', path.join(local, 'Microsoft', 'Edge', 'User Data')],
    ['Chrome', path.join(local, 'Google', 'Chrome', 'User Data')],
    ['360ChromeX', path.join(roaming, '360ChromeX', 'Chrome', 'User Data')],
    ['360Chrome', path.join(local, '360Chrome', 'Chrome', 'User Data')],
    ['QQBrowser', path.join(local, 'Tencent', 'QQBrowser', 'User Data')],
    ['Brave', path.join(local, 'BraveSoftware', 'Brave-Browser', 'User Data')],
    ['Vivaldi', path.join(local, 'Vivaldi', 'User Data')],
    ['Opera', path.join(roaming, 'Opera Software', 'Opera Stable')],
    ['Sogou', path.join(roaming, 'SogouExplorer', 'Webkit')],
    ['Liebao', path.join(local, 'liebao\\User Data')],
    ['CentBrowser', path.join(local, 'CentBrowser', 'User Data')],
    ['Thorium', path.join(local, 'Thorium', 'User Data')],
  ];
  for (const [name, userData] of chromium) {
    if (!fs.existsSync(userData)) continue;
    // 收集该浏览器下的所有 Profile（Default / Profile 1 / Profile 2 ...）
    let profiles = [];
    try {
      profiles = fs.readdirSync(userData).filter((d) => {
        if (d === 'Default' || /^Profile \d+$/.test(d)) return true;
        try { return fs.statSync(path.join(userData, d)).isDirectory(); } catch (_) { return false; }
      });
    } catch (_) {}
    for (const prof of profiles) {
      const hist = path.join(userData, prof, 'History');
      if (fs.existsSync(hist)) out.push({ browser: name, profile: prof, file: hist });
    }
  }

  // Firefox 用 places.sqlite（结构不同，用同样的裸扫即可）
  const firefox = path.join(roaming, 'Mozilla', 'Firefox', 'Profiles');
  if (fs.existsSync(firefox)) {
    try {
      for (const prof of fs.readdirSync(firefox)) {
        const f = path.join(firefox, prof, 'places.sqlite');
        if (fs.existsSync(f)) out.push({ browser: 'Firefox', profile: prof, file: f });
      }
    } catch (_) {}
  }

  return out;
}

/**
 * 从浏览器历史文件里提取 stok 候选。
 * 直接对文件做二进制扫描（URL 以明文存在 SQLite 里），**不需要 Python / sqlite3**，
 * 这样在别人的机器上零依赖也能跑。
 */
function collectStokCandidates() {
  const found = [];
  const seen = new Set();
  const files = browserHistoryPaths();
  for (const { browser, profile, file } of files) {
    let buf;
    try {
      // 浏览器运行时文件可能被占用，复制一份再读
      const tmp = path.join(LOG_DIR, `hist_${Date.now()}_${Math.random().toString(16).slice(2, 8)}.tmp`);
      try {
        fs.copyFileSync(file, tmp);
        buf = fs.readFileSync(tmp);
      } catch (_) {
        buf = fs.readFileSync(file); // 复制失败就原地读
      } finally {
        try { fs.unlinkSync(tmp); } catch (_) {}
      }
    } catch (_) {
      continue;
    }
    if (!buf || buf.length < 16) continue;
    // SQLite 里 URL 是 UTF-8 文本，用 latin1 逐字节匹配即可（ASCII 范围安全）
    const text = buf.toString('latin1');
    const re = /stok=([0-9a-fA-F]{32})/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      const s = m[1].toLowerCase();
      if (!seen.has(s)) {
        seen.add(s);
        // 记录位置：SQLite 里新写入的记录位置更靠后，用来排序"最新优先"
        found.push({ stok: s, browser, profile, pos: m.index });
      }
    }
  }
  // 按位置倒序 → 最近访问过的 stok 排前面，优先验证它们
  found.sort((a, b) => b.pos - a.pos);
  log('INFO', '扫描浏览器历史', { 浏览器数: files.length, 候选stok: found.length });
  return found;
}


/** 验证单个 stok 是否仍然有效（无效=路由器返回 401/Invalid token） */
async function verifyStok(host, stok) {
  if (!/^[a-fA-F0-9]{32}$/.test(String(stok || ''))) return false;
  try {
    const body = 'payload=' + encodeURIComponent(JSON.stringify({ api: 0 }));
    const r = await requestRouter({ host, stok, apiPath: 'xqdatacenter/request', method: 'POST', body });
    return !isInvalidToken(r.text);
  } catch (_) {
    return false;
  }
}

/**
 * 自动找一个仍然有效的 stok（stok 会随路由器会话失效，需要能自愈）。
 * @returns {Promise<string>} 有效 stok；找不到返回空串
 */
async function refreshStok(host) {
  const candidates = collectStokCandidates();
  if (!candidates.length) return '';
  for (const c of candidates.slice(0, 10)) {
    if (await verifyStok(host, c.stok)) {
      log('INFO', 'stok 自动刷新成功', { stok: c.stok.slice(0, 8) + '…', 来源: `${c.browser}/${c.profile}` });
      return c.stok;
    }
  }
  return '';
}

/** 从返回里提取新建任务的 id（api=520 返回 {code:0, tasks:[{id:"..."}]}） */
function extractTaskId(text) {
  try {
    const obj = JSON.parse(text);
    const t = obj?.tasks?.[0];
    if (t && t.id) return String(t.id);
  } catch (_) {}
  return '';
}

/**
 * 把路由器返回的错误翻译成人话。
 * 这里的错误码是小米 datacenter 的下载引擎内部码，已在 R1D 固件 2.26.6 上实测确认。
 */
function explainRouterResponse(text) {
  if (!text) return '';
  let obj = null;
  try { obj = JSON.parse(text); } catch (_) {}
  const code = obj && typeof obj.code === 'number' ? obj.code : null;
  const msg = (obj && obj.msg) || '';

  // 顶层的引擎级错误（code 非 0 且没有 tasks）
  if (code !== null && code !== 0) {
    const table = {
      1: '请求参数不完整（多为 stok 为空或 payload 字段名不对）',
      2010: '任务已存在（同一个链接重复添加了）',
      2013: '迅雷引擎内部错误（常见于无效磁力/链接或引擎未就绪）',
      2015: '迅雷引擎未连接上，无法创建任务',
      2016: '迅雷加速未生效（不影响下载本身）／链接无效',
      2031: '资源无效，迅雷无法获取（链接失效或种子不存在）',
      2034: '迅雷引擎已停止，需要先在路由器后台或手机 APP 里开启下载引擎',
      2038: '当前没有下载任务 / 引擎状态异常',
      2512: '插件不存在',
      2530: '插件不可用',
      3100: '该计算任务已在运行中',
      3101: '找不到对应任务（任务可能已完成或已被删除）',
      1001: '删除文件失败',
    };
    if (table[code]) return table[code] + (msg ? `（路由器原始信息：${msg.trim()}）` : '');
    if (msg) return `路由器返回 code=${code}：${msg.trim()}`;
    return `路由器返回 code=${code}`;
  }
  // code=0 但任务级有错误码
  const taskErr = obj?.tasks?.[0]?.datacenterErrorCode;
  if (taskErr !== undefined && taskErr !== 0) {
    const t = {
      2010: '任务已存在',
      2016: '迅雷加速未生效（不影响下载本身）',
      2034: '迅雷引擎已停止，请先开启下载引擎',
    };
    return t[taskErr] ? t[taskErr] + `（任务错误码 ${taskErr}）` : `任务错误码 ${taskErr}`;
  }
  return '';
}

/**
 * 构造 payload JSON：模板支持占位符 {url} {path}
 *
 * 实测结论（小米 R1D 固件 2.26.6，datacenter api 编号已逐个验证）：
 *   添加下载任务  →  { "api": 520, "urls": "<链接>", "pathForUserData": "<相对目录>" }
 *   查询任务列表  →  { "api": 503 }
 *   查询单任务    →  { "api": 515, "ids": "<任务id>" }
 * 注意：参数名是 urls（复数），不是 url；路径参数名是 pathForUserData（相对用户数据盘的目录）。
 * 之前用的 { "api": 0, "url": ... } 是无效占位符，路由器会返回 "api not exists."。
 */
function buildPayload(template, url, pathValue) {
  const DEFAULT_TPL = '{"api": 520, "urls": "{url}", "pathForUserData": "{path}"}';
  let tpl = String(template || DEFAULT_TPL).trim();
  if (!tpl) tpl = DEFAULT_TPL;
  tpl = tpl.replaceAll('{url}', jsonEscape(url));
  tpl = tpl.replaceAll('{path}', jsonEscape(pathValue || ''));
  return tpl;
}

/** 把保存目录转成 pathForUserData 需要的相对路径（相对用户数据盘根） */
function toRelativeUserPath(p) {
  let s = String(p || '').trim();
  if (!s) return '';
  // 去掉 /userdisk/data 前缀，得到相对目录
  s = s.replace(/^\/userdisk\/data\/?/i, '');
  s = s.replace(/^\/+/, '').replace(/\/+$/, '');
  return s;
}

function jsonEscape(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r');
}

/** 构造 multipart body（种子上传） */
function buildMultipart(fileName, fileBuffer, target) {
  const boundary = '----localMiwifiBoundary' + Date.now().toString(16);
  const head = [];
  // 注意 filename 用简单名，避免中文乱码问题
  head.push(`--${boundary}\r\n`);
  head.push(`Content-Disposition: form-data; name="file"; filename="${fileName.replace(/"/g, '')}"\r\n`);
  head.push('Content-Type: application/octet-stream\r\n\r\n');
  const part1 = Buffer.from(head.join(''), 'utf8');
  const mid = Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="target"\r\n\r\n${target || ''}\r\n--${boundary}--\r\n`, 'utf8');
  return { body: Buffer.concat([part1, fileBuffer, mid]), contentType: `multipart/form-data; boundary=${boundary}` };
}

// ---------- 路由 ----------

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const filePath = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found: ' + rel);
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(data);
  });
}

async function handleApi(req, res, pathname) {
  // 解析用户粘贴的整条路由器后台 URL，一次取出 stok + 路由器地址
  if (pathname === '/api/parse-url' && req.method === 'POST') {
    try {
      const raw = await readBody(req);
      const { text } = JSON.parse(raw.toString('utf8') || '{}');
      const s = String(text || '').trim();
      const stok = parseStokFromInput(s);
      let host = '';
      const hm = s.match(/https?:\/\/([^\/\s:;]+)/i);
      if (hm) host = hm[1];
      // 顺便验证这个组合是否真的能用
      let verified = false, model = '';
      if (host && stok) {
        const p = await probeRouter(host);
        verified = p.ok;
        model = p.model || '';
      }
      log('INFO', `解析粘贴内容 stok=${stok ? stok.slice(0, 8) + '…' : '(无)'} host=${host || '(无)'} 验证=${verified}`);
      sendJSON(res, 200, { ok: !!stok, stok, host, verified, model });
    } catch (e) {
      log('ERROR', 'parse-url 失败: ' + e.message);
      sendJSON(res, 200, { ok: false, error: e.message });
    }
    return;
  }

  // 用管理密码登录路由器后端换取 stok（换设备时最省事的路径）
  // 安全约定：密码只在内存中参与一次哈希运算，不落盘、不写日志、不回传给前端。
  if (pathname === '/api/router-login' && req.method === 'POST') {
    const t0 = Date.now();
    try {
      const raw = await readBody(req);
      const { host, password } = JSON.parse(raw.toString('utf8') || '{}');
      const target = String(host || '').trim();
      if (!String(password || '')) {
        log('WARN', '路由器登录请求缺少密码', { host: target });
        sendJSON(res, 200, { ok: false, error: '请输入管理密码' });
        return;
      }
      const { loginForStok, getFailedAttempts } = require('./router-login');
      // 把 router-login 内部的每一步也写进服务端日志，便于事后追溯
      const logger = (level, msg, extra) => log(level, `[router-login] ${msg}`, extra);
      const r = await loginForStok(target, password, { logger });
      // 日志里刻意不记录密码，只记录结果
      log(r.ok ? 'INFO' : 'WARN', `路由器后台登录 ${target} -> ${r.ok ? '成功' : '失败'}${r.error ? ' (' + r.error + ')' : ''}`, {
        耗时ms: r.elapsedMs ?? (Date.now() - t0),
        累计失败次数: getFailedAttempts(),
      });
      if (r.ok) {
        // 再验证一次这个 stok 是否真的能用
        const valid = await verifyStok(target, r.stok);
        log(valid ? 'INFO' : 'WARN', `登录所得 stok 校验 ${valid ? '通过' : '未通过'}`, { host: target });
        sendJSON(res, 200, {
          ok: valid,
          stok: r.stok,
          message: valid ? '登录成功，已获取有效 stok' : '登录成功但 stok 未通过校验',
          elapsedMs: r.elapsedMs,
          attempts: r.attempts,
          remainingAttempts: Math.max(0, 3 - getFailedAttempts()),
        });
      } else {
        sendJSON(res, 200, {
          ok: false,
          error: r.error || '登录失败',
          code: r.code,
          elapsedMs: r.elapsedMs,
          attempts: r.attempts,
          remainingAttempts: Math.max(0, 3 - getFailedAttempts()),
        });
      }
    } catch (e) {
      log('ERROR', '路由器登录失败: ' + e.message, { stack: e.stack });
      sendJSON(res, 200, { ok: false, error: e.message });
    }
    return;
  }

  // 页面日志：前端把每个关键动作同步到这里，统一写进 logs/server.log
  // 这样"页面上发生了什么"和"服务端日志"是同一份数据，便于下次开发复盘。
  if (pathname === '/api/page-log' && req.method === 'POST') {
    try {
      const raw = await readBody(req);
      const { level, message, extra, source } = JSON.parse(raw.toString('utf8') || '{}');
      const lv = ['ERROR', 'WARN', 'INFO', 'DEBUG'].includes(level) ? level : 'INFO';
      const msg = String(message || '').slice(0, 500);
      const prefix = source ? `[page:${source}]` : '[page]';
      // 额外的 payload 字段单独展开成 JSON，便于 grep
      let tail = '';
      if (extra !== undefined && extra !== null && extra !== '') {
        tail = ' ' + (typeof extra === 'string' ? extra : JSON.stringify(extra));
        if (tail.length > 600) tail = tail.slice(0, 600) + '…';
      }
      log(lv, `${prefix} ${msg}${tail}`);
      sendJSON(res, 200, { ok: true });
    } catch (e) {
      log('ERROR', '页面日志写入失败: ' + e.message);
      sendJSON(res, 200, { ok: false, error: e.message });
    }
    return;
  }

  // 读取服务端日志尾部（供页面"拉取服务端日志"按钮使用）
  // GET/POST 都接受，方便前端用 fetch 或 postJSON 两种方式调用
  if (pathname === '/api/server-log' && (req.method === 'GET' || req.method === 'POST')) {
    try {
      const lines = await readLogTail(300);
      sendJSON(res, 200, { ok: true, file: LOG_FILE, lines, count: lines.length });
    } catch (e) {
      log('ERROR', '读取服务端日志失败: ' + e.message);
      sendJSON(res, 200, { ok: false, error: e.message, lines: [] });
    }
    return;
  }

  // 自动识别网段：返回本机 IP 与推断的网关（.1）
  if (pathname === '/api/detect-network' && req.method === 'GET') {
    const candidates = detectGateway();
    log('INFO', '网段识别', candidates.map((c) => `${c.gateway}(${c.iface}${c.virtual ? ',虚拟' : ''})`));
    sendJSON(res, 200, { ok: candidates.length > 0, candidates });
    return;
  }

  // 连通性测试：调免登录的 init_info（不带 stok 段）
  if (pathname === '/api/ping' && req.method === 'POST') {
    try {
      const raw = await readBody(req);
      const { host } = JSON.parse(raw.toString('utf8') || '{}');
      const r = await probeRouter(host);
      const result = {
        ok: r.ok, status: r.status,
        model: r.model || '',
        routerName: r.routerName || '',
        romversion: r.romversion || '',
        raw: r.raw || (r.error || ''),
      };
      log(r.ok ? 'INFO' : 'WARN', `连接测试 host=${host} -> ${r.ok ? 'OK' : 'FAIL'}`, { status: r.status, model: result.model });
      sendJSON(res, 200, result);
    } catch (e) {
      log('ERROR', `连接测试失败: ${e.message}`);
      sendJSON(res, 200, { ok: false, error: e.message });
    }
    return;
  }

  // 从本机浏览器历史自动提取路由器 stok（仅本机读取，不上传）
  if (pathname === '/api/find-stok' && req.method === 'GET') {
    try {
      // 验证 stok 时要打到**真正的**路由器上，所以先探测出正确地址
      let routerHost = '';
      try {
        const cands = detectGateway();
        const probes = await Promise.all(cands.map(async (c) => ({ gw: c.gateway, ...(await probeRouter(c.gateway)) })));
        const hit = probes.find((p) => p.ok);
        routerHost = hit ? hit.gw : (cands[0]?.gateway || '192.168.31.1');
      } catch (_) {
        routerHost = '192.168.31.1';
      }
      const candidates = collectStokCandidates();

      // 逐个验证 stok 是否有效（无效=返回 code 401）
      const valid = [], invalid = [];
      for (const c of candidates.slice(0, 10)) {
        if (await verifyStok(routerHost, c.stok)) valid.push(c); else invalid.push(c);
      }
      log('INFO', '提取stok候选', { total: candidates.length, valid: valid.length });
      sendJSON(res, 200, {
        ok: valid.length > 0,
        stoks: valid.map((v) => v.stok),
        sources: valid.map((v) => `${v.browser}/${v.profile}`),
        invalidCount: invalid.length,
        scannedBrowsers: [...new Set(candidates.map((c) => c.browser))],
      });
    } catch (e) {
      log('ERROR', 'find-stok 失败: ' + e.message);
      sendJSON(res, 200, { ok: false, error: e.message, stoks: [] });
    }
    return;
  }

  // 扫描局域网内的候选地址，找出真正的小米路由器
  // （换设备后网段可能不同，必须靠探测确认，不能靠猜末位 .1）
  if (pathname === '/api/scan-routers' && req.method === 'GET') {
    try {
      const cands = detectGateway();
      const list = [];
      // 并发探测所有候选网关
      await Promise.all(cands.map(async (c) => {
        const p = await probeRouter(c.gateway);
        list.push({ ...c, ...p });
      }));
      // 真路由器排前面：先按「是不是小米路由器」，再按「虚拟网卡」
      list.sort((a, b) => {
        if (a.ok !== b.ok) return a.ok ? -1 : 1;
        return (a.virtual ? 1 : 0) - (b.virtual ? 1 : 0);
      });
      const found = list.filter((x) => x.ok);
      log('INFO', `局域网扫描 完成：${cands.length} 个候选，命中 ${found.length} 个小米路由器`);
      sendJSON(res, 200, {
        ok: found.length > 0,
        routers: found,
        candidates: list,
        best: found[0]?.gateway || (list[0]?.gateway || ''),
      });
    } catch (e) {
      log('ERROR', '局域网扫描失败: ' + e.message);
      sendJSON(res, 200, { ok: false, error: e.message, routers: [], candidates: [] });
    }
    return;
  }

  // 校验指定 stok 是否仍然有效（前端在添加前先自检，避免白跑一轮）
  if (pathname === '/api/verify-stok' && req.method === 'POST') {
    const t0 = Date.now();
    try {
      const raw = await readBody(req);
      const { host, stok } = JSON.parse(raw.toString('utf8') || '{}');
      const s = String(stok || '').trim();
      const masked = s ? s.slice(0, 8) + '…' + s.slice(-4) : '(空)';
      if (!s) {
        log('WARN', 'stok 校验： stok 为空');
        sendJSON(res, 200, { ok: false, valid: false, error: 'stok 为空', message: '请先获取 stok' });
        return;
      }
      if (!/^[a-fA-F0-9]{32}$/.test(s)) {
        log('WARN', `stok 校验： 格式不合法 stok=${masked}`);
        sendJSON(res, 200, {
          ok: false, valid: false,
          error: 'stok 格式不合法（应为 32 位十六进制）',
          message: 'stok 格式不合法，请重新获取',
        });
        return;
      }
      const valid = await verifyStok(host, s);
      const elapsed = Date.now() - t0;
      // 顺带探测一下路由器本身，给出机型/名称，前端展示更直观
      let model = '', routerName = '', routerOk = false;
      try {
        const p = await probeRouter(host);
        routerOk = p.ok; model = p.model || ''; routerName = p.routerName || '';
      } catch (_) {}

      log(valid ? 'INFO' : 'WARN', `stok 校验 ${masked} => ${valid ? '有效' : '已失效'}`, {
        host, 耗时ms: elapsed, 路由器可达: routerOk, 机型: model,
      });
      sendJSON(res, 200, {
        ok: true,
        valid,
        host,
        maskedStok: masked,
        model,
        routerName,
        routerOk,
        elapsedMs: elapsed,
        message: valid
          ? `stok 有效（${routerOk ? `${model || '小米路由器'}` : '路由器已响应'}，耗时 ${elapsed}ms）`
          : 'stok 已失效，需要重新获取',
      });
    } catch (e) {
      log('ERROR', 'stok 校验失败: ' + e.message, { stack: e.stack });
      sendJSON(res, 200, { ok: false, valid: false, error: e.message });
    }
    return;
  }

  // 探测路由器 datacenter 支持的 api 操作码（只读：只发 {api:N} 空参数，不改状态）
  if (pathname === '/api/probe-api' && req.method === 'POST') {
    try {
      const raw = await readBody(req);
      const { host, stok, from, to } = JSON.parse(raw.toString('utf8') || '{}');
      const start = Math.max(1, Number(from) || 1);
      const end = Math.min(2000, Number(to) || 700);
      const found = [];
      for (let api = start; api <= end; api++) {
        const body = 'payload=' + encodeURIComponent(JSON.stringify({ api }));
        try {
          const r = await requestRouter({ host, stok, apiPath: 'xqdatacenter/request', method: 'POST', body });
          // "api not exists" = 不支持；其余都算存在
          if (!/api not exists/i.test(r.text)) {
            found.push({ api, response: r.text.slice(0, 160) });
          }
        } catch (_) {}
      }
      log('INFO', `API探测 ${start}-${end}`, { found: found.length });
      sendJSON(res, 200, { ok: true, found });
    } catch (e) {
      sendJSON(res, 200, { ok: false, error: e.message, found: [] });
    }
    return;
  }

  // 下载引擎状态预检：添加任务前先看引擎是否在运行，避免用户白等
  if (pathname === '/api/engine-status' && req.method === 'POST') {
    try {
      const raw = await readBody(req);
      const { host, stok } = JSON.parse(raw.toString('utf8') || '{}');
      const call = async (payloadObj, stokToUse) => {
        const body = 'payload=' + encodeURIComponent(JSON.stringify(payloadObj));
        const r = await requestRouter({ host, stok: stokToUse, apiPath: 'xqdatacenter/request', method: 'POST', body });
        try { return JSON.parse(r.text); } catch (_) { return { code: -1, msg: r.text.slice(0, 120) }; }
      };
      let useStok = String(stok || '').trim();
      let bind = await call({ api: 512 }, useStok);
      let busy = await call({ api: 518 }, useStok);

      // stok 失效时两个接口都返回 401，此时自动换新 stok 再查一次
      let stokRefreshed = false;
      if (isInvalidToken(JSON.stringify(bind)) || isInvalidToken(JSON.stringify(busy))) {
        const fresh = await refreshStok(host);
        if (fresh && fresh !== useStok) {
          useStok = fresh;
          stokRefreshed = true;
          bind = await call({ api: 512 }, useStok);
          busy = await call({ api: 518 }, useStok);
        }
      }

      // stok 失效时两个接口都返回 401，此时不能误判成"引擎未运行"
      const tokenInvalid = isInvalidToken(JSON.stringify(bind)) || isInvalidToken(JSON.stringify(busy));
      const running = bind.code === 0 && !/could not connect|has been stop/i.test(bind.msg || '');
      log('INFO', `引擎状态检查 => ${tokenInvalid ? 'stok失效' : (running ? '运行中' : '未运行')}${stokRefreshed ? '（已自动刷新 stok）' : ''}`, { bindCode: bind.code, bindMsg: (bind.msg || '').trim(), busyCode: busy.code });
      sendJSON(res, 200, {
        ok: true,
        running: tokenInvalid ? false : running,
        tokenInvalid,
        stokRefreshed,
        stok: stokRefreshed ? useStok : undefined,
        bound: bind.code === 0 ? !!(bind.isbinding) : false,
        username: bind.username || '',
        viplevel: bind.viplevel || 0,
        hasDownloading: !!busy.hasDownloading,
        message: tokenInvalid
          ? '访问令牌 stok 已失效。请点「🔑 自动获取」重新提取，或登录路由器后台复制新的 stok。'
          : running
            ? '下载引擎运行中，可以添加任务。'
            : '迅雷下载引擎未运行。请在手机「小米 WiFi」APP 里进入「下载」页面开启引擎，或在路由器后台任务管理器里开启。',
        raw: { bind, busy },
      });
    } catch (e) {
      log('ERROR', '引擎状态检查失败: ' + e.message);
      sendJSON(res, 200, { ok: false, error: e.message });
    }
    return;
  }

  // 查询路由器上的下载任务列表（api=503）
  if (pathname === '/api/task-list' && req.method === 'POST') {
    try {
      const raw = await readBody(req);
      const { host, stok } = JSON.parse(raw.toString('utf8') || '{}');
      const body = 'payload=' + encodeURIComponent(JSON.stringify({ api: 503 }));
      const r = await requestRouter({ host, stok, apiPath: 'xqdatacenter/request', method: 'POST', body });
      if (isInvalidToken(r.text)) {
        log('WARN', '查询任务列表：stok 已失效');
        sendJSON(res, 200, { ok: false, tokenInvalid: true, error: 'stok 已失效', tasks: [] });
        return;
      }
      let obj = {};
      try { obj = JSON.parse(r.text) || {}; } catch (_) {}
      const raw2 = (arr) => (arr || []).map((t) => ({
        id: String(t.id || ''),
        name: t.localFileName || t.name || '',
        address: t.address || '',
        size: t.fileTotalSize || 0,
        downloaded: t.fileDownloadedSize || 0,
        speed: t.downloadSpeed || 0,
        status: t.downloadStatus,
        errorCode: t.datacenterErrorCode,
        type: t.type,
      }));
      const tasks = [...raw2(obj.uncompletedList), ...raw2(obj.completedList)];
      log('INFO', `查询任务列表 共 ${tasks.length} 个（未完成 ${(obj.uncompletedList || []).length} / 已完成 ${(obj.completedList || []).length}）`);
      sendJSON(res, 200, { ok: true, tasks });
    } catch (e) {
      log('ERROR', '查询任务列表失败: ' + e.message);
      sendJSON(res, 200, { ok: false, error: e.message, tasks: [] });
    }
    return;
  }

  // 注意：本路由器固件的 datacenter 接口未提供「删除任务」能力
  // （已实测 api=504/505/506/507 均返回 code 0 但任务列表不变，删除需走 APP 的私有 RPC），
  // 因此这里不提供 delete-task 端点，避免给出点了没反应的死接口。

  // 批量添加下载任务（循环调用）
  if (pathname === '/api/add-tasks' && req.method === 'POST') {
    try {
      const raw = await readBody(req);
      const cfg = JSON.parse(raw.toString('utf8'));
      const { host, stok, links, payloadTemplate, apiPath, pathValue, delayMs } = cfg;
      const useApiPath = apiPath || 'xqdatacenter/request';
      if (!String(stok || '').trim()) {
        log('WARN', '批量添加被拒绝：stok 为空（前端守卫应先拦截）');
        sendJSON(res, 200, { error: 'stok 为空，无法向路由器发起请求', total: 0, successCount: 0, failCount: 0, results: [] });
        return;
      }

      let useStok = String(stok).trim();
      let results = [];
      let stokRefreshed = false;

      // 跑一轮；第一轮若因 stok 失效（401）全灭，则自动换新 stok 重跑整批。
      // 场景：stok 随路由器会话过期，前端 localStorage 里存的还是旧值。
      const runOnce = async (stokToUse) => {
        const out = [];
        for (let i = 0; i < links.length; i++) {
          const link = String(links[i] || '').trim();
          if (!link) continue;
          const payload = buildPayload(payloadTemplate, link, toRelativeUserPath(pathValue));
          const body = 'payload=' + encodeURIComponent(payload);
          let item;
          try {
            const r = await requestRouter({ host, stok: stokToUse, apiPath: useApiPath, method: 'POST', body });
            item = {
              index: i + 1,
              url: link,
              success: judgeSuccess(r.text, r.status),
              status: r.status,
              response: r.text.slice(0, 1000),
              taskId: extractTaskId(r.text),
              hint: explainRouterResponse(r.text),
              tokenInvalid: isInvalidToken(r.text),
            };
          } catch (e) {
            item = { index: i + 1, url: link, success: false, error: e.message, tokenInvalid: false };
          }
          out.push(item);
          if (delayMs && i < links.length - 1) {
            await new Promise((r) => setTimeout(r, Math.min(Number(delayMs) || 0, 5000)));
          }
        }
        return out;
      };

      results = await runOnce(useStok);

      // stok 失效判定：整批全部返回 401/Invalid token
      const allTokenInvalid = results.length > 0 && results.every((r) => r.tokenInvalid);
      if (allTokenInvalid) {
        log('WARN', `stok 已失效（${results.length} 个请求全部返回 401），尝试自动刷新`);
        const fresh = await refreshStok(host);
        if (fresh && fresh !== useStok) {
          useStok = fresh;
          stokRefreshed = true;
          log('INFO', `已换用新 stok ${fresh.slice(0, 8)}… 重跑整批`);
          results = await runOnce(useStok);
        } else {
          log('WARN', '未能自动获取有效 stok（可能需要重新登录路由器后台）');
        }
      }

      const successCount = results.filter((r) => r.success).length;
      log('INFO', `批量添加 host=${host} apiPath=${useApiPath} 保存目录=${toRelativeUserPath(pathValue) || '(默认)'} 总数=${results.length} 成功=${successCount} 失败=${results.length - successCount}${stokRefreshed ? '（已自动刷新 stok）' : ''}`);
      const failed = results.filter((r) => !r.success);
      if (failed.length) log('WARN', '添加失败明细', failed.map((f) => ({ url: f.url.slice(0, 80), status: f.status, error: f.error, hint: f.hint, response: f.response?.slice(0, 120) })));
      sendJSON(res, 200, {
        total: results.length,
        successCount,
        failCount: results.length - successCount,
        results,
        stokRefreshed,
        stok: stokRefreshed ? useStok : undefined,
      });
    } catch (e) {
      log('ERROR', '批量添加异常: ' + e.stack);
      sendJSON(res, 200, { error: e.message, total: 0, successCount: 0, failCount: 0, results: [] });
    }
    return;
  }

  // 上传单个种子文件
  if (pathname === '/api/upload-torrent' && req.method === 'POST') {
    try {
      const raw = await readBody(req);
      const cfg = JSON.parse(raw.toString('utf8'));
      const { host, stok, fileName, fileBase64, target, apiPath } = cfg;
      const buffer = Buffer.from(fileBase64 || '', 'base64');
      if (!buffer.length) throw new Error('文件数据为空');
      const { body, contentType } = buildMultipart(fileName, buffer, target);
      const r = await requestRouter({
        host, stok,
        apiPath: apiPath || 'xqdatacenter/upload',
        method: 'POST',
        body,
        contentType,
      });
      const ok = judgeSuccess(r.text, r.status);
      log(ok ? 'INFO' : 'WARN', `种子上传 host=${host} file=${fileName} size=${buffer.length} -> ${ok ? 'OK' : 'FAIL'}`, { status: r.status, response: r.text.slice(0, 200) });
      sendJSON(res, 200, {
        success: ok,
        status: r.status,
        response: r.text.slice(0, 1500),
        fileName,
        size: buffer.length,
      });
    } catch (e) {
      log('ERROR', '种子上传异常: ' + e.message);
      sendJSON(res, 200, { success: false, error: e.message });
    }
    return;
  }

  sendJSON(res, 404, { error: 'Unknown API: ' + pathname });
}

const server = http.createServer(async (req, res) => {
  const parsed = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = parsed.pathname;

  if (req.method === 'OPTIONS') {
    sendJSON(res, 200, {});
    return;
  }

  // API 访问日志：任何 API 调用都留痕（含来源 IP），便于确认"请求到底有没有到后端"
  // 例外：/api/page-log 是页面日志的写入通道本身，记它会形成"日志套日志"的噪音。
  const apiStart = Date.now();
  let apiStatus = 200;
  if (pathname.startsWith('/api/') && pathname !== '/api/page-log') {
    res.on('finish', () => {
      apiStatus = res.statusCode || 200;
      const ms = Date.now() - apiStart;
      const level = apiStatus >= 400 || ms > 10000 ? 'WARN' : 'INFO';
      log(level, `API ${req.method} ${pathname} -> ${apiStatus} ${ms}ms from ${req.socket.remoteAddress || '-'}`);
    });
  }

  try {
    if (pathname.startsWith('/api/')) {
      await handleApi(req, res, pathname);
    } else {
      serveStatic(req, res, pathname);
    }
  } catch (e) {
    log('ERROR', '未捕获异常: ' + e.stack);
    sendJSON(res, 200, { error: e.message });
  }
});

server.listen(PORT, HOST, async () => {
  const nets = os.networkInterfaces();
  const ips = [];
  for (const name of Object.keys(nets)) {
    for (const n of nets[name] || []) {
      if (n.family === 'IPv4' && !n.internal) ips.push({ ip: n.address, iface: name });
    }
  }
  const gw = detectGateway();
  log('INFO', `localMiwifi 启动 端口=${PORT} 日志=${LOG_FILE}`);
  if (gw.length) log('INFO', '检测到网段', gw.map((c) => `${c.gateway}(${c.iface})`));
  console.log('==================================================');
  console.log('  localMiwifi 局域网下载助手已启动');
  console.log('--------------------------------------------------');
  console.log(`  本机访问:   http://localhost:${PORT}`);
  ips.forEach((x) => console.log(`  局域网访问: http://${x.ip}:${PORT}   [${x.iface}]`));
  if (gw.length) console.log(`  网段候选:   ${gw.map((c) => c.gateway).join('  ')}`);
  console.log(`  日志文件:   ${LOG_FILE}`);
  console.log('--------------------------------------------------');
  console.log('  正在探测局域网内的小米路由器…');
  console.log('==================================================');

  // 启动即探测一次，把真正的路由器地址打印出来（换设备后不用手动猜）
  try {
    const cands = detectGateway();
    const results = await Promise.all(cands.map(async (c) => ({ ...c, ...(await probeRouter(c.gateway)) })));
    const found = results.filter((r) => r.ok);
    if (found.length) {
      log('INFO', '探测到小米路由器', found.map((f) => `${f.gateway} ${f.model}`));
      found.forEach((f) => {
        console.log(`  ✅ 找到路由器: ${f.gateway}  机型 ${f.model || '未知'}${f.romversion ? '  固件 ' + f.romversion : ''}`);
      });
      console.log('--------------------------------------------------');
      console.log('  打开上面的网址即可开始使用（stok 会自动获取）');
    } else {
      log('WARN', '未探测到小米路由器，请确认设备已连上路由器 WiFi/网线');
      console.log('  ⚠️ 未探测到小米路由器，请确认本机已连上路由器网络');
      console.log('     页面里可用「⚙ 设置」手动填写路由器地址');
    }
  } catch (e) {
    log('WARN', '启动探测失败: ' + e.message);
  }
  console.log('==================================================');
});

