import { spawn } from 'node:child_process';
import { buildChildEnv } from '../../shared/env.js';
import { clean, MAX_QUOTA_GROUPS, obj } from '../../shared/sanitize.js';
import { normalizeQuota, type QuotaResult } from '../../protocol/result.js';
import { TaskError } from '../../tasks/store.js';
import type { Backend } from '../../types.js';
import { CliEventParser } from './cli-events.js';
import { findAgy } from './command.js';
import { ensureAgyVersion } from './version.js';

export function quotaSnapshot(data: Record<string, unknown>): QuotaResult {
  if (!Array.isArray(data.groups) || data.groups.length > MAX_QUOTA_GROUPS
    || data.groups.some(g => !Array.isArray(obj(g).buckets) || (obj(g).buckets as unknown[]).length > 16))
    throw new TaskError('CLI_OUTPUT_INVALID', '额度分组无效。');
  const { groups } = normalizeQuota({ status: 'SUCCESS', groups: data.groups });
  const warnings: string[] = [];
  for (const group of groups) for (const bucket of group.buckets) {
    const fraction = bucket.remaining_fraction;
    let left: string;
    if (bucket.remaining_amount === 0) left = '0 次';
    else if (fraction !== null && fraction <= 0.1) left = Math.round(fraction * 1000) / 10 + '%';
    else continue;
    warnings.push(`${group.name} / ${bucket.name} 基础配额剩余 ${left}，重置 ${bucket.reset_time ?? '未知'}。原生 credits 设置不变，快照不能保证整个任务有足够额度。`);
  }
  return { status: 'SUCCESS', checkedAt: new Date().toISOString(), groups, warnings, errorCode: null, errorMessage: null };
}

// 只检查执行器的明确错误，不能从模型正文或单独的 HTTP 429 推断额度耗尽。
export function isQuotaExhaustion(...messages: (string | null | undefined)[]): boolean {
  // 按来源优先级查找，同一来源从末行回溯。明确的限流结论不能被早期重试日志覆盖。
  for (const message of messages) for (const line of message?.split(/[\r\n]+/).reverse() ?? []) {
    if (/\b(?:NON_RETRYABLE_QUOTA_EXCEEDED|5-hour usage limit reached)\b/i.test(line)) return true;
    if (/\b(?:RETRYABLE_QUOTA_EXCEEDED|per minute|per second|capacity)\b/i.test(line)) return false;
    if (/\b(?:quota|credits?)\s+(?:(?:is|are|has been|have been)\s+)?(?:exhausted|depleted|insufficient|used up|exceeded)\b/i.test(line)
      || /\b(?:insufficient|not enough|out of)\s+(?:AI\s+)?(?:quota|credits?)\b/i.test(line)
      || /\b(?:exhausted|depleted|used up)\s+(?:(?:your|the|available|AI)\s+)?(?:quota|credits?)\b/i.test(line)
      || /\b(?:billing|daily|weekly)\s+(?:cap|limit)\s+(?:exceeded|exhausted|reached)\b/i.test(line)
      || /(?:额度|配额)(?:已|已经|现已|目前)?(?:不足|耗尽|用完)|余额不足/.test(line)) return true;
    if (/\b(?:too many requests|(?:HTTP\s+)?429|rate limit(?:ed)?)\b/i.test(line)) return false;
  }
  return false;
}

const limit = 5 * 1024 * 1024;
async function usage(executable: string, prefix: string[], signal: AbortSignal) {
  signal.throwIfAborted();
  const parser = new CliEventParser(undefined, limit, 'usage');
  const child = spawn(executable, [...prefix, '-p', '/usage', '--output-format', 'stream-json', '--print-timeout', '20s'],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: buildChildEnv('agy', process.env, { executable }) });
  let size = 0, failure: Error | undefined, stderr = '';
  const stop = () => {
    if (child.pid && child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    child.stdout.destroy();
    child.stderr.destroy();
  };
  const fail = (e: Error) => { failure ??= e; stop(); };
  signal.addEventListener('abort', stop, { once: true });
  process.once('exit', stop);
  try {
    const code = await new Promise<number | null>(resolve => {
      child.once('error', fail).once('close', resolve);
      for (const stream of [child.stdout, child.stderr]) stream.on('error', fail).on('data', (chunk: Buffer) => {
        if ((size += chunk.length) > limit) return fail(new TaskError('CLI_OUTPUT_INVALID', '额度输出超出 5 MiB 上限。'));
        if (stream === child.stdout) { try { parser.push(chunk); } catch (e) { fail(e instanceof Error ? e : new Error(String(e))); } }
        else stderr = (stderr + chunk.toString()).slice(-4096);
      });
    });
    signal.throwIfAborted();
    if (failure) throw failure;
    const result = parser.finish();
    if (parser.protocolError) throw new TaskError('CLI_OUTPUT_INVALID', parser.protocolError);
    if (code !== 0 || result?.status !== 'SUCCESS' || !result.command || result.conversation_id || result.error?.trim())
      throw new TaskError('QUOTA_UNKNOWN', result?.error || stderr || '未取得原生额度。');
    return quotaSnapshot(result.command.data);
  } finally {
    signal.removeEventListener('abort', stop);
    process.removeListener('exit', stop);
  }
}

export const query: Backend['query'] = async (config, kind, signal) => {
  const timeout = AbortSignal.timeout(35000);
  const active = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    active.throwIfAborted();
    if (kind !== 'quota') throw new TaskError('INVALID_ARGUMENT', 'agy 不支持查询模型。');
    const { executable, cliArgsPrefix } = findAgy(config);
    await ensureAgyVersion(executable, cliArgsPrefix, { signal: active });
    return await usage(executable, cliArgsPrefix, active);
  } catch (error) {
    const errorCode = active.aborted ? active.reason === 'TIMEOUT' || active.reason?.name === 'TimeoutError' ? 'TIMEOUT' : 'CANCELLED'
      : error instanceof TaskError ? error.code : 'CLI_OUTPUT_INVALID';
    return normalizeQuota({ status: 'FAILED', errorCode, error: active.aborted ? errorCode : clean(String(error)) });
  }
};
