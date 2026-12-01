import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * 独立脱离主服务的会话子进程托管器（detached runner）：
 * - 以 detached: true 运行在自己的会话与进程组中，与 TrioFlex 主服务完全无管道连接
 * - 将目标 CLI（或远端 ssh）的 stdout/stderr 直接重定向到 runDir 下的日志文件，避免主服务重启导致 SIGPIPE
 * - 持续监听 runDir/commands.jsonl，将 stdin 写入、stdin_end 与信号转发给子进程
 * - 子进程退出后原子写入 runDir/exit.json，保证主服务重启期间结束的任务也能被新服务完整接管
 */

const runDir = process.argv[2];
if (!runDir) {
  process.exit(2);
}

// 脱离控制终端，忽略 SIGHUP，防止父进程/服务退出波及
process.on('SIGHUP', () => {});

const specPath = path.join(runDir, 'spec.json');
const pidPath = path.join(runDir, 'pid.json');
const stdoutPath = path.join(runDir, 'stdout.log');
const stderrPath = path.join(runDir, 'stderr.log');
const commandsPath = path.join(runDir, 'commands.jsonl');
const exitPath = path.join(runDir, 'exit.json');

function atomicWriteJson(filePath, data) {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function writeExitAndQuit(info) {
  try {
    atomicWriteJson(exitPath, {
      code: info.code ?? null,
      signal: info.signal ?? null,
      error: info.error ?? null,
      finishedAt: new Date().toISOString(),
    });
  } catch {}
  process.exit(0);
}

let spec;
try {
  spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
} catch (err) {
  writeExitAndQuit({ error: `读取运行配置失败: ${err.message}` });
}

const cwd = spec.cwd || process.cwd();
try {
  if (!fs.statSync(cwd).isDirectory()) throw new Error('Not a directory');
} catch {
  writeExitAndQuit({ error: `无法访问工作目录：${cwd}` });
}

let stdoutFd;
let stderrFd;
try {
  stdoutFd = fs.openSync(stdoutPath, 'a', 0o600);
  stderrFd = fs.openSync(stderrPath, 'a', 0o600);
  if (!fs.existsSync(commandsPath)) {
    fs.writeFileSync(commandsPath, '', { encoding: 'utf8', mode: 0o600 });
  }
} catch (err) {
  writeExitAndQuit({ error: `打开运行日志文件失败: ${err.message}` });
}

const stdinMode = spec.stdinMode === 'ignore' ? 'ignore' : 'pipe';

let child;
try {
  child = spawn(spec.cmd, Array.isArray(spec.args) ? spec.args : [], {
    cwd,
    env: process.env,
    stdio: [stdinMode, stdoutFd, stderrFd],
  });
} catch (err) {
  try {
    fs.closeSync(stdoutFd);
  } catch {}
  try {
    fs.closeSync(stderrFd);
  } catch {}
  writeExitAndQuit({ error: err.message });
}

// 子进程已复制文件描述符，托管器立即关闭自身句柄
try {
  fs.closeSync(stdoutFd);
} catch {}
try {
  fs.closeSync(stderrFd);
} catch {}

if (child.stdin) {
  child.stdin.on('error', () => {});
}

try {
  atomicWriteJson(pidPath, {
    runnerPid: process.pid,
    childPid: child.pid || null,
    startedAt: new Date().toISOString(),
  });
} catch {}

let cmdOffset = 0;
let cmdCarry = Buffer.alloc(0);
let finalized = false;

function handleCommandLine(lineStr) {
  const trimmed = lineStr.trim();
  if (!trimmed) return;
  let cmd;
  try {
    cmd = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (cmd.type === 'stdin' && typeof cmd.data === 'string') {
    try {
      if (child.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) {
        child.stdin.write(cmd.data);
      }
    } catch {}
  } else if (cmd.type === 'stdin_end') {
    try {
      if (child.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) {
        child.stdin.end();
      }
    } catch {}
  } else if (cmd.type === 'signal') {
    const sig = typeof cmd.signal === 'string' && cmd.signal ? cmd.signal : 'SIGINT';
    try {
      child.kill(sig);
    } catch {}
  }
}

function drainCommands() {
  if (finalized) return;
  try {
    const stat = fs.statSync(commandsPath);
    if (stat.size <= cmdOffset) return;
    const len = stat.size - cmdOffset;
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(commandsPath, 'r');
    let bytesRead = 0;
    try {
      bytesRead = fs.readSync(fd, buf, 0, len, cmdOffset);
    } finally {
      fs.closeSync(fd);
    }
    if (bytesRead <= 0) return;
    cmdOffset += bytesRead;
    const combined = cmdCarry.length ? Buffer.concat([cmdCarry, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead);

    let start = 0;
    while (true) {
      const nl = combined.indexOf(0x0a, start);
      if (nl < 0) break;
      const lineBuf = combined.subarray(start, nl);
      handleCommandLine(lineBuf.toString('utf8'));
      start = nl + 1;
    }
    cmdCarry = start < combined.length ? Buffer.from(combined.subarray(start)) : Buffer.alloc(0);
  } catch {}
}

let watcher = null;
try {
  watcher = fs.watch(commandsPath, () => {
    drainCommands();
  });
  watcher.on('error', () => {});
} catch {}

const pollTimer = setInterval(drainCommands, 80);

// 立即消费启动前已写入的初始命令（如 Claude 首条用户消息）
drainCommands();

function cleanupAndExit(info) {
  if (finalized) return;
  finalized = true;
  clearInterval(pollTimer);
  try {
    watcher?.close();
  } catch {}
  writeExitAndQuit(info);
}

child.on('error', (err) => {
  cleanupAndExit({ error: err.message });
});

child.on('close', (code, signal) => {
  cleanupAndExit({ code, signal });
});
