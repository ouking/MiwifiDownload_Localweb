'use strict';

const $ = (id) => document.getElementById(id);
const MAX_LINKS = 10;

let selectedTorrent = null;

// ============================================================
//  运行日志系统
//  目的：把"页面上到底发生了什么"完整记录下来，既显示在页面里，
//  也同步写进服务端 logs/server.log。下次改代码/排障时，
//  把这段日志贴出来就能还原现场，不用再靠猜。
// ============================================================
const LOG_MAX_LINES = 500;
const logBuffer = [];        // 页面内保留的日志行
let logServerSync = true;    // 是否同步到服务端

/**
 * 写一条日志。
 * @param {'DEBUG'|'INFO'|'WARN'|'ERROR'} level
 * @param {string} message
 * @param {any} [extra] 附加结构化信息
 */
function logUI(level, message, extra) {
  const lv = ['DEBUG', 'INFO', 'WARN', 'ERROR'].includes(level) ? level : 'INFO';
  const now = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const time = `${p(now.getHours())}:${p(now.getMinutes())}:${p(now.getSeconds())}`;
  let extraText = '';
  if (extra !== undefined && extra !== null && extra !== '') {
    try {
      extraText = typeof extra === 'string' ? extra : JSON.stringify(extra);
    } catch (_) {
      extraText = String(extra);
    }
  }
  logBuffer.push({ time, level: lv, message: String(message), extra: extraText });
  while (logBuffer.length > LOG_MAX_LINES) logBuffer.shift();
  renderLogPanel();
  syncLogToServer(lv, String(message), extra);
  // 同时打到浏览器控制台，方便用 DevTools 排查
  const fn = lv === 'ERROR' ? console.error : lv === 'WARN' ? console.warn : lv === 'DEBUG' ? console.debug : console.log;
  fn(`[localMiwifi][${time}][${lv}] ${message}` + (extraText ? ' ' + extraText : ''));
}

/** 把页面日志同步到服务端（失败不影响主流程） */
async function syncLogToServer(level, message, extra) {
  if (!logServerSync) return;
  try {
    await fetch('/api/page-log', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ level, message, extra, source: 'ui' }),
    });
  } catch (_) {
    // 日志同步失败不应打断用户操作，静默忽略（下次同步时自然恢复）
  }
}

/** 重绘日志面板 */
function renderLogPanel() {
  const panel = $('logPanel');
  if (!panel) return;
  const atBottom = panel.scrollHeight - panel.scrollTop - panel.clientHeight < 40;
  panel.innerHTML = '';
  logBuffer.forEach((l) => {
    const line = document.createElement('div');
    line.className = 'log-line';
    line.dataset.lv = l.level;
    const t = document.createElement('span');
    t.className = 'lg-time';
    t.textContent = l.time;
    const lv = document.createElement('span');
    lv.className = 'lg-lv';
    lv.textContent = l.level;
    const m = document.createElement('span');
    m.className = 'lg-msg';
    m.textContent = l.message;
    line.append(t, lv, m);
    if (l.extra) {
      const ex = document.createElement('span');
      ex.className = 'lg-extra';
      ex.textContent = ' ' + l.extra;
      m.appendChild(ex);
    }
    panel.appendChild(line);
  });
  if (atBottom) panel.scrollTop = panel.scrollHeight;
}

/** 取全部日志的纯文本形式（用于复制/导出） */
function logText() {
  return logBuffer
    .map((l) => `[${l.time}] [${l.level}] ${l.message}${l.extra ? ' ' + l.extra : ''}`)
    .join('\n');
}

// ---------- 工具 ----------
function toast(msg, ms = 2600) {
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.hidden = true; }, ms);
}

function isValidLink(s) {
  return /^(https?:\/\/|magnet:|thunder:|ed2k:|ftp:)/i.test(s.trim());
}

function getConfig() {
  return {
    host: $('routerHost').value.trim(),
    stok: $('stok').value.trim(),
    apiPath: $('apiPath').value.trim(),
    pathValue: $('pathValue').value.trim(),
    payloadTemplate: $('payloadTemplate').value,
  };
}

// ---------- 配置持久化（刷新页面不丢 stok 等设置） ----------
const LS_KEY = 'localMiwifi.config.v1';
const PERSIST_FIELDS = ['routerHost', 'stok', 'apiPath', 'pathValue', 'payloadTemplate'];

function saveConfig() {
  try {
    const obj = {};
    for (const id of PERSIST_FIELDS) {
      const el = $(id);
      if (el) obj[id] = el.value;
    }
    localStorage.setItem(LS_KEY, JSON.stringify(obj));
  } catch (_) { /* 隐私模式等场景忽略 */ }
}

function loadConfig() {
  let obj = null;
  try { obj = JSON.parse(localStorage.getItem(LS_KEY) || 'null'); } catch (_) { obj = null; }
  if (!obj) return false;
  let restored = 0;
  for (const id of PERSIST_FIELDS) {
    const el = $(id);
    if (el && typeof obj[id] === 'string' && obj[id] !== '' && !el.value) {
      el.value = obj[id];
      if (id === 'routerHost') el.dataset.auto = 'done';
      restored++;
    }
  }
  return restored > 0;
}

// 任何输入变化都立即保存
for (const id of PERSIST_FIELDS) {
  const el = $(id);
  if (el) el.addEventListener('input', saveConfig);
  if (el && el.tagName === 'SELECT') el.addEventListener('change', saveConfig);
}

async function postJSON(url, data) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  return res.json();
}

// ---------- 路由器发现（探测式，不靠猜末位 .1） ----------
let candidates = [];
let scanResult = { routers: [], candidates: [] };

/**
 * 扫描局域网，找出真正的小米路由器。
 * 换设备后网段/网卡都可能变（虚拟网卡会排在真实网卡前面），
 * 所以必须逐个探测候选地址，不能只看 IP 段。
 */
async function detectNetwork(silent) {
  const hint = $('netHint');
  if (!silent) hint.textContent = '正在扫描局域网中的小米路由器…';
  logUI('INFO', '开始扫描局域网路由器', { 静默: !!silent });
  try {
    const res = await fetch('/api/scan-routers', { cache: 'no-store' });
    const data = await res.json();
    scanResult = data;
    candidates = data.candidates || [];
    if (!candidates.length) {
      hint.textContent = '未识别到私有网段，请确认本机已连上路由器网络，或手动设置地址';
      $('routerHost').placeholder = '192.168.x.1';
      renderCandidates();
      logUI('WARN', '扫描未识别到任何私有网段');
      return;
    }
    const routers = data.routers || [];
    if (routers.length) {
      // 命中真路由器：自动填入第一个
      const best = routers[0];
      if (!$('routerHost').value || $('routerHost').dataset.auto !== 'done') {
        $('routerHost').value = best.gateway;
        $('routerHost').dataset.auto = 'done';
      }
      const more = routers.length > 1 ? `，另发现 ${routers.length - 1} 个` : '';
      hint.innerHTML = `✅ 已找到路由器 <b>${best.gateway}</b>（${best.model || '小米路由器'}${best.routerName ? ' · ' + best.routerName : ''}）${more} · 本机 ${best.ip}`;
      logUI('INFO', '✅ 已找到小米路由器', {
        地址: best.gateway, 机型: best.model, 名称: best.routerName,
        固件: best.romversion, 候选总数: candidates.length, 命中数: routers.length,
      });
    } else {
      // 没探测到：保留推断值，但明确提示
      const best = candidates[0];
      if (!$('routerHost').value || $('routerHost').dataset.auto !== 'done') {
        $('routerHost').value = best.gateway;
        $('routerHost').dataset.auto = 'done';
      }
      hint.innerHTML = `⚠️ 未探测到小米路由器（尝试了 ${candidates.length} 个候选地址）。请确认本机已连上路由器，或手动填写地址。`;
      logUI('WARN', '未探测到小米路由器', {
        候选数: candidates.length,
        候选地址: candidates.map((c) => `${c.gateway}(${c.iface}${c.virtual ? ',虚拟' : ''})`).join(' '),
      });
    }
    $('helpHost').textContent = 'http://' + $('routerHost').value;
    renderCandidates();
  } catch (e) {
    hint.textContent = '路由器扫描失败：' + e.message;
    logUI('ERROR', '路由器扫描失败', { 错误: e.message });
  }
}

function renderCandidates() {
  const box = $('candidateList');
  box.innerHTML = '';
  if (!candidates.length) { box.textContent = '无候选地址'; return; }
  const routerMap = new Map((scanResult.routers || []).map((r) => [r.gateway, r]));
  candidates.forEach((c) => {
    const hit = routerMap.get(c.gateway);
    const chip = document.createElement('div');
    chip.className = 'candidate-chip'
      + (c.gateway === $('routerHost').value ? ' active' : '')
      + (hit ? ' found' : (c.virtual ? ' virtual' : ''));
    const tag = hit ? `<span class="cc-ok">✓ ${hit.model || '小米路由器'}</span>`
      : (c.virtual ? '<span class="cc-virtual">虚拟网卡</span>' : '<span class="cc-no">未响应</span>');
    chip.innerHTML = `<span class="cc-addr">${c.gateway}</span><span class="cc-meta">本机 ${c.ip} · ${c.iface}</span>${tag}`;
    chip.addEventListener('click', () => {
      $('routerHost').value = c.gateway;
      $('routerHost').dataset.auto = 'done';
      $('helpHost').textContent = 'http://' + c.gateway;
      renderCandidates();
      toast('已选择 ' + c.gateway);
    });
    box.appendChild(chip);
  });
}

// ---------- 设置面板 ----------
$('settingsBtn').addEventListener('click', () => {
  const box = $('settingsBox');
  box.hidden = !box.hidden;
  if (!box.hidden) { $('customHost').value = $('routerHost').value; renderCandidates(); }
  logUI('DEBUG', box.hidden ? '收起网段设置面板' : '展开网段设置面板', { 候选数: candidates.length });
});
$('closeSettings').addEventListener('click', () => { $('settingsBox').hidden = true; logUI('DEBUG', '关闭网段设置面板'); });
$('applyHost').addEventListener('click', () => {
  const v = $('customHost').value.trim();
  if (!v) { toast('请输入地址'); logUI('WARN', '应用地址失败：输入为空'); return; }
  $('routerHost').value = v;
  $('routerHost').dataset.auto = 'done';
  $('helpHost').textContent = 'http://' + v;
  $('settingsBox').hidden = true;
  toast('已应用地址：' + v);
  logUI('INFO', '已手动设置路由器地址', { 地址: v });
});
$('rescanBtn').addEventListener('click', () => {
  $('routerHost').dataset.auto = '';
  logUI('INFO', '手动触发重新扫描网段');
  detectNetwork(false);
  toast('已重新扫描');
});
$('openRouterBtn').addEventListener('click', () => {
  const host = $('routerHost').value.trim();
  if (!host) { toast('请先设置路由器地址'); logUI('WARN', '打开后台失败：路由器地址为空'); return; }
  window.open('http://' + host, '_blank', 'noopener');
  $('stokHint').textContent = '已打开路由器后台。用管理密码登录后，把地址栏整条 URL 复制下来粘贴到上面这个输入框即可（stok 和地址会自动填好）。';
  $('stok').focus();
  toast('登录后复制地址栏整条 URL 粘贴回来');
  logUI('INFO', '打开路由器后台页面', { 地址: host });
});

// 粘贴整条后台 URL 时自动解析出 stok（和路由器地址）
$('stok').addEventListener('paste', (e) => {
  const text = (e.clipboardData || window.clipboardData)?.getData('text') || '';
  if (/stok=/i.test(text)) {
    e.preventDefault();
    $('stok').value = '';
    parsePasted(text);
  }
});
// 手动输入时也尝试解析（输入完整 URL 后失焦）
$('stok').addEventListener('blur', () => {
  const v = $('stok').value.trim();
  if (/stok=/i.test(v)) parsePasted(v);
});

// ---------- 链接输入 ----------
function updateLinkCount() {
  const text = $('linkInput').value;
  $('charCount').textContent = `${text.length} / 5000 字`;

  const lines = text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const valid = $('skipInvalid').checked ? lines.filter(isValidLink) : lines;
  const shown = Math.min(valid.length, MAX_LINKS);
  const counter = $('linkCounter');
  counter.textContent = `${shown} / ${MAX_LINKS} 个链接`;
  counter.style.color = valid.length > MAX_LINKS ? 'var(--danger)' : '';
  return { lines, valid, shown };
}

$('linkInput').addEventListener('input', updateLinkCount);
$('skipInvalid').addEventListener('change', updateLinkCount);
$('clearLinks').addEventListener('click', () => {
  $('linkInput').value = '';
  $('resultBox').hidden = true;
  updateLinkCount();
  toast('已清空');
  logUI('INFO', '清空下载链接输入框');
});

// ---------- 帮助 ----------
$('helpToggle').addEventListener('click', () => {
  const box = $('helpBox');
  box.hidden = !box.hidden;
});

// ---------- 后端自检 ----------
async function selfCheck() {
  const bar = $('selfCheck'), dot = $('scDot'), txt = $('scText'), addr = $('scAddr');
  addr.textContent = location.origin;
  try {
    const res = await fetch('/api/detect-network', { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    bar.className = 'selfcheck ok';
    txt.textContent = `✓ 后端服务正常（本机网段 ${data.candidates?.[0]?.gateway || '未识别'}）。下面的「测试连接」是检查路由器是否可达。`;
  } catch (e) {
    bar.className = 'selfcheck err';
    txt.textContent = `✗ 连不到后端服务：${e.message}。你很可能不是通过本工具的服务打开此页——请在浏览器地址栏输入 http://${location.hostname}:7788 重新打开，或双击「启动服务.vbs」。`;
  }
}

// ============================================================
//  获取 stok：按钮 → 弹窗 → 输入管理密码 → 登录 → 自动填入
//  （换到任何设备、任何局域网，都走这一条路）
// ============================================================
const modal = $('stokModal');

/** 打开弹窗并预填目标路由器信息 */
function openStokModal() {
  const host = $('routerHost').value.trim() || '192.168.31.1';
  $('modalHost').textContent = host;
  $('modalHostHint').textContent = scanResult.routers?.length
    ? '（已探测到路由器，可点下方「重新扫描」更新）'
    : '（未探测到路由器，可点下方「重新扫描」）';
  $('pwdLoginHint').textContent = '';
  $('pwdLoginHint').className = 'modal-msg';
  modal.hidden = false;
  setTimeout(() => $('routerPwd').focus(), 50);
  logUI('INFO', '打开「获取 stok」弹窗', { 目标: host });
}

/** 关闭弹窗 */
function closeStokModal() {
  modal.hidden = true;
  $('routerPwd').value = '';     // 立刻清空密码，不留在 DOM 里
  logUI('INFO', '关闭「获取 stok」弹窗');
}

// 弹窗关闭的三种途径：×、取消、点遮罩空白处
$('getStokBtn').addEventListener('click', openStokModal);
$('closeStokModal').addEventListener('click', closeStokModal);
$('cancelStokModal').addEventListener('click', closeStokModal);
modal.addEventListener('click', (e) => {
  if (e.target === modal) closeStokModal();   // 点遮罩关闭
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !modal.hidden) closeStokModal();
});

$('pwdLoginBtn').addEventListener('click', async () => {
  const btn = $('pwdLoginBtn'), hint = $('pwdLoginHint');
  const host = $('routerHost').value.trim();
  const pwd = $('routerPwd').value;
  const t0 = Date.now();

  if (!host) { hint.textContent = '请先填写路由器地址'; hint.className = 'modal-msg err'; return; }
  if (!pwd) { hint.textContent = '请输入路由器管理密码'; hint.className = 'modal-msg err'; $('routerPwd').focus(); return; }

  btn.disabled = true; btn.textContent = '登录中…';
  hint.textContent = '正在登录路由器后台…'; hint.className = 'modal-msg busy';
  logUI('INFO', '开始用管理密码登录路由器', { host });

  try {
    const data = await postJSON('/api/router-login', { host, password: pwd });
    const cost = Date.now() - t0;
    if (data.ok && data.stok) {
      $('stok').value = data.stok;
      $('routerPwd').value = '';           // 立刻清空，不留在表单里
      saveConfig();
      logUI('INFO', '✅ 登录成功，stok 已填入输入框', {
        host,
        stok前段: data.stok.slice(0, 8) + '…',
        耗时ms: cost,
        剩余可试次数: data.remainingAttempts,
      });
      hint.textContent = '✅ ' + (data.message || '登录成功，已获取有效 stok');
      hint.className = 'modal-msg ok';
      toast('登录成功，已获取 stok');
      hideNotice();
      // 成功即关闭弹窗，把焦点交还给 stok 输入框
      setTimeout(() => {
        closeStokModal();
        $('stok').focus();
        testStok();     // 顺手测一次，用户立刻知道拿到的是不是可用的
      }, 700);
    } else {
      const msg = data.error || '登录失败';
      logUI('WARN', '❌ 登录失败', { host, 错误: msg, code: data.code, 剩余可试次数: data.remainingAttempts, 耗时ms: cost });
      hint.textContent = `❌ ${msg}　（小米路由器连续 4 次密码错误会禁止登录，请确认填的是「管理密码」；也可改用「🔗 打开后台取 stok」）`;
      hint.className = 'modal-msg err';
    }
  } catch (e) {
    logUI('ERROR', '登录请求异常', { host, 错误: e.message });
    hint.textContent = '❌ 登录异常：' + e.message;
    hint.className = 'modal-msg err';
  } finally {
    btn.disabled = false; btn.textContent = '登录并获取 stok';
  }
});

// 回车即提交（弹窗内）
$('routerPwd').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $('pwdLoginBtn').click();
});

// ============================================================
//  测试当前 stok 是否可用
// ============================================================
async function testStok() {
  const box = $('stokTestResult');
  const btn = $('testStokBtn');
  const host = $('routerHost').value.trim();
  const stok = $('stok').value.trim();
  const t0 = Date.now();

  if (!stok) {
    box.hidden = false;
    box.className = 'stok-test err';
    box.textContent = '✗ stok 为空，请先点「🔑 获取 stok」';
    logUI('WARN', '测试 stok 失败：输入框为空');
    return false;
  }

  btn.disabled = true; btn.textContent = '测试中…';
  box.hidden = false;
  box.className = 'stok-test busy';
  box.textContent = '正在验证 stok…';
  logUI('INFO', '开始测试 stok', { host, stok前段: stok.slice(0, 8) + '…' });

  try {
    const data = await postJSON('/api/verify-stok', { host, stok });
    const cost = Date.now() - t0;
    if (data.ok === false) {
      box.className = 'stok-test err';
      box.textContent = '✗ ' + (data.error || '校验请求失败');
      logUI('ERROR', '测试 stok 失败', { host, 错误: data.error });
      return false;
    }
    if (data.valid) {
      box.className = 'stok-test ok';
      const detail = [];
      if (data.model) detail.push(`机型 ${data.model}`);
      if (data.routerName) detail.push(`名称 ${data.routerName}`);
      detail.push(`耗时 ${data.elapsedMs ?? cost}ms`);
      box.innerHTML = `✓ stok 有效，可以直接添加下载任务。` +
        `<div class="st-detail">${detail.join(' · ')}</div>`;
      logUI('INFO', '✅ 测试结果：stok 有效', { host, 机型: data.model, 耗时ms: data.elapsedMs ?? cost });
      toast('stok 有效');
      return true;
    }
    box.className = 'stok-test err';
    box.innerHTML = `✗ ${data.message || 'stok 已失效，需要重新获取'}` +
      `<div class="st-detail">点「🔑 获取 stok」重新用管理密码获取一个。</div>`;
    logUI('WARN', '❌ 测试结果：stok 已失效', { host, 耗时ms: cost });
    showNotice('访问令牌 stok 已失效', '点「🔑 获取 stok」重新用管理密码获取，或点「🧲 从历史提取」自动找一条有效的。');
    return false;
  } catch (e) {
    box.className = 'stok-test err';
    box.textContent = '✗ 请求异常：' + e.message;
    logUI('ERROR', '测试 stok 异常', { host, 错误: e.message });
    return false;
  } finally {
    btn.disabled = false; btn.textContent = '🩺 测试该 stok';
  }
}

$('testStokBtn').addEventListener('click', testStok);

// ---------- 从浏览器历史自动获取 stok ----------
async function autoFetchStok(silent) {
  const hint = $('stokHint');
  if (!silent) hint.textContent = '正在从浏览器历史提取…';
  logUI('INFO', '开始从浏览器历史提取 stok', { 静默: !!silent });
  try {
    const res = await fetch('/api/find-stok', { cache: 'no-store' });
    const data = await res.json();
    if (!data.ok || !data.stoks?.length) {
      const browsers = data.scannedBrowsers?.length ? data.scannedBrowsers.join('/') : '未找到任何浏览器历史';
      logUI('WARN', '未找到有效 stok', { 已扫描: browsers });
      if (!silent) hint.textContent = `未找到有效 stok（已扫描：${browsers}）。请点「🔑 获取 stok」用管理密码一键获取。`;
      else hint.textContent = `未找到有效 stok（已扫描：${browsers}）。请点「🔑 获取 stok」用管理密码一键获取。`;
      return false;
    }
    $('stok').value = data.stoks[0];
    saveConfig();
    const src = data.sources?.[0] || '';
    hint.textContent = `已自动填入 stok${src ? `（来源：${src}）` : ''}，共找到 ${data.stoks.length} 个有效值。如失效请点「🔑 获取 stok」重新获取`;
    logUI('INFO', '✅ 已自动填入 stok', { 来源: src, 有效数量: data.stoks.length });
    if (!silent) toast('已自动填入 stok');
    return true;
  } catch (e) {
    logUI('ERROR', '自动提取 stok 失败', { 错误: e.message });
    if (!silent) hint.textContent = '自动获取失败：' + e.message;
    return false;
  }
}

/**
 * 解析用户粘贴的内容：支持整条后台 URL 或 32 位 stok 本身。
 * 粘贴整条 URL 时还能顺带取出路由器地址，一次填好两项。
 */
async function parsePasted(text) {
  const hint = $('stokHint');
  const t = String(text || '').trim();
  if (!t) return;
  // 本地先粗判：含 'stok=' 或正好 32 位十六进制才处理，避免误触发
  if (!/stok=/i.test(t) && !/^[0-9a-fA-F]{32}$/.test(t)) return;
  hint.textContent = '正在解析…';
  logUI('INFO', '解析粘贴的内容', { 长度: t.length, 含stok标记: /stok=/i.test(t) });
  try {
    const data = await postJSON('/api/parse-url', { text: t });
    if (!data.ok) { hint.textContent = '没识别出 stok，请检查是否复制完整'; logUI('WARN', '解析失败：未识别出 stok'); return; }
    $('stok').value = data.stok;
    if (data.host) {
      $('routerHost').value = data.host;
      $('routerHost').dataset.auto = 'done';
      $('helpHost').textContent = 'http://' + data.host;
    }
    saveConfig();
    renderCandidates();
    if (data.verified) {
      hint.textContent = `✅ 已解析：路由器 ${data.host}（${data.model || '小米路由器'}），stok 有效`;
      toast('解析成功，已自动填写');
      logUI('INFO', '✅ 粘贴解析成功', { 路由器: data.host, 机型: data.model, 验证通过: true });
    } else {
      hint.textContent = `已解析 stok${data.host ? ` 与地址 ${data.host}` : ''}，但暂未验证通过（可点「🩺 测试该 stok」复查）`;
      toast('已解析 stok');
      logUI('WARN', '粘贴解析成功但未通过验证', { 路由器: data.host });
    }
  } catch (e) {
    hint.textContent = '解析失败：' + e.message;
    logUI('ERROR', '解析粘贴内容异常', { 错误: e.message });
  }
}

/**
 * 校验当前 stok 是否仍有效。
 *
 * 重要：这里**不阻断**用户的操作。校验只是"尽量提前发现过期"，
 * 真正的兜底在服务端 —— add-tasks 收到整批 401 会自动换新 stok 重跑。
 * 因为手工填入的 stok 可能其实可用（校验与服务端请求之间会话可能刚好变化），
 * 一味拦截只会让用户以为"工具坏了"。
 *
 * @returns {Promise<boolean>} 是否拿到了一个"自认为可用"的 stok
 */
async function ensureStokValid(silent) {
  const stok = $('stok').value.trim();
  if (!stok) return false;
  try {
    const data = await postJSON('/api/verify-stok', { host: $('routerHost').value.trim(), stok });
    if (!data || data.ok === false) {
      logUI('WARN', 'stok 校验返回异常', { 错误: data?.error || '未知' });
      return true;
    }
    if (data.valid) return true;
    // 失效：自动从浏览器历史重取
    logUI('WARN', 'stok 已失效，尝试自动刷新');
    const ok = await autoFetchStok(true);
    if (ok) {
      if (!silent) toast('stok 已过期，已自动刷新');
      return true;
    }
    // 刷新不到也放行：让服务端用当前 stok 试一次，它有 401 自动重试的兜底
    logUI('WARN', '未能自动刷新 stok，改为直接尝试提交（服务端会兜底重试）');
    if (!silent) toast('stok 可能已过期，正在尝试提交（服务端会自动重试）');
    return true;
  } catch (e) {
    // 校验接口本身出错时不拦截主流程，交给后端处理
    logUI('WARN', 'stok 校验请求异常', { 错误: e.message });
    return true;
  }
}

$('findStokBtn').addEventListener('click', () => autoFetchStok(false));

// ---------- 下载引擎状态检查 ----------
$('engineStatusBtn').addEventListener('click', async () => {
  const btn = $('engineStatusBtn'), out = $('probeOut');
  const host = $('routerHost').value.trim();
  const stok = $('stok').value.trim();
  if (!stok) { showNotice('请先填写 stok', '点「🔑 获取 stok」用管理密码一键获取。'); return; }
  btn.disabled = true; btn.textContent = '检查中…';
  out.hidden = false; out.textContent = '正在检查迅雷下载引擎状态…';
  try {
    const data = await postJSON('/api/engine-status', { host, stok });
    if (!data.ok) { out.textContent = '检查失败：' + data.error; }
    else {
      // 后端在 stok 失效时会自动刷新，这里同步回前端
      if (data.stokRefreshed && data.stok) {
        $('stok').value = data.stok;
        saveConfig();
        toast('stok 已过期，已自动刷新');
      }
      out.textContent = [
        `引擎状态：${data.tokenInvalid ? '⚠️ stok 已失效' : (data.running ? '✅ 运行中' : '⚠️ 未运行')}`,
        `迅雷账号：${data.bound ? '已绑定 ' + (data.username || '') : '未绑定'}${data.viplevel ? '（VIP ' + data.viplevel + '）' : ''}`,
        `进行中的下载：${data.hasDownloading ? '有' : '无'}`,
        '',
        data.message,
        '',
        '原始返回：' + JSON.stringify(data.raw),
      ].join('\n');
      if (data.tokenInvalid) showNotice('访问令牌 stok 已失效', data.message);
      else if (!data.running) showNotice('下载引擎未运行', data.message);
      else hideNotice();
      logUI(data.tokenInvalid ? 'WARN' : 'INFO', '下载引擎状态检查完成', {
        引擎运行中: data.running, 迅雷已绑定: data.bound, 有下载进行中: data.hasDownloading, stok失效: data.tokenInvalid,
      });
    }
  } catch (e) {
    out.textContent = '检查失败：' + e.message;
    logUI('ERROR', '检查引擎状态异常', { 错误: e.message });
  } finally {
    btn.disabled = false; btn.textContent = '⚙ 检查下载引擎状态';
  }
});

// ---------- API 操作码探测（只读） ----------
$('probeApiBtn').addEventListener('click', async () => {
  const btn = $('probeApiBtn'), out = $('probeOut');
  btn.disabled = true; btn.textContent = '探测中（约 20 秒）…';
  out.hidden = false; out.textContent = '正在扫描 1-700，只发空参数探测，不修改路由器状态…\n';
  try {
    const host = $('routerHost').value.trim();
    const stok = $('stok').value.trim();
    if (!stok) { out.textContent = '请先填写 stok 再探测。'; btn.disabled = false; btn.textContent = '🔍 探测本机可用的 API 操作码'; return; }
    const data = await postJSON('/api/probe-api', { host, stok, from: 1, to: 700 });
    if (!data.ok) { out.textContent = '探测失败：' + data.error; }
    else {
      out.textContent = `扫描完成，发现 ${data.found.length} 个有效操作码：\n\n` +
        data.found.map((f) => `api=${f.api} → ${f.response}`).join('\n') +
        '\n\n说明：返回 "parameter missing" 的码需要参数；返回数据快照的码是查询类。\n' +
        '添加下载任务的码需结合抓包确认（APP 添加一次任务，看 payload 里的 api 数字）。';
    }
  } catch (e) { out.textContent = '探测异常：' + e.message; }
  finally { btn.disabled = false; btn.textContent = '🔍 探测本机可用的 API 操作码'; }
});

// ---------- 测试连接 ----------
$('pingBtn').addEventListener('click', async () => {
  const box = $('pingResult');
  const btn = $('pingBtn');
  btn.disabled = true;
  btn.textContent = '测试中…';
  box.hidden = false;
  box.className = 'ping-result';
  box.textContent = '正在连接路由器…';
  try {
    const host = $('routerHost').value.trim();
    const r = await postJSON('/api/ping', { host });
    if (r.ok) {
      box.className = 'ping-result ok';
      const parts = [`✓ 连接成功`, r.routerName ? `名称：${r.routerName}` : '', r.model ? `机型：${r.model}` : '', r.romversion ? `固件：${r.romversion}` : ''].filter(Boolean);
      box.textContent = parts.join(' · ') + '。现在填入 stok 即可添加任务。';
      logUI('INFO', '✅ 路由器连接正常', { host, 机型: r.model, 名称: r.routerName, 固件: r.romversion });
    } else {
      box.className = 'ping-result err';
      box.textContent = `✗ 连接失败（目标 ${host || '空'}）：${r.error || ('HTTP ' + r.status + (r.raw ? ' · ' + r.raw.slice(0, 120) : ''))}。请点「设置」检查路由器地址。`;
      logUI('WARN', '❌ 路由器连接失败', { host, 错误: r.error, HTTP状态: r.status });
    }
  } catch (e) {
    box.className = 'ping-result err';
    const msg = /Failed to fetch|NetworkError|Load failed/i.test(e.message)
      ? '连不到本工具后端服务（不是路由器问题）。请在浏览器地址栏输入 http://' + location.hostname + ':7788 重新打开，或双击「启动服务.vbs」。'
      : e.message;
    box.textContent = '✗ 请求异常：' + msg;
    logUI('ERROR', '测试连接请求异常', { 错误: e.message });
  } finally {
    btn.disabled = false;
    btn.textContent = '测试连接';
  }
});

// ---------- 批量添加 ----------
// 缺少必要配置时，除了 toast 还要显示持久的提示条并高亮输入框，
// 否则提示一闪而过，用户只看到"点了没反应"，服务端也不会有任何日志。
function showNotice(title, hint) {
  const bar = $('noticeBar');
  if (!bar) return;
  $('noticeTitle').textContent = title;
  $('noticeHint').textContent = hint || '';
  bar.hidden = false;
}
function hideNotice() {
  const bar = $('noticeBar');
  if (bar) bar.hidden = true;
}
$('noticeClose')?.addEventListener('click', hideNotice);

function blockWith(msg, focusId) {
  toast(msg, 4000);
  showNotice(msg, '请求没有发到路由器，所以服务器日志里查不到记录。请补齐标红的输入后重试。');
  if (focusId) {
    const el = $(focusId);
    if (el) {
      el.classList.add('input-error');
      el.focus();
      el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }
}

$('addBtn').addEventListener('click', async () => {
  const cfg = getConfig();
  if (!cfg.host) { blockWith('请先填写路由器地址', 'routerHost'); return; }
  if (!cfg.stok) { blockWith('请先填写 stok（点「🔑 获取 stok」用管理密码一键获取）', 'stok'); return; }
  document.querySelectorAll('.input-error').forEach((el) => el.classList.remove('input-error'));
  hideNotice();

  const { valid, shown } = updateLinkCount();
  if (!shown) { blockWith('请先输入至少一个下载链接', 'linkInput'); return; }
  const links = valid.slice(0, MAX_LINKS);
  if (valid.length > MAX_LINKS) toast(`链接超过 ${MAX_LINKS} 个，仅处理前 ${MAX_LINKS} 个`);

  const btn = $('addBtn');
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span> 正在添加…';
  logUI('INFO', '开始批量添加下载任务', {
    路由器: cfg.host, 链接数: links.length, 保存目录: cfg.pathValue || '(默认)',
  });

  try {
    // 提交前先校验 stok：过期就自动换新的。
    // 注意：校验失败也不会阻断提交——服务端还有一层 401 自动重试兜底。
    const stokOk = await ensureStokValid(true);
    if (!stokOk) {
      // 只有"压根没有 stok"才需要用户介入
      showNotice('缺少访问令牌 stok', '点「🔑 获取 stok」用管理密码一键获取；或点「🧲 从历史提取」自动提取。');
      blockWith('请先填写 stok', 'stok');
      logUI('WARN', '添加中止：缺少 stok');
      return;
    }
    const cfg = getConfig();
    const data = await postJSON('/api/add-tasks', {
      host: cfg.host,
      stok: cfg.stok,
      links,
      payloadTemplate: cfg.payloadTemplate,
      apiPath: cfg.apiPath,
      pathValue: cfg.pathValue,
      delayMs: 120,
    });
    if (data.error) { toast('请求失败：' + data.error); logUI('ERROR', '添加请求失败', { 错误: data.error }); return; }
    // 后端在检测到 401 时会自动换新 stok 重跑，这里同步到前端
    if (data.stokRefreshed && data.stok) {
      $('stok').value = data.stok;
      saveConfig();
      toast('stok 已过期，已自动刷新并重试');
      logUI('WARN', 'stok 已过期，服务端已自动刷新并重跑整批', { 新stok前段: data.stok.slice(0, 8) + '…' });
    }
    logUI('INFO', '批量添加完成', {
      总数: data.total, 成功: data.successCount, 失败: data.failCount,
    });
    showResults(data);
  } catch (e) {
    toast('请求异常：' + e.message);
    logUI('ERROR', '批量添加请求异常', { 错误: e.message });
  } finally {
    btn.disabled = false;
    btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12h14"/></svg> 添加到路由器';
  }
});

function showResults(data) {
  $('resultBox').hidden = false;
  $('statParsed').textContent = data.total;
  $('statSuccess').textContent = data.successCount;
  $('statFail').textContent = data.failCount;

  const list = $('resultList');
  list.innerHTML = '';
  data.results.forEach((r) => {
    const item = document.createElement('div');
    item.className = 'result-item ' + (r.success ? 'ok' : 'fail');
    const icon = document.createElement('span');
    icon.className = 'ri-icon';
    icon.textContent = r.success ? '✓' : '✗';
    const url = document.createElement('span');
    url.className = 'ri-url';
    url.textContent = r.url;
    const msg = document.createElement('span');
    msg.className = 'ri-msg';
    if (r.success) {
      msg.textContent = '已添加' + (r.taskId ? `（任务 id ${r.taskId}）` : '');
    } else {
      // 优先显示服务端翻译好的中文原因，其次原始响应
      msg.textContent = r.error || r.hint || r.response || '失败';
      if (r.hint && r.response) {
        const raw = document.createElement('span');
        raw.className = 'ri-raw';
        raw.textContent = '  ' + String(r.response).replace(/\s+/g, ' ').slice(0, 120);
        msg.appendChild(raw);
      }
    }
    item.append(icon, url, msg);
    list.appendChild(item);
  });

  if (data.successCount === data.total && data.total > 0) {
    toast(`完成：成功添加 ${data.successCount} 个任务`);
  }
  // 全部失败时，用持久提示条说明原因（避免一闪而过）
  if (data.total > 0 && data.successCount === 0) {
    const first = data.results[0];
    showNotice(
      '全部添加失败',
      (first?.hint || first?.error || '未知原因') + '（请看下方结果列表里的原始返回）'
    );
  } else {
    hideNotice();
  }
}

// ---------- 路由器任务管理 ----------
function fmtSize(n) {
  n = Number(n) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
  return (n / 1073741824).toFixed(2) + ' GB';
}

async function refreshTasks() {
  const btn = $('refreshTasksBtn'), list = $('taskList');
  const host = $('routerHost').value.trim();
  const stok = $('stok').value.trim();
  if (!stok) { list.innerHTML = '<p class="task-empty">请先获取 stok</p>'; return; }
  btn.disabled = true; btn.textContent = '加载中…';
  list.innerHTML = '<p class="task-empty">正在读取路由器任务…</p>';
  try {
    const data = await postJSON('/api/task-list', { host, stok });
    if (data.tokenInvalid) {
      list.innerHTML = '<p class="task-empty">stok 已失效，请点「🔑 获取 stok」重新获取</p>';
      showNotice('访问令牌 stok 已失效', '点「🔑 获取 stok」重新用管理密码获取后再刷新任务列表。');
      logUI('WARN', '读取任务列表失败：stok 已失效', { host });
      return;
    }
    if (!data.ok) { list.innerHTML = '<p class="task-empty">读取失败：' + (data.error || '未知错误') + '</p>'; logUI('ERROR', '读取任务列表失败', { host, 错误: data.error }); return; }
    if (!data.tasks.length) {
      list.innerHTML = '<p class="task-empty">路由器上暂无下载任务</p>';
      logUI('INFO', '路由器上暂无下载任务', { host });
      return;
    }
    logUI('INFO', '✅ 已读取任务列表', { host, 任务数: data.tasks.length });
    list.innerHTML = '';
    data.tasks.forEach((t) => {
      const row = document.createElement('div');
      row.className = 'task-row';
      const name = document.createElement('span');
      name.className = 'task-name';
      name.textContent = t.name || t.address || t.id;
      name.title = t.address || '';
      const meta = document.createElement('span');
      meta.className = 'task-meta';
      const parts = [];
      if (t.size) parts.push(fmtSize(t.size));
      if (t.downloaded && t.size) parts.push(`已下 ${fmtSize(t.downloaded)}`);
      if (t.speed) parts.push(fmtSize(t.speed) + '/s');
      if (t.errorCode && t.errorCode !== 0) parts.push('错误码 ' + t.errorCode);
      parts.push('id ' + t.id);
      meta.textContent = parts.join(' · ');
      const del = document.createElement('button');
      del.className = 'mini-btn danger';
      del.type = 'button';
      del.textContent = '删除';
      del.title = '小米路由器的删除任务接口未公开，请在「小米 WiFi」APP 中删除';
      del.addEventListener('click', () => {
        showNotice(
          '请在手机 APP 中删除该任务',
          '路由器的 datacenter HTTP 接口未提供删除任务的方法（已实测 api=504~507 均无效）。请打开「小米 WiFi」APP → 下载 → 找到该任务 → 删除。'
        );
      });
      row.append(name, meta, del);
      list.appendChild(row);
    });
  } catch (e) {
    list.innerHTML = '<p class="task-empty">读取异常：' + e.message + '</p>';
  } finally {
    btn.disabled = false; btn.textContent = '↻ 刷新任务';
  }
}

$('refreshTasksBtn').addEventListener('click', refreshTasks);

// ---------- 种子上传 ----------
const uploadArea = $('uploadArea');
const fileInput = $('torrentFile');

uploadArea.addEventListener('click', (e) => {
  if (e.target.id === 'removeFile') return;
  fileInput.click();
});
uploadArea.addEventListener('dragover', (e) => { e.preventDefault(); uploadArea.classList.add('dragover'); });
uploadArea.addEventListener('dragleave', () => uploadArea.classList.remove('dragover'));
uploadArea.addEventListener('drop', (e) => {
  e.preventDefault();
  uploadArea.classList.remove('dragover');
  if (e.dataTransfer.files.length) pickFile(e.dataTransfer.files[0]);
});
fileInput.addEventListener('change', () => { if (fileInput.files.length) pickFile(fileInput.files[0]); });

function pickFile(file) {
  if (!/\.torrent$/i.test(file.name)) {
    toast('请选择 .torrent 种子文件');
    logUI('WARN', '拒绝非种子文件', { 文件名: file.name });
    return;
  }
  if (file.size > 50 * 1024 * 1024) {
    toast('种子文件不能超过 50MB');
    logUI('WARN', '种子文件超过 50MB 上限', { 文件名: file.name, 大小MB: Math.round(file.size / 1048576) });
    return;
  }
  selectedTorrent = file;
  $('uploadPlaceholder').hidden = true;
  $('filePicked').hidden = false;
  $('pickedName').textContent = file.name;
  $('pickedSize').textContent = (file.size / 1024).toFixed(1) + ' KB';
  $('uploadBtn').disabled = false;
  $('uploadResult').hidden = true;
  logUI('INFO', '已选择种子文件', { 文件名: file.name, 大小KB: Math.round(file.size / 1024) });
}

$('removeFile').addEventListener('click', (e) => {
  e.stopPropagation();
  selectedTorrent = null;
  fileInput.value = '';
  $('uploadPlaceholder').hidden = false;
  $('filePicked').hidden = true;
  $('uploadBtn').disabled = true;
});

$('uploadBtn').addEventListener('click', async () => {
  if (!selectedTorrent) { toast('请先选择种子文件'); return; }
  const cfg = getConfig();
  if (!cfg.host || !cfg.stok) { toast('请先填写路由器地址和 stok'); return; }

  const btn = $('uploadBtn');
  btn.disabled = true;
  btn.textContent = '上传中…';
  const box = $('uploadResult');
  box.hidden = false;
  box.className = 'upload-result';
  box.textContent = '正在上传种子…';

  try {
    const base64 = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.split(',')[1]);
      reader.onerror = reject;
      reader.readAsDataURL(selectedTorrent);
    });
    const data = await postJSON('/api/upload-torrent', {
      host: cfg.host,
      stok: cfg.stok,
      fileName: selectedTorrent.name.replace(/[^a-zA-Z0-9._-]/g, '_'),
      fileBase64: base64,
      target: cfg.pathValue,
      apiPath: 'xqdatacenter/upload',
    });
    if (data.error) {
      box.className = 'upload-result err';
      box.textContent = '✗ 上传失败：' + data.error;
      logUI('ERROR', '种子上传失败', { 文件: selectedTorrent.name, 错误: data.error });
    } else if (data.success) {
      box.className = 'upload-result ok';
      box.textContent = `✓ 种子已上传：${selectedTorrent.name}（${(data.size / 1024).toFixed(1)} KB）`;
      toast('种子上传成功');
      logUI('INFO', '✅ 种子上传成功', { 文件: selectedTorrent.name, 大小KB: Math.round(data.size / 1024) });
    } else {
      box.className = 'upload-result err';
      box.textContent = '✗ 路由器返回失败：' + (data.response || '未知错误') + '（若持续失败请抓包校准接口）';
      logUI('WARN', '路由器拒绝种子上传', { 文件: selectedTorrent.name, 返回: data.response });
    }
  } catch (e) {
    box.className = 'upload-result err';
    box.textContent = '✗ 请求异常：' + e.message;
    logUI('ERROR', '种子上传异常', { 文件: selectedTorrent.name, 错误: e.message });
  } finally {
    btn.disabled = false;
    btn.textContent = '上传种子';
  }
});

// ---------- 运行日志面板工具栏 ----------
$('logToggleBtn').addEventListener('click', () => {
  const panel = $('logPanel');
  const btn = $('logToggleBtn');
  const collapsed = panel.scrollHeight === 0 || panel.getBoundingClientRect().height < 40;
  if (collapsed) {
    panel.style.display = '';
    btn.textContent = '▼ 收起';
    logUI('DEBUG', '展开运行日志面板');
  } else {
    panel.style.display = 'none';
    btn.textContent = '▼ 展开';
    logUI('DEBUG', '收起运行日志面板');
  }
});

$('logCopyBtn').addEventListener('click', async () => {
  const text = logText();
  try {
    await navigator.clipboard.writeText(text);
    toast('日志已复制到剪贴板');
    logUI('INFO', '日志已复制到剪贴板', { 行数: logBuffer.length });
  } catch (e) {
    // 剪贴板不可用时退回选中方式
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); toast('日志已复制'); } catch (_) { toast('复制失败，请手动选择'); }
    document.body.removeChild(ta);
    logUI('WARN', '剪贴板 API 不可用，已改用兼容方式复制', { 错误: e.message });
  }
});

$('logSaveBtn').addEventListener('click', () => {
  const text = logText();
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  a.href = url;
  a.download = `localMiwifi-日志-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.txt`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast('日志已导出');
  logUI('INFO', '日志已导出为文本文件', { 行数: logBuffer.length });
});

$('logRefreshBtn').addEventListener('click', async () => {
  const btn = $('logRefreshBtn');
  btn.disabled = true; btn.textContent = '拉取中…';
  logUI('INFO', '正在拉取服务端日志…');
  try {
    const data = await postJSON('/api/server-log', {});
    if (data.ok && Array.isArray(data.lines)) {
      data.lines.forEach((line) => {
        const m = line.match(/^\[([^\]]+)\] \[([^\]]+)\] (.*)$/);
        if (m) {
          logBuffer.push({
            time: m[1].slice(-8), level: m[2], message: m[3],
            extra: m[2] === 'INFO' && m[3].startsWith('[page') ? '' : '(服务端)',
          });
        } else {
          logBuffer.push({ time: '', level: 'INFO', message: line, extra: '(服务端)' });
        }
      });
      while (logBuffer.length > LOG_MAX_LINES) logBuffer.shift();
      renderLogPanel();
      logUI('INFO', `✅ 已拉取服务端日志 ${data.count} 行`, { 文件: data.file });
      toast('已拉取服务端日志');
    } else {
      logUI('ERROR', '拉取服务端日志失败', { 错误: data.error });
      toast('拉取失败：' + (data.error || '未知错误'));
    }
  } catch (e) {
    logUI('ERROR', '拉取服务端日志异常', { 错误: e.message });
    toast('拉取异常：' + e.message);
  } finally {
    btn.disabled = false; btn.textContent = '↻ 拉取服务端日志';
  }
});

// ---------- 初始化 ----------
updateLinkCount();
const restored = loadConfig();          // 先恢复上次的配置（stok 等）
updateLinkCount();
logUI('INFO', '页面加载完成', {
  服务地址: location.host,
  恢复配置: restored ? '是' : '否',
  浏览器: navigator.userAgent.slice(0, 60),
});
selfCheck();
$('serverAddr').textContent = '服务地址：' + location.host;

// 1) 先扫描局域网找到小米路由器（换设备后网段可能不同）
detectNetwork(false).then(() => {
  // 2) 再处理 stok：本地没有就自动提取；本地有但已失效也要自动换成新的
  //    （stok 随路由器会话过期，localStorage 里存的常常是旧值）
  return (async () => {
    const current = $('stok').value.trim();
    if (!current) {
      const ok = await autoFetchStok(true);
      if (ok) {
        showNotice('已自动填入 stok', '来自浏览器历史记录。若添加任务报 401/403，点「🔑 获取 stok」用管理密码重新获取。');
      } else {
        showNotice(
          '需要获取访问令牌 stok',
          '点「🔑 获取 stok」按钮，在弹窗里输入路由器管理密码，工具会自动登录并填好 stok —— 这是换任何设备都通用、最快的方式。'
        );
      }
      return;
    }
    // 已填了但可能过期：静默校验，失效则自动换新
    const valid = await ensureStokValid(true);
    if (!valid) {
      showNotice(
        '需要访问令牌 stok',
        '点「🔑 获取 stok」用管理密码重新获取；若浏览器历史里没有有效值，也可点「🔗 打开后台取 stok」手动登录后复制地址栏整条 URL 粘贴回来。'
      );
    }
  })();
});
