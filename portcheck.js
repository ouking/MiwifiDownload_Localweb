'use strict';
/**
 * portcheck.js - 端口探测辅助脚本
 *
 * 为什么不用批处理里的 netstat / ping：
 *
 *   netstat.exe 与 ping.exe 都放在 %SystemRoot%\system32 下。如果这台机器的
 *   PATH 被精简过、被安全软件改写过，或者系统目录没有加入 PATH，这两个命令
 *   就找不到。此时批处理里的 "for /f" 捕捉不到任何输出：
 *     - 启动前的端口占用检测会失效（永远认为端口空闲）；
 *     - 启动后的等待检测也会失效，于是脚本会打印
 *       "Service did not start in time"，而服务其实已经正常启动并在监听。
 *   这是最糟糕的一种失败模式：报错与事实相反。
 *
 *   Node.js 本身就是本工具的硬依赖，用它做探测既不依赖 system32，
 *   也不会因为 PATH 缺损而产生误判。
 *
 * 用法：
 *   node portcheck.js <port>            检测一次，输出 OPEN 或 CLOSED
 *   node portcheck.js <port> --wait N   最多等待 N 秒，端口打开即返回
 *   node portcheck.js --sleep N         单纯等待 N 秒（替代 ping 做延时）
 *
 * 退出码：端口打开 / 等待成功 / 延时完成 -> 0
 *         端口关闭 / 等待超时             -> 1
 *
 * 输出刻意只用 ASCII，避免批处理捕获时的编码问题。
 */

const net = require('net');

function probe(port) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (open) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(open);
    };
    sock.setTimeout(1000);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
    try {
      sock.connect(port, '127.0.0.1');
    } catch (_) {
      finish(false);
    }
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  const args = process.argv.slice(2);

  // --sleep N : just wait
  if (args[0] === '--sleep') {
    const sec = Number(args[1] || 0);
    await sleep(Number.isFinite(sec) && sec > 0 ? sec * 1000 : 0);
    process.exit(0);
  }

  const port = Number(args[0]);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    console.log('ERROR');
    process.exit(1);
  }

  // --wait N : poll until the port opens or the deadline passes
  if (args[1] === '--wait') {
    const sec = Number(args[2] || 0);
    const deadline = Date.now() + (Number.isFinite(sec) && sec > 0 ? sec : 0) * 1000;
    for (;;) {
      if (await probe(port)) {
        console.log('OPEN');
        process.exit(0);
      }
      if (Date.now() >= deadline) {
        console.log('CLOSED');
        process.exit(1);
      }
      await sleep(500);
    }
  }

  // single check
  const open = await probe(port);
  console.log(open ? 'OPEN' : 'CLOSED');
  process.exit(open ? 0 : 1);
}

main().catch((e) => {
  console.log('ERROR');
  process.exit(1);
});
