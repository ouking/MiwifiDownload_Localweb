'use strict';
/**
 * killproc.js - terminate a process by PID
 *
 * Why not just call taskkill.exe from the batch file:
 *
 *   taskkill.exe lives in %SystemRoot%\System32. When the PATH of the
 *   launching shell does not include that folder, cmd cannot find it and
 *   the call fails with exit code 9009 ("command not found"). The batch
 *   script then reported "Administrator rights may be required", which
 *   pointed the user in exactly the wrong direction.
 *
 *   Node.js is already a hard dependency of this tool, so it is the one
 *   executable that is always reachable. On Windows, process.kill() ends
 *   up in TerminateProcess through libuv, with the same effect as
 *   "taskkill /F" and without spawning anything.
 *
 * Usage:
 *   node killproc.js <pid>
 *
 * Exit code: 0 = the process was terminated
 *             1 = it could not be terminated
 *             2 = the arguments were wrong
 */

const pid = Number(process.argv[2]);

if (!Number.isInteger(pid) || pid <= 0) {
  console.log('ERROR: invalid pid');
  process.exit(2);
}

try {
  process.kill(pid, 'SIGKILL');
  console.log('OK');
  process.exit(0);
} catch (e) {
  // ESRCH means the process is already gone, which is the desired state.
  if (e && e.code === 'ESRCH') {
    console.log('OK: already gone');
    process.exit(0);
  }
  // EPERM means the process belongs to another user or is protected.
  console.log('FAIL: ' + (e && e.code ? e.code : 'unknown'));
  process.exit(1);
}
