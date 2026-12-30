import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { buildChildEnv, envValue } from '../../shared/env.js';
import { clean, MAX_DEBUG_LOG_BYTES, obj, str, type Obj } from '../../shared/sanitize.js';
import { cliSpawnOptions } from '../../tasks/posix.js';
import type { Config, ExecutionContext } from '../../types.js';

export const DISABLED_CODEX_FEATURES = [
  'apps', 'plugins', 'hooks', 'multi_agent', 'multi_agent_v2', 'mcp_connection_sharing'
] as const;
export class CodexError extends Error {
  constructor(public code: string, message: string) { super(clean(message)); }
}

const win = process.platform === 'win32';
function executable(candidate: string): string | undefined {
  if (!path.isAbsolute(candidate)) return;
  try { if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate; } catch { /* 跳过不可访问 PATH 条目 */ }
}

// 优先运行 npm 安装的原生二进制，避免 .cmd 转义和额外的进程层。
export function findCodex(config: Config['codex'], env: NodeJS.ProcessEnv = process.env): string {
  if (config.codexPath && !executable(config.codexPath))
    throw new CodexError('CODEX_NOT_FOUND', '配置的 codexPath 不存在，请指定 Codex 可执行文件的绝对路径。');
  const searchPath = win ? envValue(env, 'PATH') : env.PATH;
  const paths = (searchPath ?? '').split(path.delimiter).map(p => p.replace(/^"|"$/g, ''));
  const appData = win && envValue(env, 'APPDATA');
  if (appData) paths.push(path.join(appData, 'npm'));
  if (config.codexPath && (!win || !/\.(cmd|ps1)$/i.test(config.codexPath))) return config.codexPath;
  for (const dir of (config.codexPath ? [path.dirname(config.codexPath)] : paths)) {
    if (!path.isAbsolute(dir)) continue;
    const direct = executable(path.join(dir, win ? 'codex.exe' : 'codex'));
    if (direct) return direct;
    if (!win) continue;
    const pkg = path.join(dir, 'node_modules', '@openai', 'codex');
    const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
    const native = executable(path.join(pkg, 'node_modules', '@openai', 'codex-win32-' + process.arch,
      'vendor', arch + '-pc-windows-msvc', 'bin', 'codex.exe'));
    if (native) return native;
    const entry = executable(path.join(pkg, 'bin', 'codex.js'));
    if (entry) return entry;
  }
  throw new CodexError('CODEX_NOT_FOUND', '未找到 Codex。请安装 Codex CLI，或将 codexPath 指向 codex.exe 或官方 Node.js 入口。');
}

interface Pending {
  resolve: (r: Obj) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

const clientVersion: string = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).version;

export class Rpc {
  readonly bin: string;
  private child: ChildProcessWithoutNullStreams;
  private sequence = 0;
  private pending = new Map<number, Pending>();
  private lastError = '';
  private closed: Promise<void>;
  private closing?: Promise<void>;
  private broken?: Error;
  private detachSignal?: () => void;
  onEvent?: (method: string, params: Obj) => void;
  onFailure?: (e: Error) => void;

  constructor(config: Config, cwd: string, ctx?: ExecutionContext, base = process.env, signal?: AbortSignal) {
    if (signal?.aborted) throw new CodexError('CANCELLED', '查询已取消。');
    this.bin = findCodex(config.codex, base);
    const js = /\.[cm]?js$/i.test(this.bin);
    const args = ['app-server', '--stdio'];
    for (const name of DISABLED_CODEX_FEATURES) args.push('-c', 'features.' + name + '=false');
    const childEnv = buildChildEnv('codex', base, { executable: this.bin });
    const options = ctx ? cliSpawnOptions(ctx, childEnv) : { env: childEnv, windowsHide: true };
    const child = this.child = spawn(js ? process.execPath : this.bin, js ? [this.bin, ...args] : args,
      { ...options, cwd, stdio: 'pipe', shell: false });
    ctx?.watchChild(child, { streams: [] });
    const cancel = () => this.fail(new CodexError('CANCELLED', '查询已取消。'));
    signal?.addEventListener('abort', cancel, { once: true });
    this.detachSignal = () => signal?.removeEventListener('abort', cancel);
    const failed = (err: Error) => this.fail(new CodexError('APP_SERVER_IO', err.message));
    child.on('error', failed);
    child.stdin.on('error', failed);
    child.stdout.on('error', failed);
    child.stderr.on('error', failed);
    child.stderr.setEncoding('utf8').on('data', (s: string) => {
      this.lastError = (this.lastError + s).slice(-2048);
    });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('error', failed);
    lines.on('line', line => {
      try {
        if (Buffer.byteLength(line) > MAX_DEBUG_LOG_BYTES) throw new CodexError('INVALID_PROTOCOL', 'App Server 单条消息超出 5 MiB 上限。');
        this.receive(obj(JSON.parse(line)));
      }
      catch (err) { this.fail(err instanceof CodexError ? err : new CodexError('INVALID_PROTOCOL', 'App Server 返回了无法解析的消息。')); }
    });
    this.closed = new Promise(resolve => {
      child.once('close', (code, exitSignal) => {
        this.detachSignal?.();
        this.detachSignal = undefined;
        const detail = this.lastError.split(/\r?\n/).filter(s => /^error[: ]/i.test(s)).at(-1);
        this.fail(new CodexError('APP_SERVER_EXIT', 'App Server 提前退出 (' + (exitSignal ?? code) + ')。' + (detail ?? '请检查登录状态、版本和工作目录。')));
        resolve();
      });
    });
  }

  private fail(error: Error): void {
    if (this.broken) return;
    this.broken = error;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(error);
    }
    this.pending.clear();
    this.onFailure?.(error);
  }

  private send(payload: Obj): void {
    if (this.broken) throw this.broken;
    this.child.stdin.write(JSON.stringify(payload) + '\n');
  }

  private receive(msg: Obj): void {
    if (typeof msg.method === 'string') {
      const params = obj(msg.params);
      // 任何需要用户回答的请求都不能由桥代为放行。
      if (msg.id != null) {
        const method = msg.method;
        const result = method === 'item/permissions/requestApproval' ? { permissions: {}, scope: 'turn' }
          : method === 'mcpServer/elicitation/request' ? { action: 'decline', content: null }
          : /^(item\/commandExecution|item\/fileChange)\/requestApproval$/.test(method) ? { decision: 'decline' }
          : undefined;
        this.send(result ? { id: msg.id, result } : { id: msg.id, error: { code: -32601, message: 'Interactive request unsupported' } });
        this.onEvent?.('bridge/blocked', { request: method });
      } else this.onEvent?.(msg.method, params);
      return;
    }
    if (typeof msg.id !== 'number') return;
    const request = this.pending.get(msg.id);
    if (!request) return;
    this.pending.delete(msg.id);
    clearTimeout(request.timer);
    if (msg.error) request.reject(new CodexError('APP_SERVER_RPC', str(obj(msg.error).message) || '请求失败'));
    else request.resolve(obj(msg.result));
  }

  call(method: string, params: Obj, timeout = 30_000): Promise<Obj> {
    if (this.broken) return Promise.reject(this.broken);
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new CodexError('APP_SERVER_TIMEOUT', method + ' 等待响应超时。请检查原任务，不要重复提交。'));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try { this.send({ id, method, params }); }
      catch (err) { clearTimeout(timer); this.pending.delete(id); reject(err); }
    });
  }

  async start(): Promise<string> {
    const init = await this.call('initialize', { clientInfo: { name: 'agy-codex-bridge', version: clientVersion, title: 'AGY Codex Bridge' } });
    this.send({ method: 'initialized', params: {} });
    return str(init.userAgent).split(' ').slice(0, 3).join(' ');
  }

  async *list(method: string, params: Obj): AsyncGenerator<Obj> {
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const result = await this.call(method, { ...params, cursor, limit: 100 });
      if (!Array.isArray(result.data)) throw new CodexError('INVALID_PROTOCOL', method + ' 未返回有效列表。');
      for (const entry of result.data) yield obj(entry);
      cursor = str(result.nextCursor);
      if (cursor && (seen.has(cursor) || seen.size >= 100))
        throw new CodexError('INVALID_CURSOR', method + ' 的分页游标重复或超出上限。');
      seen.add(cursor);
    } while (cursor);
  }

  close(): Promise<void> {
    return this.closing ??= this.shutdown();
  }

  private async shutdown(): Promise<void> {
    this.onFailure = undefined;
    this.onEvent = undefined;
    this.detachSignal?.();
    this.detachSignal = undefined;
    this.child.stdin.end();
    await Promise.race([this.closed, delay(1800, undefined, { ref: false })]);
    if (this.child.exitCode === null && this.child.signalCode === null && this.child.pid) {
      this.child.kill('SIGKILL');
      await Promise.race([this.closed, delay(1200, undefined, { ref: false })]);
    }
    this.child.stdout.destroy();
    this.child.stderr.destroy();
    this.child.stdin.destroy();
  }
}
