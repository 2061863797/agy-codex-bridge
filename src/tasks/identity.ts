import childProcess from 'node:child_process';
import { windowsBaseEnv, windowsPowerShellPath } from '../shared/env.js';

export type IdentityState = 'ALIVE' | 'EXITED' | 'UNKNOWN';
export const powershellPath = windowsPowerShellPath(process.env);
type ProbeResult = { createdAt?: string; failure?: string };
const pending = new Map<string, Promise<string | undefined>>();
const cache = new Map<number, ProbeResult & { checkedAt: number }>();
const probes = new Map<number, symbol>();
let selfCreatedAt: string | undefined;
export function pidExists(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}
export function rememberIdentity(pid: number, createdAt: string): void {
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff || !/^\d{1,30}$/.test(createdAt)) throw new Error('INVALID_IDENTITY');
  finishProbe(pid, beginProbe(pid), { createdAt });
}

function beginProbe(pid: number): symbol {
  const probe = Symbol();
  probes.set(pid, probe);
  return probe;
}
function finishProbe(pid: number, probe: symbol, result: ProbeResult): string | undefined {
  // 同步重测、PID 消失或新探测都会使旧序号失效，缓存被淘汰后也不能重新写入。
  if (probes.get(pid) !== probe) return undefined;
  probes.delete(pid);
  cache.delete(pid); cache.set(pid, { ...result, checkedAt: Date.now() });
  if (cache.size > 1024) cache.delete(cache.keys().next().value!);
  if (pid === process.pid && result.createdAt) selfCreatedAt = result.createdAt;
  return result.createdAt;
}
const probeArgs = ['-NoProfile', '-NonInteractive', '-Command',
  "$ErrorActionPreference='Stop';$PSModuleAutoLoadingPreference='None';$p=[Diagnostics.Process]::GetProcessById([int]$env:ACB_IDENTITY_PID);try{$handle=$p.Handle;[Console]::Out.Write($p.StartTime.ToUniversalTime().ToFileTimeUtc().ToString())}finally{$p.Dispose()}"];
function probeOptions(pid: number) {
  return { windowsHide: true, encoding: 'utf8' as const, timeout: 5000, maxBuffer: 8192,
    env: { ...windowsBaseEnv(process.env), ACB_IDENTITY_PID: String(pid) } };
}
function parseProbe(output: string, onDiagnostic?: (message: string) => void): ProbeResult {
  const createdAt = output.trim();
  if (/^[0-9]{1,30}$/.test(createdAt)) return { createdAt };
  onDiagnostic?.('Windows identity read returned invalid output');
  return { failure: 'INVALID_OUTPUT' };
}
function probeFailure(error: unknown, onDiagnostic?: (message: string) => void): ProbeResult {
  // 存活但无法取得创建标识时，必须保持 UNKNOWN；诊断不改变身份判定。
  const { code, status, killed } = (error ?? {}) as NodeJS.ErrnoException & { status?: number; killed?: boolean };
  const failure = killed && !code ? 'ETIMEDOUT' : typeof code === 'string' && /^[A-Z0-9_]{1,48}$/.test(code) ? code : Number.isInteger(status) ? 'EXIT_' + status : 'PROBE_FAILED';
  onDiagnostic?.('Windows identity read failed: ' + failure);
  return { failure };
}
function probeCreatedAt(pid: number, onDiagnostic?: (message: string) => void): ProbeResult {
  onDiagnostic?.('Windows identity read started: ' + pid);
  try {
    const output = childProcess.execFileSync(powershellPath, probeArgs,
      { ...probeOptions(pid), stdio: ['ignore', 'pipe', onDiagnostic ? 'pipe' : 'ignore'] });
    return parseProbe(output, onDiagnostic);
  } catch (error) { return probeFailure(error, onDiagnostic); }
}
export function captureCreatedAt(pid: number, onDiagnostic?: (message: string) => void, force = false): string | undefined {
  if (process.platform !== 'win32' || !pidExists(pid)) return undefined;
  if (!force && pid === process.pid && selfCreatedAt) return selfCreatedAt;
  const probe = beginProbe(pid);
  let result = probeCreatedAt(pid, onDiagnostic);
  // PowerShell 冷启动可能超时。服务和 worker 只在读取自身创建时间时重试一次。
  if (pid === process.pid && result.failure === 'ETIMEDOUT') {
    result = probeCreatedAt(pid, onDiagnostic);
    if (result.failure) result.failure = 'ETIMEDOUT -> ' + result.failure;
  }
  return finishProbe(pid, probe, result);
}
export async function captureCreatedAtAsync(pid: number, onDiagnostic?: (message: string) => void, force = false,
  expected?: string): Promise<string | undefined> {
  if (process.platform !== 'win32' || !pidExists(pid)) return undefined;
  if (!force && pid === process.pid && selfCreatedAt) return selfCreatedAt;
  const key = pid + ':' + (expected ?? '');
  const current = pending.get(key);
  if (!force && current) return current;
  const probe = beginProbe(pid);
  const attempt = () => new Promise<string>((resolve, reject) => {
    onDiagnostic?.('Windows identity read started: ' + pid);
    childProcess.execFile(powershellPath, probeArgs, probeOptions(pid),
      (error, stdout) => error ? reject(error) : resolve(stdout));
  }).then(output => parseProbe(output, onDiagnostic), error => probeFailure(error, onDiagnostic));
  const result = attempt().then(first => pid === process.pid && first.failure === 'ETIMEDOUT' ? attempt() : first)
    .then(value => finishProbe(pid, probe, value))
    .finally(() => { if (pending.get(key) === result) pending.delete(key); });
  pending.set(key, result);
  return result;
}
function knownCreatedAt(pid: number): string | undefined {
  return cache.get(pid)?.createdAt ?? captureCreatedAt(pid);
}
export function requireSelfIdentity(): string | undefined {
  const createdAt = knownCreatedAt(process.pid);
  if (process.platform === 'win32' && !createdAt) {
    const reason = cache.get(process.pid)?.failure ?? 'PROBE_UNAVAILABLE';
    throw new Error('PROCESS_IDENTITY_UNAVAILABLE: cannot read this process creation time (' + reason + ')');
  }
  return createdAt;
}
function cachedState(pid: number, expected: string | undefined, _heartbeatAt: number | undefined, force: boolean): IdentityState | undefined {
  if (!pidExists(pid)) { cache.delete(pid); probes.delete(pid); return 'EXITED'; }
  if (process.platform !== 'win32') return 'ALIVE';
  if (!expected) return 'UNKNOWN';
  if (force) return;
  if (pid === process.pid && selfCreatedAt) return selfCreatedAt === expected ? 'ALIVE' : 'EXITED';
  const entry = cache.get(pid);
  // 心跳不能替代创建时间，缓存也不能用于认定另一个实例已退出。
  if (entry?.createdAt !== expected) return;
  const age = Date.now() - entry.checkedAt;
  if (age >= 0 && age < 5000) return 'ALIVE';
}
function compareIdentity(pid: number, expected?: string, current?: string): IdentityState {
  if (!current) return pidExists(pid) ? 'UNKNOWN' : 'EXITED';
  return current === expected ? 'ALIVE' : 'EXITED';
}
export function identityState(pid: number, expected?: string, heartbeatAt?: number, force = false, onDiagnostic?: (message: string) => void): IdentityState {
  return cachedState(pid, expected, heartbeatAt, force)
    ?? compareIdentity(pid, expected, captureCreatedAt(pid, onDiagnostic, force));
}
export async function identityStateAsync(pid: number, expected?: string, heartbeatAt?: number, force = false,
  onDiagnostic?: (message: string) => void, signal?: AbortSignal): Promise<IdentityState> {
  const cached = cachedState(pid, expected, heartbeatAt, force);
  if (cached) return cached;
  if (signal?.aborted) return 'UNKNOWN';
  const probe = captureCreatedAtAsync(pid, onDiagnostic, force, expected);
  if (!signal) return compareIdentity(pid, expected, await probe);
  // 单个请求撤销只结束自己的等待，不打断同一 PID 上的其他观察者。
  let abort: () => void;
  const cancelled = new Promise<undefined>(resolve => {
    abort = () => resolve(undefined);
    signal.addEventListener('abort', abort, { once: true });
  });
  try { return compareIdentity(pid, expected, await Promise.race([probe, cancelled])); }
  finally { signal.removeEventListener('abort', abort!); }
}
