/**
 * node-probe.js - 供 start.bat 调用的运行时探测脚本。
 *
 * 为什么不直接把 -p "process.arch" 写进批处理：
 *   cmd 的 for /f 在执行带引号的表达式时会把引号吞掉，
 *   导致输出为空（实测 -p "process.arch" / -e "console.log(...)" 全部失效）。
 *   改用脚本文件 + 相对路径调用才稳定。
 *
 * 输出两行，便于批处理逐行读取：
 *   ARCH=<架构>      例如 x64 / arm64
 *   MAJOR=<主版本>   例如 22
 */
'use strict';

const arch = process.arch;
const major = String(process.versions.node).split('.')[0];

process.stdout.write('ARCH=' + arch + '\n');
process.stdout.write('MAJOR=' + major + '\n');
