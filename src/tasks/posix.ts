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
  if (!ctx.jobToken || ctx.jobToken === ctx.token) throw new TaskError('JOB_UNAVAILABLE', 'CLI 进程组身份无效。');
  return { detached: true, env: { ...env, [BRIDGE_JOB_TOKEN_ENV]: ctx.jobToken } };
}

type Group = Pick<Task, 'jobToken' | 'cliPid' | 'cliStartTime'>;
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

export function trackGroup(task: Task, pid: number): void {
  task.cliPid = pid;
  const current = identify(pid, task.jobToken!, proc, true);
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
export async function drainPosix(group: Group, io: Proc = proc, grace = POSIX_TERM_GRACE_MS): Promise<boolean> {
  const known = identities(group), sent = new Map<number, NodeJS.Signals>();
  const until = Date.now() + grace;
  try {
    do {
      if (empty(group, io, known)) return true;
      const signal = Date.now() >= until ? 'SIGKILL' : 'SIGTERM';
      for (const [pid, start] of scan(group, io, known)) {
        if (sent.get(pid) === signal || identify(pid, group.jobToken!, io, true)?.start !== start) continue;
        try { io.signal(pid, signal); sent.set(pid, signal); }
        catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e; }
      }
      await sleep(50);
    } while (Date.now() < until + 2500);
    return false;
  } catch { return false; } // 目标拒绝访问或枚举不完整，不能确认排空。
}

export function confirmPosixStop(file: string, task: Task, workerExited: boolean, io: Proc = proc): boolean {
  if (hasToken(file + '.stopped', task.token)) return true;
  if (!workerExited) return false;
  try {
    if ((task.armed || task.jobToken) && !empty(task, io, identities(task))) return false;
    return publish(file + '.stopped', task.token) || hasToken(file + '.stopped', task.token);
  } catch { return false; } // 保留占用，等待后续观察者重新验证。
}
