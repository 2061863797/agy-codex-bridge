import childProcess from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { BRIDGE_JOB_TOKEN_ENV } from '../shared/env.js';
import type { ExecutionContext } from '../types.js';
import { absent, hasToken, publish, TaskError, type Task } from './store.js';

export const POSIX_TERM_GRACE_MS = 5000;

// 后端在 spawn 前合入此选项。worker 环境不携带 CLI 身份，也不向 CLI 传递任务令牌。
export function cliSpawnOptions(ctx: ExecutionContext, env: NodeJS.ProcessEnv) {
  if (ctx.signal.aborted || fs.lstatSync(ctx.taskBase + '.drain', { throwIfNoEntry: false }))
    throw new TaskError('STOPPING', '已经请求排空，禁止再次启动 CLI。');
  if (process.platform === 'win32') return { env, windowsHide: true };
  if (process.platform !== 'linux' && process.platform !== 'darwin')
    throw new TaskError('PLATFORM_UNSUPPORTED', '仅支持 Windows、Linux 和 macOS（实验性）。');
  if (!ctx.jobToken || ctx.jobToken === ctx.token) throw new TaskError('JOB_UNAVAILABLE', 'CLI 进程组身份无效。');
  const child = { env: { ...env, [BRIDGE_JOB_TOKEN_ENV]: ctx.jobToken } };
  return process.platform === 'darwin' ? child : { ...child, detached: true };
}

type Group = Pick<Task, 'pid' | 'token' | 'jobToken' | 'cliPid' | 'cliStartTime'>;
interface Proc {
  list(): string[];
  read(pid: number, file: 'stat' | 'environ'): string;
  signal(pid: number, name: NodeJS.Signals | 0): void;
}
const proc: Proc = {
  list: () => fs.readdirSync('/proc'),
  read: (pid, name) => fs.readFileSync(path.join('/proc', String(pid), name), 'utf8'),
  signal: (pid, name) => process.kill(pid, name)
};

// 仅取进程身份。要求包含系统、调用方和探针自身，截断或部分失败时拒绝判空。
export function darwinSnapshot() {
  const result = childProcess.spawnSync('/bin/ps', ['-A', '-o', 'pid=', '-o', 'pgid=', '-o', 'lstart='], {
    env: { LC_ALL: 'C', TZ: 'UTC0' }, encoding: 'utf8', timeout: 2000, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024
  });
  const invalid = new TaskError('JOB_UNAVAILABLE', '无法核验 /bin/ps 进程快照。');
  if (result.error || result.status !== 0 || result.stderr || !result.stdout?.endsWith('\n')) throw invalid;
  const rows = new Map<number, { group: number; start: string }>();
  for (const line of result.stdout.slice(0, -1).split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+([A-Z][a-z]{2})\s+([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d\d:\d\d:\d\d)\s+(\d{4})\s*$/.exec(line);
    if (!m) throw invalid;
    const pid = Number(m[1]), group = Number(m[2]);
    const utc = `${m[3]}, ${m[5].padStart(2, '0')} ${m[4]} ${m[7]} ${m[6]} GMT`;
    const date = new Date(utc);
    if (pid > 0x7fffffff || group > 0x7fffffff || rows.has(pid) || date.getTime() < 0 || date.toUTCString() !== utc) throw invalid;
    rows.set(pid, { group, start: String(date.getTime() / 1000) });
  }
  if (result.pid <= 1 || result.pid === process.pid || !rows.has(1) || !rows.has(process.pid)
    || rows.get(result.pid)?.group !== rows.get(process.pid)?.group) throw invalid;
  rows.delete(result.pid);
  return rows;
}
type Darwin = { snapshot: typeof darwinSnapshot; signal: Proc['signal'] };
const monitor: Proc | Darwin = process.platform === 'darwin' ? { snapshot: darwinSnapshot, signal: proc.signal } : proc;
export function requireDarwinLeader(): void {
  if (process.pid <= 1 || darwinSnapshot().get(process.pid)?.group !== process.pid)
    throw new TaskError('JOB_UNAVAILABLE', 'worker 不是独立进程组组长，拒绝启动 CLI。');
}

function gone(io: Darwin, pid: number) {
  try { io.signal(pid, 0); return false; }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ESRCH') return true; throw e; }
}

function darwinGroup(task: Group, io: Darwin, known: Map<number, string>, live: boolean) {
  const rows = io.snapshot(), targets = new Map<number, string>();
  if (task.pid <= 1 || (live ? task.pid !== process.pid || rows.get(task.pid)?.group !== task.pid : rows.has(task.pid)))
    throw new Error('无法确认 worker 进程组身份。');
  if (task.cliPid && !rows.has(task.cliPid) && !gone(io, task.cliPid)) throw new Error('CLI 仍存活但缺少快照。');
  for (const [pid, { group, start }] of rows) {
    if ((pid === task.cliPid || known.has(pid)) && (group !== task.pid || known.get(pid) !== start))
      throw new Error('已登记的进程脱组或身份变化。');
    if (group !== task.pid || pid === task.pid) continue;
    if (pid <= 1 || pid === process.pid) throw new Error('无法隔离目标进程。');
    known.set(pid, start);
    targets.set(pid, start);
  }
  return targets;
}

export function procIdentity(stat: string) {
  // comm 可以包含空格和右括号。最后一个右括号后的首项为第 3 字段 state。
  const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
  if (!stat.includes(')') || !/^\d+$/.test(fields[19]) || !/^\d+$/.test(fields[2])) throw new Error('Invalid proc stat');
  return { group: Number(fields[2]), start: fields[19] };
}

function identify(pid: number, token: string, io: Proc, known: boolean) {
  try {
    const id = procIdentity(io.read(pid, 'stat'));
    if (!io.read(pid, 'environ').split('\0').includes(BRIDGE_JOB_TOKEN_ENV + '=' + token)) return;
    known = true; // 已匹配令牌，接下来的权限失败不能作为无关进程略过。
    if (procIdentity(io.read(pid, 'stat')).start !== id.start) throw new Error('PID changed during enumeration');
    return id;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (absent(e) || code === 'ESRCH' || (!known && (code === 'EACCES' || code === 'EPERM'))) return;
    throw e;
  }
}

export function trackGroup(task: Task, pid: number, io: Proc | Darwin = monitor): void {
  task.cliPid = pid;
  if ('snapshot' in io) {
    const current = io.snapshot().get(pid);
    if (!current && gone(io, pid)) return;
    if (task.pid !== process.pid || current?.group !== task.pid)
      throw new TaskError('JOB_UNAVAILABLE', 'CLI 未继承 worker 进程组。');
    task.cliStartTime = current.start;
    return;
  }
  const current = identify(pid, task.jobToken!, io, true);
  if (current?.group !== pid) {
    if (!fs.existsSync('/proc/' + pid)) return;
    throw new TaskError('JOB_UNAVAILABLE', 'CLI 缺少独立进程组或身份令牌。');
  }
  task.cliStartTime = current.start;
}

function scan(group: Group, io: Proc, known: Map<number, string>) {
  if (!group.jobToken) throw new Error('Missing job token');
  const targets = new Map<number, string>();
  for (const name of io.list()) {
    if (!/^[1-9]\d*$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid || pid <= 1 || pid > 0x7fffffff) continue;
    const id = identify(pid, group.jobToken, io, known.has(pid) || group.cliPid === pid);
    if (!id) continue;
    if (known.has(pid) && known.get(pid) !== id.start) throw new Error('PID reused');
    known.set(pid, id.start);
    targets.set(pid, id.start);
  }
  return targets;
}

function empty(group: Group, io: Proc, known: Map<number, string>): boolean {
  if (scan(group, io, known).size) return false;
  if (group.cliPid) {
    try { io.signal(-group.cliPid, 0); return false; }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e; }
  }
  return scan(group, io, known).size === 0;
}

function identities(group: Group) {
  return new Map<number, string>(group.cliPid && group.cliStartTime ? [[group.cliPid, group.cliStartTime]] : []);
}

// 只对单个经复核的 PID 发信号，绝不向可能已复用的 PGID 广播。
export async function drainPosix(group: Group, io: Proc | Darwin = monitor, grace = POSIX_TERM_GRACE_MS): Promise<boolean> {
  if (!group.jobToken || group.jobToken === group.token) return false;
  const known = identities(group), sent = new Map<number, NodeJS.Signals>();
  const until = Date.now() + grace;
  try {
    do {
      let targets: Map<number, string>;
      if ('snapshot' in io) {
        targets = darwinGroup(group, io, known, true);
        if (!targets.size && !darwinGroup(group, io, known, true).size) return true;
      } else {
        if (empty(group, io, known)) return true;
        targets = scan(group, io, known);
      }
      const signal = Date.now() >= until ? 'SIGKILL' : 'SIGTERM';
      for (const [pid, start] of targets) {
        if (sent.get(pid) === signal) continue;
        if ('snapshot' in io && Date.now() >= until + 2500) return false;
        const current = 'snapshot' in io ? darwinGroup(group, io, known, true).get(pid) : identify(pid, group.jobToken, io, true)?.start;
        if (current !== start) continue;
        try { io.signal(pid, signal); sent.set(pid, signal); }
        catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e; }
      }
      await sleep(50);
    } while (Date.now() < until + 2500);
    return false;
  } catch { return false; } // 目标拒绝访问或枚举不完整，不能确认排空。
}

export function confirmPosixStop(file: string, task: Task, workerExited: boolean, io: Proc | Darwin = monitor): boolean {
  if (hasToken(file + '.stopped', task.token)) return true;
  if (!workerExited) return false;
  try {
    if ('snapshot' in io) {
      if ((task.armed || task.cliPid || task.jobToken) && (!task.jobToken || task.jobToken === task.token)) return false;
      const scan = () => darwinGroup(task, io, identities(task), false);
      if (scan().size || !gone(io, -task.pid) || scan().size) return false;
    } else if ((task.armed || task.jobToken) && !empty(task, io, identities(task))) return false;
    return publish(file + '.stopped', task.token) || hasToken(file + '.stopped', task.token);
  } catch { return false; } // 保留占用，等待后续观察者重新验证。
}
