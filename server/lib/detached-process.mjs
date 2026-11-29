import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EXTRA_PATH_REMOTE,
  assertMachineReachable,
  buildLocalEnv,
  isLocalMachine,
  shellQuote,
  validateSshHost,
} from './env.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUNNER_SCRIPT = path.join(__dirname, 'run-runner.mjs');

export function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

export function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function readPidInfo(runDir) {
  return readJsonSafe(path.join(runDir, 'pid.json'));
}

export function readExitInfo(runDir) {
  return readJsonSafe(path.join(runDir, 'exit.json'));
}

export function getRunLiveness(runDir, fallbackRunnerPid = null) {
  const pidInfo = readPidInfo(runDir);
  const runnerPid = pidInfo?.runnerPid || fallbackRunnerPid || null;
  const childPid = pidInfo?.childPid || null;
  const runnerAlive = isPidAlive(runnerPid);
  const childAlive = isPidAlive(childPid);
  return {
    alive: runnerAlive || childAlive,
    runnerAlive,
    childAlive,
    runnerPid,
    childPid,
  };
}

/**
 * 构造在目标机器上启动 CLI 的最终执行规格：
 * - 本机直接执行 cmd + args
 * - 远端经 ssh 执行（由本机 detached runner 持有 ssh，主服务重启时 ssh 连接与远端 CLI 均不中断）
 * 注意：不把宿主机环境变量/凭据写入 spec.json，仅通过进程 env 继承传递。
 */
export function buildDetachedCommandSpec(machine, cwd, cmd, args, { stdinMode = 'pipe', envExtra = {} } = {}) {
  const target = assertMachineReachable(machine);
  if (target?.isLocal || isLocalMachine(machine)) {
    return {
      isRemote: false,
      machine,
      cmd,
      args,
      cwd,
      stdinMode,
    };
  }

  const sshHost = validateSshHost(target?.sshHost || machine);
  const envExports = [
    `export PATH="${EXTRA_PATH_REMOTE}:$PATH"`,
    'export AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1',
    ...Object.entries(envExtra).map(([k, v]) => `export ${k}=${shellQuote(v)}`),
  ].join('; ');
  const remoteCmd = `${envExports}; echo "__TRIO_REMOTE_PID__=$$" >&2; cd ${shellQuote(cwd)} && exec ${shellQuote(cmd)} ${args.map(shellQuote).join(' ')}`;

  return {
    isRemote: true,
    machine,
    cmd: 'ssh',
    args: [
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=10',
      '-o',
      'ServerAliveInterval=15',
      '-o',
      'ServerAliveCountMax=3',
      '-o',
      'TCPKeepAlive=yes',
      '--',
      sshHost,
      remoteCmd,
    ],
    cwd: os.tmpdir(),
    stdinMode,
  };
}

export function appendRunCommand(runDir, commandObj) {
  const commandsPath = path.join(runDir, 'commands.jsonl');
  fs.appendFileSync(commandsPath, `${JSON.stringify(commandObj)}\n`, { encoding: 'utf8', mode: 0o600 });
}

export function readRunCommands(runDir) {
  const commandsPath = path.join(runDir, 'commands.jsonl');
  if (!fs.existsSync(commandsPath)) return [];
  try {
    const raw = fs.readFileSync(commandsPath, 'utf8');
    const out = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        out.push(JSON.parse(trimmed));
      } catch {}
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * 启动脱离主服务的独立托管进程（detached: true, stdio: 'ignore'）
 */
export function launchDetachedRun({
  runDir,
  machine,
  cwd,
  cmd,
  args,
  envExtra = {},
  stdinMode = 'pipe',
  initialCommands = [],
}) {
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const spec = buildDetachedCommandSpec(machine, cwd, cmd, args, { stdinMode, envExtra });

  const stdoutPath = path.join(runDir, 'stdout.log');
  const stderrPath = path.join(runDir, 'stderr.log');
  const commandsPath = path.join(runDir, 'commands.jsonl');

  fs.writeFileSync(stdoutPath, '', { encoding: 'utf8', mode: 0o600 });
  fs.writeFileSync(stderrPath, '', { encoding: 'utf8', mode: 0o600 });
  const initialBody = initialCommands.map((c) => `${JSON.stringify(c)}\n`).join('');
  fs.writeFileSync(commandsPath, initialBody, { encoding: 'utf8', mode: 0o600 });
  atomicWriteJson(path.join(runDir, 'spec.json'), spec);

  const runnerEnv = spec.isRemote ? { ...process.env } : buildLocalEnv(envExtra);
  const runner = spawn(process.execPath, [RUNNER_SCRIPT, runDir], {
    detached: true,
    stdio: 'ignore',
    env: runnerEnv,
  });
  runner.unref();

  return {
    runnerPid: runner.pid || null,
    isRemote: spec.isRemote,
  };
}

/**
 * 面向单个 runDir 的文件增量读取器：
 * - replayExisting()：同步从字节 0 回放已有 stdout/stderr，供服务重启重连恢复上下文
 * - startLive()：fs.watch + 定时轮询双保险持续跟踪增量输出、exit.json 与进程存活性
 * - detach()：服务关闭时仅停止监听，绝不杀死脱离后的子进程
 */
export class RunLogTailer {
  constructor({
    runDir,
    runnerPid = null,
    startedAt = null,
    pollIntervalMs = 100,
    livenessIntervalMs = 1500,
    startupGraceMs = 3000,
    onStdoutLine,
    onStderrChunk,
    onExit,
    onLost,
  }) {
    this.runDir = runDir;
    this.stdoutPath = path.join(runDir, 'stdout.log');
    this.stderrPath = path.join(runDir, 'stderr.log');
    this.runnerPid = runnerPid;
    this.startedAtMs = startedAt ? new Date(startedAt).getTime() : Date.now();
    this.pollIntervalMs = pollIntervalMs;
    this.livenessIntervalMs = livenessIntervalMs;
    this.startupGraceMs = startupGraceMs;

    this.onStdoutLine = onStdoutLine;
    this.onStderrChunk = onStderrChunk;
    this.onExit = onExit;
    this.onLost = onLost;

    this.stdoutOffset = 0;
    this.stdoutCarry = Buffer.alloc(0);
    this.stderrOffset = 0;

    this.watcher = null;
    this.pollTimer = null;
    this.livenessTimer = null;
    this.ended = false;
    this.detached = false;
  }

  _readFileSlice(filePath, offset) {
    try {
      const stat = fs.statSync(filePath);
      if (stat.size <= offset) return null;
      const len = stat.size - offset;
      const buf = Buffer.alloc(len);
      const fd = fs.openSync(filePath, 'r');
      let bytesRead = 0;
      try {
        bytesRead = fs.readSync(fd, buf, 0, len, offset);
      } finally {
        fs.closeSync(fd);
      }
      if (bytesRead <= 0) return null;
      return buf.subarray(0, bytesRead);
    } catch {
      return null;
    }
  }

  drainOutput({ isReplay = false, flushPartial = false } = {}) {
    const outChunk = this._readFileSlice(this.stdoutPath, this.stdoutOffset);
    if (outChunk) {
      this.stdoutOffset += outChunk.length;
      const combined = this.stdoutCarry.length ? Buffer.concat([this.stdoutCarry, outChunk]) : outChunk;
      let start = 0;
      while (true) {
        const nl = combined.indexOf(0x0a, start);
        if (nl < 0) break;
        const line = combined.subarray(start, nl).toString('utf8').replace(/\r$/, '');
        this.onStdoutLine?.(line, { isReplay });
        start = nl + 1;
      }
      this.stdoutCarry = start < combined.length ? Buffer.from(combined.subarray(start)) : Buffer.alloc(0);
    }

    if (flushPartial && this.stdoutCarry.length > 0) {
      const lastLine = this.stdoutCarry.toString('utf8').replace(/\r$/, '');
      this.stdoutCarry = Buffer.alloc(0);
      if (lastLine) {
        this.onStdoutLine?.(lastLine, { isReplay });
      }
    }

    const errChunk = this._readFileSlice(this.stderrPath, this.stderrOffset);
    if (errChunk) {
      this.stderrOffset += errChunk.length;
      this.onStderrChunk?.(errChunk.toString('utf8'), { isReplay });
    }
  }

  replayExisting() {
    this.drainOutput({ isReplay: true, flushPartial: false });
  }

  checkStatusOnce() {
    if (this.ended || this.detached) return 'ended';
    this.drainOutput({ isReplay: false, flushPartial: false });

    const exitInfo = readExitInfo(this.runDir);
    if (exitInfo) {
      this.ended = true;
      this._stopTimers();
      this.drainOutput({ isReplay: false, flushPartial: true });
      this.onExit?.(exitInfo);
      return 'exited';
    }

    const live = getRunLiveness(this.runDir, this.runnerPid);
    if (live.runnerPid) this.runnerPid = live.runnerPid;
    if (!live.alive) {
      const ageMs = Date.now() - this.startedAtMs;
      if (ageMs >= this.startupGraceMs) {
        // 再次确认是否在检查间隙刚好写入 exit.json
        const exitRetry = readExitInfo(this.runDir);
        if (exitRetry) {
          this.ended = true;
          this._stopTimers();
          this.drainOutput({ isReplay: false, flushPartial: true });
          this.onExit?.(exitRetry);
          return 'exited';
        }
        this.ended = true;
        this._stopTimers();
        this.drainOutput({ isReplay: false, flushPartial: true });
        this.onLost?.();
        return 'lost';
      }
    }
    return 'running';
  }

  startLive() {
    if (this.ended || this.detached) return;
    if (this.checkStatusOnce() !== 'running') return;

    try {
      this.watcher = fs.watch(this.runDir, () => {
        if (this.ended || this.detached) return;
        this.drainOutput({ isReplay: false, flushPartial: false });
        const exitInfo = readExitInfo(this.runDir);
        if (exitInfo) {
          this.checkStatusOnce();
        }
      });
      this.watcher.on('error', () => {});
    } catch {}

    this.pollTimer = setInterval(() => {
      if (this.ended || this.detached) return;
      this.drainOutput({ isReplay: false, flushPartial: false });
      if (readExitInfo(this.runDir)) {
        this.checkStatusOnce();
      }
    }, this.pollIntervalMs);
    this.pollTimer.unref?.();

    this.livenessTimer = setInterval(() => {
      this.checkStatusOnce();
    }, this.livenessIntervalMs);
    this.livenessTimer.unref?.();
  }

  _stopTimers() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.livenessTimer) {
      clearInterval(this.livenessTimer);
      this.livenessTimer = null;
    }
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {}
      this.watcher = null;
    }
  }

  detach() {
    this.detached = true;
    this._stopTimers();
  }

  sendStdin(data) {
    try {
      appendRunCommand(this.runDir, { type: 'stdin', data });
      return true;
    } catch {
      return false;
    }
  }

  sendStdinEnd() {
    try {
      appendRunCommand(this.runDir, { type: 'stdin_end' });
      return true;
    } catch {
      return false;
    }
  }

  sendSignal(signal = 'SIGINT') {
    try {
      appendRunCommand(this.runDir, { type: 'signal', signal });
      return true;
    } catch {
      return false;
    }
  }

  forceTerminate(signal = 'SIGTERM') {
    this.sendSignal(signal);
    const live = getRunLiveness(this.runDir, this.runnerPid);
    if (live.childAlive && live.childPid) {
      try {
        process.kill(live.childPid, signal);
      } catch {}
    } else if (live.runnerAlive && live.runnerPid) {
      try {
        process.kill(live.runnerPid, signal);
      } catch {}
    }
  }
}
