'use strict';
/**
 * 打印本机的局域网 IPv4 地址（供 start.bat 调用）。
 * 用法: node lanip.js
 * 输出: 一行 IPv4 地址；没有则输出空行。
 */
const os = require('os');

const nets = os.networkInterfaces();
const found = [];
for (const name of Object.keys(nets)) {
  for (const ni of nets[name] || []) {
    if (ni.family !== 'IPv4' || ni.internal) continue;
    if (/^127\./.test(ni.address)) continue;        // 回环
    if (/^169\.254\./.test(ni.address)) continue;  // 链路本地
    found.push(ni.address);
  }
}
console.log(found[0] || '');
