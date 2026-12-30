import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { buildChildEnv, isRecursiveChildEnv } from '../../shared/env.js';
import { clean, MAX_DEBUG_LOG_BYTES, obj, redact, str } from '../../shared/sanitize.js';
import { cliSpawnOptions } from '../../tasks/posix.js';
import { TaskError } from '../../tasks/store.js';
import type { Backend, ChildExitReport, Execution, PreparedTask } from '../../types.js';
import { buildCliArguments, findAgy } from './command.js';
import { ensureAgyVersion, MIN_AGY_VERSION } from './version.js';
import { CliEventParser, type CliResultEnvelope } from './cli-events.js';
import { TaskProgress } from './progress.js';
import { PartialOutput, openRawLog } from './partial-output.js';
import { describeExitCode, exitFailureMessage } from './exit-codes.js';
import { isQuotaExhaustion, query } from './quota.js';
import { ensureReadonlyGuard, verifyReadonlyGuard, READONLY_ENV, READONLY_PLUGIN, readonlyDirectory, ReadonlyAudit } from './readonly-guard.js';

// agy 无头空闲时会等待并在退出时终止后台任务，退出码仍为 0。两类行同时出现才判定，偏向精确。
export function detectBackgroundAbort(stderr: string): boolean {
  const lines = stderr.toLowerCase().split(/\r?\n/);
  return lines.some(line => line.includes('idle') && line.includes('background task'))
    && lines.some(line => line.includes('terminating') && line.includes('background task') && line.includes('on exit'));
}
const geminiFilterNotice = "This request was blocked by Gemini's filters. They can occasionally trigger by mistake on safe coding, security, or biology-related queries. "
  + 'Please try rephrasing your prompt. You can [send feedback](https://ai.google.dev/gemini-api/docs/troubleshooting#file-bug) '
  + 'or read more about [our policies here](https://policies.google.com/terms/generative-ai/use-policy).';
function isGeminiFilterNotice(response: string): boolean {
  // 仅识别实际观察到的完整拒绝通知；引用或讨论该通知的报告不能因此判失败。
  return response.trim().replace(/\s+/g, ' ') === geminiFilterNotice;
}

function blockRecursion() {
  if (isRecursiveChildEnv()) throw new TaskError('RECURSION_BLOCKED', '禁止在受托子进程内再次委派。');
}

const prepare: Backend['prepare'] = async (config, mode, input, ctx) => {
  blockRecursion();
  if (mode !== 'ask' && input.read_only !== undefined)
    throw new TaskError('INVALID_ARGUMENT', '仅 antigravity_ask 支持 read_only。');
  const cliMode = input.cli_mode ?? 'accept-edits';
  if (cliMode !== 'plan' && cliMode !== 'accept-edits') throw new TaskError('INVALID_ARGUMENT', '无效的 cli_mode。');
  const command = findAgy(config);
  const task: PreparedTask = { backend: 'agy', mode, workspaceDir: ctx.workspaceDir, input, ...command,
    readOnly: input.read_only === true, cliMode, autoApprove: input.auto_approve ?? config.agy.defaultAutoApprove,
    model: input.model ?? ctx.session?.model ?? config.agy.defaultModel,
    effort: input.effort ?? ctx.session?.effort ?? config.agy.defaultEffort };
  buildCliArguments(task);
  await ensureAgyVersion(command.executable, command.cliArgsPrefix, { cwd: ctx.workspaceDir, signal: ctx.signal });
  if (task.readOnly) ensureReadonlyGuard();
  return task;
};

function checkCliResult(exit: ChildExitReport, stderr: string, result?: CliResultEnvelope) {
  if (result && result.status !== 'SUCCESS') {
    const code = ['CANCELLED', 'CANCELED'].includes(result.status) ? 'CANCELLED'
      : result.status === 'RUNNING' ? 'CLI_INCOMPLETE' : 'CLI_' + result.status;
    throw new TaskError(code, result.error || 'agy 返回 ' + result.status);
  }
  if (result?.error?.trim()) throw new TaskError('CLI_ERROR', result.error);
  if (exit.exitCode !== 0) throw new TaskError('CLI_EXIT_FAILED', exitFailureMessage(exit.exitCode, stderr));
  if (!result) throw new TaskError('CLI_OUTPUT_INVALID', '未收到 agy 最终结果。');
  if (detectBackgroundAbort(stderr)) throw new TaskError('CLI_BACKGROUND_ABORTED', 'agy 退出时终止了后台任务，结果可能不完整。');
}

const execute: Backend['execute'] = async (_config, _mode, task, ctx) => {
  blockRecursion();
  const guard = ctx.taskBase + '.guard.log';
  const audit = task.readOnly ? new ReadonlyAudit() : undefined;
  if (audit) { verifyReadonlyGuard(); fs.rmSync(guard, { force: true }); }
  const partial = new PartialOutput(ctx.taskBase + '.partial.md'), progress = new TaskProgress();
  const args = buildCliArguments(task);
  const childEnv = buildChildEnv('agy', process.env, { executable: task.executable, extra: audit ? { [READONLY_ENV]: guard } : {} });
  const log = task.input.debug_log ? openRawLog(ctx.taskBase + '.log') : undefined;
  const outcome: Execution = { status: 'FAILED', executionStarted: false, rawLog: log?.info };
  let stderr = '', violation = false, commands = 0, streamError: unknown;
  function register(id?: string) {
    if (!id || outcome.conversationId === id) return;
    if (task.input.conversation_id && task.input.conversation_id !== id)
      throw new TaskError('CONVERSATION_MISMATCH', 'agy 返回的会话与请求不符。');
    ctx.registerSession(id, { model: task.model, effort: task.effort });
    outcome.conversationId = id;
  }
  const parser = new CliEventParser(event => {
    audit?.observe(event);
    if (audit?.errorMessage && !violation) {
      ctx.report({ kind: 'violation', errorCode: 'READONLY_VIOLATION', errorMessage: audit.errorMessage });
      violation = true;
    }
    if (event.kind === 'tool_unidentified' || streamError) return;
    try {
      register(event.conversationId);
      const value = progress.observe(event);
      outcome.cliPermissionMode = value.cliPermissionMode;
      commands = value.commands;
      ctx.report({ kind: 'progress', progress: value });
      if (event.kind === 'response') partial.text(event.stepId, event.textDelta);
    } catch (error) { streamError = error; }
  }, MAX_DEBUG_LOG_BYTES, undefined, log?.write);
  try {
    const child = spawn(task.executable!, args, { cwd: task.workspaceDir, ...cliSpawnOptions(ctx, childEnv), stdio: ['ignore', 'pipe', 'pipe'] });
    const watched = ctx.watchChild(child);
    outcome.executionStarted = !!child.pid;
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-16384); });
    child.stdout.on('data', (chunk: Buffer) => {
      if (!streamError) { try { parser.push(chunk); } catch (error) { streamError = error; } }
      if (streamError) void watched.requestDrain();
    });
    const exit = await watched.waitFinished();
    outcome.processExitCode = exit.exitCode;
    outcome.exitReason = exit.signal ?? describeExitCode(exit.exitCode);
    outcome.stderrTail = redact(stderr).slice(-8192);
    const result = parser.finish();
    outcome.cliStatus = result?.status;
    outcome.cliError = result?.error ? clean(result.error) : parser.protocolError ?? exit.error;
    outcome.response = result?.response;
    outcome.usage = result?.usage;
    outcome.usageScope = result?.usageScope ?? 'unknown';
    outcome.upstreamDurationSeconds = result?.duration_seconds;
    audit?.assertNoWrite();
    if (!exit.drained) throw new TaskError('PROCESS_TERMINATION_UNCONFIRMED', '未确认 agy 子树排空。');
    ctx.signal.throwIfAborted();
    if (streamError) throw streamError;
    if (!exit.streamComplete || parser.protocolError)
      throw new TaskError('CLI_OUTPUT_INVALID', outcome.cliError ?? 'agy 输出提前关闭。');
    register(result?.conversation_id);
    checkCliResult(exit, stderr, result);
    audit?.verify(guard);
    if (isGeminiFilterNotice(outcome.response ?? '')) throw new TaskError('CLI_CONTENT_FILTERED', 'Gemini 内容过滤拒绝了本次请求。');
    outcome.status = 'SUCCESS';
  } catch (error) {
    let code = error instanceof TaskError ? error.code : 'EXECUTION_FAILED';
    if (audit?.errorMessage) code = 'READONLY_VIOLATION';
    else if (ctx.signal.aborted) code = ctx.signal.reason === 'TIMEOUT' ? 'TIMEOUT' : 'CANCELLED';
    else if (['CLI_ERROR', 'CLI_EXIT_FAILED'].includes(code) && isQuotaExhaustion(outcome.cliError, stderr)) code = 'CLI_QUOTA_EXHAUSTED';
    if (code === 'TIMEOUT' || code === 'CANCELLED') outcome.status = code;
    outcome.errorCode = code;
    outcome.error = clean(audit?.errorMessage ?? (error instanceof Error ? error.message : code));
    Object.assign(outcome, partial.failure(progress, commands));
  } finally { log?.close(); }
  return outcome;
};

const doctor: Backend['doctor'] = async (config, options = {}) => {
  const detail: Record<string, unknown> = { minimum: MIN_AGY_VERSION };
  try {
    const { executable, cliArgsPrefix } = findAgy(config, options.env);
    detail.path = cliArgsPrefix[0] ?? executable;
    detail.version = await ensureAgyVersion(executable, cliArgsPrefix, { ...options, force: true });
    const home = (options.platform ?? process.platform) === 'win32' ? options.env?.USERPROFILE : options.env?.HOME;
    const dir = readonlyDirectory(home);
    const guard = { path: dir, status: 'not_installed' };
    detail.readonlyGuard = guard;
    if (fs.lstatSync(dir, { throwIfNoEntry: false })) {
      guard.status = 'invalid_files';
      verifyReadonlyGuard(process.execPath, dir);
      guard.status = 'unknown';
      const { stdout } = await promisify(execFile)(executable, [...cliArgsPrefix, 'plugin', 'list', '--json'],
        { timeout: 5000, windowsHide: true, signal: options.signal, env: buildChildEnv('agy', options.env, { executable }) });
      const plugins = JSON.parse(stdout);
      if (!Array.isArray(plugins)) throw new TaskError('READONLY_GUARD_UNAVAILABLE', 'agy plugin list --json 输出格式无效。');
      const plugin = plugins.map(obj).find(p => p.name === READONLY_PLUGIN
        && path.isAbsolute(str(p.path)) && !path.relative(dir, str(p.path)));
      if (plugin && typeof plugin.enabled !== 'boolean')
        throw new TaskError('READONLY_GUARD_UNAVAILABLE', 'agy 插件状态字段无效。');
      guard.status = !plugin ? 'not_listed' : !plugin.enabled ? 'disabled'
        : Array.isArray(plugin.hooks) && plugin.hooks.includes(READONLY_PLUGIN) ? 'enabled' : 'missing_hook';
      if (guard.status !== 'enabled') throw new TaskError('READONLY_GUARD_UNAVAILABLE', '请检查 agy 插件及钩子启用状态。');
    }
    return { ok: true, detail };
  } catch (error) {
    return { ok: false, detail, errorCode: error instanceof TaskError ? error.code : 'READONLY_GUARD_UNAVAILABLE',
      error: error instanceof TaskError ? clean(error.message) : '无法核验 agy 守卫或插件列表。' };
  }
};
export const agyBackend: Backend = { id: 'agy', prepare, execute, query, doctor };
export default agyBackend;
