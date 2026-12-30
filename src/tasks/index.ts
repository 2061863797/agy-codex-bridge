import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import { ERROR_RULES } from '../protocol/result.js';
import { BRIDGE_JOB_TOKEN_ENV, BRIDGE_LAUNCH_TOKEN_ENV, deleteEnvKeys } from '../shared/env.js';
import { clean, HEARTBEAT_INTERVAL_MS } from '../shared/sanitize.js';
import type { BackendId, Config, Mode, TaskInput, ToolResult, StatusInput, WaitInput } from '../types.js';
import { identityStateAsync, pidExists, requireSelfIdentity } from './identity.js';
import { abortWindowsWorker, readJobError, startWindowsWorker, stopped } from './job.js';
import { confirmPosixStop, drainPosix } from './posix.js';
import { getBackend } from './registry.js';
import { absent, bindingFor, coordinate, directory, isCollected, key, lookup, MAX_COMPLETED_TASKS, overlaps, publish,
  readOutcome, readTask, recoverExit, retryIo, stopReason, TASK_ARTIFACTS, taskIdPattern, TaskError, workspace,
  taskMetadata, write, writeTaskMarker, type Launch, type Task } from './store.js';

export type TaskProgressListener = (task: ToolResult, heartbeat?: boolean) => void;
type Validator = (result: ToolResult) => void;
export const DEFAULT_SYNC_WAIT_MINUTES = 0.75;
export const DEFAULT_WAIT_MINUTES = 60;

function failure(e: unknown, backend: BackendId, id?: string, query = false): ToolResult {
  const detail = e instanceof Error ? e.message : '';
  const prefix = /^([A-Z][A-Z_]+)(?=:|$)/.exec(detail)?.[1];
  const code = e instanceof TaskError ? e.code : prefix && ERROR_RULES.has(prefix) ? prefix : undefined;
  const missing = code === 'TASK_NOT_FOUND';
  return { backend, status: code === 'CANCELLED' ? 'CANCELLED' : 'FAILED', errorCode: code ?? 'STATE_UNAVAILABLE',
    error: code ? clean(detail) : '无法读取或保存任务状态，请检查状态目录及权限。',
    ...(id && !missing ? { taskId: id } : {}), ...(query ? { failureStage: 'QUERY' } : {}) };
}
function missing(): never { throw new TaskError('TASK_NOT_FOUND', '未找到该任务，请确认原 taskId。'); }
function invalid(): never { throw new TaskError('TASK_RECORD_INVALID', '任务与登记信息不符，请保留记录。'); }
function fileFor(dir: string, id?: string) {
  if (!id || !taskIdPattern.test(id)) missing();
  return path.join(dir, id);
}
function required(file: string, backend: BackendId): Task {
  const binding = bindingFor(file);
  if (binding && binding.backend !== backend) missing();
  const task = readTask(file);
  if (!task || task.backend !== backend) missing();
  if (binding && (binding.token !== task.token || binding.workspaceDir !== task.workspaceDir)) invalid();
  return task;
}

function files(dir: string): string[] {
  const ids = new Set<string>();
  for (const name of fs.readdirSync(dir)) {
    const ext = path.extname(name);
    if (!['.workspace', '.json', '.armed', '.pruning'].includes(ext)) continue;
    const id = name.slice(0, -ext.length);
    if (taskIdPattern.test(id)) ids.add(path.join(dir, id));
  }
  return [...ids];
}
function* records(dir: string, cwd: string, listing?: BackendId) {
  for (const file of files(dir)) {
    const binding = bindingFor(file);
    if (listing && binding && (binding.backend !== listing || isCollected(file, binding.token))) continue;
    if (binding && !listing && stopped(file, binding.token)) continue;
    if (binding && (listing ? key(binding.workspaceDir) !== key(cwd) : !overlaps(binding.workspaceDir, cwd))) continue;
    const task = readTask(file);
    if (!task) {
      if (binding || fs.existsSync(file + '.armed')) invalid();
      continue;
    }
    if (binding && (task.token !== binding.token || task.backend !== binding.backend || task.workspaceDir !== binding.workspaceDir)) invalid();
    // .workspace 是唯一的交接点。发布前崩溃的初始记录不能占用工作区。
    if (!binding && task.revision === 1 && !task.armed && !fs.existsSync(file + '.armed')
      && (fs.existsSync(file + '.launch') || !pidExists(task.pid))) continue;
    if (listing && isCollected(file, task.token)) continue;
    if (binding || (listing ? task.backend === listing && key(task.workspaceDir) === key(cwd) : overlaps(task.workspaceDir, cwd)))
      yield { file, task };
  }
}

function terminal(file: string, task: Task): Task {
  const recovered = fs.existsSync(file + '.recovered');
  const outcome = recovered ? undefined : readOutcome(file, task.token);
  const result = recovered || task.status === 'RUNNING' || outcome?.kind === 'violation-observed'
    ? recoverExit(file, task) : outcome?.result ?? task;
  const observed = { ...taskMetadata.parse(task), ...result, revision: task.revision + 2 };
  if (observed.status === 'SUCCESS' && observed.errorCode !== 'READONLY_VIOLATION'
    && task.errorCode !== 'READONLY_VIOLATION' && stopped(file, task.token)) {
    const proof = recovered ? readOutcome(file, task.token) : outcome;
    if (!proof || proof.kind === 'final' && proof.result.status === 'SUCCESS' && proof.result.errorCode !== 'READONLY_VIOLATION') {
      for (const suffix of ['.partial.md', '.guard.log']) {
        if (fs.existsSync(file + suffix)) retryIo(() => fs.rmSync(file + suffix, { force: true }));
      }
    }
  }
  return observed;
}

async function observe(file: string, task: Task, signal?: AbortSignal): Promise<Task> {
  const receipt = stopped(file, task.token);
  const identity = receipt ? 'EXITED' : await identityStateAsync(task.pid, task.createdAt, task.lastObservedAt, false, undefined, signal);
  const fresh = required(file, task.backend);
  if (fresh.token !== task.token) invalid();
  if (receipt && stopped(file, task.token)) return terminal(file, fresh);
  if (fresh.revision !== task.revision) return observe(file, fresh, signal);
  if (identity === 'EXITED' && !signal?.aborted) {
    if (process.platform === 'darwin') confirmPosixStop(file, task, true);
    else if (process.platform === 'linux') {
      if (!confirmPosixStop(file, task, true) && task.jobToken && await drainPosix(task)) confirmPosixStop(file, task, true);
    } else if (process.platform === 'win32' && !task.armed && !fs.existsSync(file + '.armed')) publish(file + '.stopped', task.token);
  }
  if (stopped(file, task.token)) return terminal(file, task);
  if (task.status === 'RUNNING' && identity !== 'EXITED')
    return identity === 'UNKNOWN' ? { ...task, managedProcess: 'UNKNOWN' } : task;
  const overdue = !task.finishedAt || Date.now() - task.finishedAt >= 10_000;
  return { ...task, status: 'RUNNING', phase: 'STOPPING', executionStatus: 'STOPPING', managedProcess: 'UNKNOWN',
    revision: task.revision + Number(overdue), response: undefined, finishedAt: undefined, errorMessage: undefined,
    failureStage: overdue ? 'STOPPING' : undefined, errorCode: overdue ? 'PROCESS_TERMINATION_UNCONFIRMED' : undefined,
    error: overdue ? readJobError(file) ?? '退出尚未确认，继续保留目录占用，请按原任务 ID 复查。' : undefined };
}

function present(task: Task, summary = false): ToolResult {
  const { pid, token, createdAt, armed, jobToken, cliPid, cliStartTime, deadline, ...result } = task;
  if (summary) {
    delete result.response;
    delete result.partialResponse;
    delete result.rawLog;
    delete result.stderrTail;
    delete result.usage;
    result.progress = { ...result.progress, latestText: undefined };
  }
  if (result.error) result.error = clean(result.error);
  if (result.errorMessage) result.errorMessage = clean(result.errorMessage);
  const elapsedSeconds = Math.max(0, Math.floor(((task.finishedAt ?? Date.now()) - task.startedAt) / 1000));
  return { ...result, deadlineAt: deadline, elapsedSeconds, ...(summary ? { summary: true } : {}) };
}

function ticket(task: Task) {
  const { taskId, token, backend, workspaceDir } = task;
  return { taskId, token, backend, workspaceDir };
}

export function pruneTasks(dir: string, keep = MAX_COMPLETED_TASKS): number {
  if (!fs.existsSync(dir)) return 0;
  type History = { file: string; binding: ReturnType<typeof ticket>; finishedAt: number; startedAt: number };
  const groups: Record<BackendId, History[]> = { codex: [], agy: [] };
  const remove: string[] = [];
  let error: unknown;
  for (const file of files(dir)) {
    try {
      const pending = bindingFor(file, '.pruning'), binding = bindingFor(file);
      const task = readTask(file);
      if (!task) {
        if (pending && !binding && !fs.existsSync(file + '.armed') && !fs.existsSync(file + '.launch')
          && (!fs.existsSync(file + '.stopped') || stopped(file, pending.token))) remove.push(file);
        continue;
      }
      if ([pending, binding].some(b => b && (task.token !== b.token || task.backend !== b.backend || task.workspaceDir !== b.workspaceDir))) continue;
      if (!pending && !binding && task.revision === 1 && !task.armed && !pidExists(task.pid) && !fs.existsSync(file + '.armed')) {
        if (write(file + '.pruning', ticket(task), true)) remove.push(file);
        continue;
      }
      if (!stopped(file, task.token)) continue;
      if (pending) remove.push(file);
      else {
        const observed = terminal(file, task);
        groups[task.backend].push({ file, binding: ticket(task), finishedAt: observed.finishedAt!, startedAt: task.startedAt });
      }
    } catch (e) {
      // 不根据损坏记录删除文件，也不让单个过期任务妨碍其他清理。
      if (!(e instanceof TaskError || absent(e))) error ??= e;
    }
  }
  for (const group of Object.values(groups)) {
    group.sort((a, b) => b.finishedAt - a.finishedAt || b.startedAt - a.startedAt);
    for (const { file, binding } of group.slice(keep))
      if (write(file + '.pruning', binding, true)) remove.push(file);
  }
  let removed = 0;
  for (const file of remove) {
    try {
      for (const suffix of TASK_ARTIFACTS) retryIo(() => fs.rmSync(file + suffix, { force: true }));
      removed++;
    } catch (e) { error ??= e; }
  }
  if (error) throw error;
  return removed;
}

function busyError(existing: Task, backend: BackendId): TaskError {
  const hint = existing.backend === backend ? '，请先查询任务 ' + existing.taskId : '';
  return new TaskError('WORKSPACE_BUSY', '该目录或其父子目录已被占用' + hint + '。');
}

async function startWorker(file: string, token: string) {
  const worker = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './worker.ts' : './worker.js', import.meta.url));
  if (!fs.existsSync(worker)) throw new TaskError('WORKER_START_FAILED', '缺少 worker 入口。');
  const loader = worker.endsWith('.ts') ? ['--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href] : [];
  const args = [...loader, worker, file], env = { ...process.env }, cwd = path.dirname(worker);
  deleteEnvKeys(env, [BRIDGE_LAUNCH_TOKEN_ENV, BRIDGE_JOB_TOKEN_ENV]);
  env[BRIDGE_LAUNCH_TOKEN_ENV] = token;
  if (process.platform === 'win32') {
    const info = await startWindowsWorker(process.execPath, args, cwd, env);
    return { ...info, abort: () => abortWindowsWorker(info.pid, info.createdAt) };
  }
  const child = spawn(process.execPath, args, { cwd, env, detached: true, stdio: 'ignore' });
  child.unref();
  return new Promise<{ pid: number; createdAt?: string; abort: () => void }>((resolve, reject) => {
    child.once('error', cause => reject(new TaskError('WORKER_START_FAILED', 'worker 进程创建失败。', { cause })));
    child.once('spawn', () => resolve({ pid: child.pid!, abort: () => { try { child.kill('SIGTERM'); } catch { /* 已退出 */ } } }));
  });
}

async function start(config: Config, backend: BackendId, mode: Mode, input: TaskInput, signal?: AbortSignal) {
  if (!['win32', 'linux', 'darwin'].includes(process.platform))
    throw new TaskError('PLATFORM_UNSUPPORTED', '仅支持 Windows、Linux 和 macOS（实验性）。');
  const cwd = workspace(input.workspace_dir), dir = directory(config);
  const session = input.conversation_id !== undefined ? lookup(dir, backend, input.conversation_id, cwd) : undefined;
  const prepared = await (await getBackend(backend)).prepare(config, mode, { ...input, workspace_dir: cwd },
    { workspaceDir: cwd, session, signal });
  if (prepared.backend !== backend || prepared.mode !== mode || prepared.workspaceDir !== cwd
    || prepared.input.workspace_dir !== cwd || prepared.input.conversation_id !== input.conversation_id)
    throw new TaskError('WORKER_BINDING_INVALID', '预检结果与请求不一致。');
  // 身份探测、遗留子进程排空和慢速 CIM 创建均在准入锁外完成。
  for (const { file, task } of records(dir, cwd)) {
    if (stopped(file, task.token)) continue;
    if (!task.armed || !pidExists(task.pid)) await observe(file, task, signal);
    if (!stopped(file, task.token)) throw busyError(task, backend);
  }
  if (signal?.aborted) throw new TaskError('CANCELLED', '请求已撤销。');
  requireSelfIdentity();
  const taskId = 'task_' + randomUUID(), token = randomUUID(), file = fileFor(dir, taskId);
  const launch: Launch = { token, backend, prepared, config };
  const { abort, ...identity } = await startWorker(file, token);
  try {
    return coordinate(dir, () => {
      for (const existing of records(dir, cwd)) {
        if (stopped(existing.file, existing.task.token)) continue;
        throw busyError(existing.task, backend);
      }
      pruneTasks(dir);
      if (session) {
        const current = lookup(dir, backend, session.conversationId, cwd);
        if (current.model !== session.model || current.effort !== session.effort)
          throw new TaskError('SESSION_MISMATCH', '预检后会话参数已改变，请重新核对。');
      }
      if (signal?.aborted) throw new TaskError('CANCELLED', '请求已撤销。');
      const startedAt = Date.now(), { readOnly, autoApprove, model, effort, cliMode } = prepared;
      const task: Task = { ...identity, backend, mode, taskId, token, startedAt, workspaceDir: cwd,
        readOnly, autoApprove, model, effort, cliMode, conversationId: session?.conversationId, revision: 1, armed: false,
        phase: 'PREPARING', status: 'RUNNING', executionStarted: false, lastObservedAt: startedAt,
        progress: { commands: 0, files: 0, progressRevision: 0, lastProgressAt: startedAt },
        deadline: input.execution_timeout_minutes ? startedAt + Math.ceil(input.execution_timeout_minutes * 60_000) : undefined };
      if (!write(file + '.launch', launch, true)) throw new TaskError('WORKER_START_FAILED', '启动记录冲突。');
      try {
        if (!write(file + '.json', task, true) || !write(file + '.workspace', ticket(task), true))
          throw new TaskError('WORKER_START_FAILED', '任务登记冲突。');
      } catch (e) {
        if (bindingFor(file)?.token === token) return file;
        if (readTask(file)?.token === token) retryIo(() => fs.unlinkSync(file + '.json'));
        retryIo(() => fs.unlinkSync(file + '.launch'));
        throw e;
      }
      return file;
    });
  } catch (e) {
    abort();
    throw e;
  }
}

async function wait(file: string, backend: BackendId, end: number, input?: StatusInput, signal?: AbortSignal,
  onProgress?: TaskProgressListener, validate?: Validator): Promise<ToolResult> {
  const bounded = end > Date.now();
  const controller = new AbortController();
  const expiry = bounded ? setTimeout(() => controller.abort(), Math.min(2147483647, end - Date.now())) : undefined;
  const cancel = () => controller.abort();
  if (signal?.aborted) cancel();
  signal?.addEventListener('abort', cancel, { once: true });
  let initial: Task | undefined, revision = -1, notified = 0, interval = 80;
  try {
    for (;;) {
      const task = await observe(file, required(file, backend), controller.signal);
      initial ??= task;
      const changed = task.revision !== revision;
      const result = present(task, input?.view === 'summary');
      if (task.status !== 'RUNNING' && task.conversationId && task.status !== 'SUCCESS') {
        try { lookup(path.dirname(file), backend, task.conversationId, task.workspaceDir); }
        catch { result.resumeAvailable = false; }
      }
      if (changed || Date.now() - notified >= HEARTBEAT_INTERVAL_MS) {
        onProgress?.(result, !changed);
        notified = Date.now();
        revision = task.revision;
      }
      const progress = initial.phase !== task.phase || initial.progress.progressRevision !== task.progress.progressRevision
        || task.progress.files >= initial.progress.files + 10 || task.progress.commands >= initial.progress.commands + 5;
      if (task.status !== 'RUNNING' || task.errorCode || controller.signal.aborted || Date.now() >= end
        || input?.wait_for === 'progress' && progress
        || input?.wait_for === 'revision' && task.revision !== initial.revision
        || input?.after_revision !== undefined && task.revision !== input.after_revision) {
        if (input?.task_id && task.status !== 'RUNNING' && input.view !== 'summary' && !signal?.aborted) {
          validate?.(result);
          writeTaskMarker(file, '.collected', { token: task.token });
        }
        return result;
      }
      interval = changed ? 80 : Math.min(1000, interval + 40);
      try { await sleep(Math.min(interval, end - Date.now()), undefined, { signal: controller.signal }); }
      catch (e) { if (!controller.signal.aborted) throw e; }
    }
  } finally {
    clearTimeout(expiry);
    signal?.removeEventListener('abort', cancel);
  }
}

export async function submitTask(config: Config, backend: BackendId, mode: Mode, input: TaskInput, signal?: AbortSignal,
  onProgress?: TaskProgressListener): Promise<ToolResult> {
  let file: string | undefined;
  try {
    if (signal?.aborted) throw new TaskError('CANCELLED', '请求已撤销。');
    const until = Date.now() + (input.async_mode ? 0 : (input.timeout_minutes ?? DEFAULT_SYNC_WAIT_MINUTES) * 60_000);
    file = await start(config, backend, mode, input, signal);
    return await wait(file, backend, until, undefined, signal, onProgress);
  } catch (e) { return failure(e, backend, file && path.basename(file), !!file); }
}

export async function taskStatus(config: Config, backend: BackendId, input: StatusInput, signal?: AbortSignal,
  onProgress?: TaskProgressListener, validate?: Validator): Promise<ToolResult> {
  try {
    const dir = directory(config);
    if (input.view === 'tasks') {
      const cwd = workspace(input.workspace_dir!), tasks = [];
      for (const { file, task } of records(dir, cwd, backend)) {
        const { taskId, mode, startedAt, finishedAt, status, phase, revision, errorCode } = await observe(file, task, signal);
        tasks.push({ backend, taskId, mode, workspaceDir: cwd, startedAt, finishedAt, status, phase, revision, errorCode });
      }
      return { backend, status: 'SUCCESS', workspaceDir: cwd, tasks: tasks.sort((a, b) => b.startedAt - a.startedAt) };
    }
    return await wait(fileFor(dir, input.task_id), backend, Date.now() + (input.wait_ms ?? 0), input, signal, onProgress, validate);
  } catch (e) { return failure(e, backend, input.task_id, true); }
}

export async function waitTask(config: Config, backend: BackendId, input: WaitInput, signal?: AbortSignal,
  onProgress?: TaskProgressListener, validate?: Validator): Promise<ToolResult> {
  return taskStatus(config, backend, { task_id: input.task_id, view: input.view ?? 'summary', wait_for: 'terminal',
    wait_ms: Math.round((input.timeout_minutes ?? DEFAULT_WAIT_MINUTES) * 60_000) }, signal, onProgress, validate);
}

export async function cancelTask(config: Config, backend: BackendId, taskId: string, signal?: AbortSignal,
  onProgress?: TaskProgressListener, validate?: Validator): Promise<ToolResult> {
  try {
    const dir = directory(config), file = fileFor(dir, taskId);
    const task = await observe(file, required(file, backend), signal);
    if (!signal?.aborted && task.status === 'RUNNING') coordinate(dir, () => {
      const fresh = required(file, backend);
      if (fresh.token !== task.token) invalid();
      if (fresh.status === 'RUNNING' && !stopped(file, fresh.token) && !stopReason(file, fresh))
        write(file + '.cancel', { token: task.token, time: Date.now() });
    });
    return await wait(file, backend, Date.now() + 18_000, { task_id: taskId }, signal, onProgress, validate);
  } catch (e) { return failure(e, backend, taskId, true); }
}
