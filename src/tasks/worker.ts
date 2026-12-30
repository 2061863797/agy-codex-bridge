import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { Backend, ChildExitReport, Execution, ExecutionContext, WatchedChild } from '../types.js';
import { BRIDGE_JOB_TOKEN_ENV, BRIDGE_LAUNCH_TOKEN_ENV, deleteEnvKeys } from '../shared/env.js';
import { capResponse, clean, MAX_PARTIAL_RESPONSE_CHARS, redact, sanitizeUsage } from '../shared/sanitize.js';
import { reportChanges, snapshot } from './changes.js';
import { pidExists, requireSelfIdentity } from './identity.js';
import { armJob, drainJob } from './job.js';
import { drainPosix, requireDarwinLeader, trackGroup } from './posix.js';
import { getBackend } from './registry.js';
import { bindingFor, directory, hasToken, key, OutcomeSchema, publish, read, readOutcome, readTask, register,
  retryIo, save, stopReason, TaskError, taskIdPattern, TerminalSnapshotSchema, violation, workspace, write,
  type Launch, type Task } from './store.js';

type WatchOptions = Parameters<ExecutionContext['watchChild']>[1];

// 在 spawn 后立即挂接。exit 只代表根进程退出，close 和各个流的 EOF 另行核实。
export function watchChild(child: ChildProcess, signal: AbortSignal, drain: () => Promise<boolean>,
  options: WatchOptions = {}): WatchedChild {
  const streams = options.streams ?? [child.stdout, child.stderr].filter(s => s !== null);
  const ended = new Set<NodeJS.ReadableStream>();
  let failure: string | undefined, closed = false, exited = false;
  let exitCode = child.exitCode, exitSignal = child.signalCode;
  let grace: NodeJS.Timeout | undefined, pending: Promise<boolean> | undefined;
  let finish: (report: ChildExitReport) => void;
  const finished = new Promise<ChildExitReport>(resolve => { finish = resolve; });
  let close: () => void;
  const closing = new Promise<void>(resolve => { close = resolve; });
  for (const stream of streams) {
    stream.once('end', () => ended.add(stream));
    stream.once('error', e => { failure = clean(String(e)); });
    stream.once('close', () => {
      if (!ended.has(stream) && !('readableEnded' in stream && stream.readableEnded)) failure ??= '流提前关闭。';
    });
  }
  const settle = async () => {
    clearTimeout(grace);
    let drained = false;
    try { drained = await drain(); } catch (e) { failure = clean(String(e)); }
    if (!closed) {
      const timer = setTimeout(() => close(), 1000);
      await closing;
      clearTimeout(timer);
    }
    signal.removeEventListener('abort', abort);
    const streamComplete = closed && exited && !failure && streams.every(s =>
      (ended.has(s) || 'readableEnded' in s && s.readableEnded) && !('errored' in s && s.errored));
    finish({ exitCode, signal: exitSignal, drained, streamComplete, error: failure });
    return drained;
  };
  const requestDrain = () => pending ??= settle();
  const abort = () => { void requestDrain(); };
  child.once('exit', (code, sig) => {
    exited = true;
    exitCode = code;
    exitSignal = sig;
    if (!pending) grace = setTimeout(abort, options.naturalCloseGraceMs ?? 500);
  });
  child.once('error', e => { failure = clean(e.message); abort(); });
  child.once('close', () => { closed = true; close(); abort(); });
  if (signal.aborted) abort();
  else signal.addEventListener('abort', abort, { once: true });
  return { pid: child.pid, waitFinished: () => finished, requestDrain };
}

function failed(e: unknown, started: boolean): Execution {
  return { status: 'FAILED', executionStarted: started, errorCode: e instanceof TaskError ? e.code : 'WORKER_FAILED',
    error: e instanceof TaskError ? clean(e.message) : '执行或保存任务状态失败，请核查进程和状态目录。',
    failureStage: started ? 'CLI' : 'PREPARING' };
}

export async function runWorkerTask(file: string, task: Task, launch: Launch, backend: Backend, dedicated = false): Promise<void> {
  const dir = path.dirname(file), controller = new AbortController(), signal = controller.signal;
  const darwin = process.platform === 'darwin';
  const initial = task.progress, original = launch.prepared.input.conversation_id;
  let before: ReturnType<typeof snapshot>, watched: WatchedChild | undefined, draining: Promise<boolean> | undefined;
  let stateError: unknown, locked: string | undefined, active = false, registered = !!original;
  const failState = (e: unknown) => { stateError ??= e; controller.abort('STATE_WRITE_FAILED'); };
  const poll = () => {
    if (signal.aborted) return;
    try {
      const reason = stopReason(file, task);
      if (reason) controller.abort(reason);
    } catch (e) { failState(e); }
  };
  const timer = setInterval(poll, 80);
  const drain = () => draining ??= (async () => {
    if (process.platform === 'win32') return drainJob(file, task.token);
    if (!publish(file + '.drain', task.token) && !hasToken(file + '.drain', task.token)) return false;
    // 嵌入调用没有独占进程组，只能观察直接子进程，不能对所在组发信号。
    if (darwin && !dedicated) return !task.cliPid || !pidExists(task.cliPid);
    return drainPosix(task);
  })();
  const registerSession: ExecutionContext['registerSession'] = (id, meta) => {
    register(dir, task, id, meta);
    task.model = meta?.model ?? task.model;
    task.effort = meta?.effort ?? task.effort;
    registered = true;
  };
  const report: ExecutionContext['report'] = event => {
    if (event.kind === 'violation') {
      locked ??= clean(event.errorMessage);
      const evidence = OutcomeSchema.parse({ token: task.token, kind: 'violation-observed',
        observedAt: event.observedAt ?? Date.now(), errorCode: event.errorCode, errorMessage: locked });
      if (!write(file + '.outcome', evidence, true) && readOutcome(file, task.token)?.kind !== 'violation-observed')
        throw new TaskError('TASK_RECORD_INVALID', '已存在冲突的结算凭据。');
      return;
    }
    if (stateError) return;
    try {
      const { phase, conversationId, partialResponse, startPending, executionStatus, cliPermissionMode, ...progress } = event.progress;
      if (conversationId && !startPending && !registered) registerSession(conversationId);
      if (conversationId && registered && conversationId !== task.conversationId)
        throw new TaskError('CONVERSATION_MISMATCH', '进度会话与任务不符。');
      const next: Task = { ...task, phase, progress: { ...task.progress, ...progress }, lastObservedAt: Date.now(),
        executionStarted: task.executionStarted || !!conversationId && !startPending,
        conversationId: conversationId ?? task.conversationId, executionStatus: executionStatus ?? task.executionStatus,
        cliPermissionMode: cliPermissionMode ?? task.cliPermissionMode,
        partialResponse: partialResponse?.slice(-MAX_PARTIAL_RESPONSE_CHARS) ?? task.partialResponse,
        lastOutputAt: progress.lastOutputAt ?? task.lastOutputAt, lastProgressAt: progress.lastProgressAt ?? Date.now() };
      save(file, next);
      Object.assign(task, next);
    } catch (e) { failState(e); }
  };
  const watch: ExecutionContext['watchChild'] = (child, options) => {
    if (watched || draining || fs.existsSync(file + '.drain')) throw new TaskError('STOPPING', '禁止重新启动 CLI。');
    if (darwin) task.cliPid = child.pid;
    watched = watchChild(child, signal, drain, options);
    if (process.platform !== 'win32' && child.pid) {
      try {
        if (darwin) save(file, task); // 探针失败或 CLI 脱组时，冷启动仍能核对已登记 PID。
        if (!darwin || dedicated) { trackGroup(task, child.pid); save(file, task); }
      }
      catch (e) { failState(e); }
    }
    return watched;
  };
  let result: Execution;
  try {
    poll();
    if (backend.id !== task.backend || launch.backend !== task.backend || launch.token !== task.token)
      throw new TaskError('WORKER_BINDING_INVALID', '任务与后端不匹配。');
    if (!signal.aborted) {
      if (process.platform === 'win32') {
        if (!task.armed) await armJob(file, task);
        if (!hasToken(file + '.armed', task.token)) throw new TaskError('JOB_UNAVAILABLE', '无法核验 Job。');
      } else {
        if (darwin && dedicated) requireDarwinLeader();
        task.jobToken = randomUUID();
      }
      task.armed = true;
      task.phase = 'STARTING';
      save(file, task);
      if (key(workspace(task.workspaceDir)) !== key(task.workspaceDir)) throw new TaskError('WORKSPACE_CHANGED', '原任务目录已更改。');
      if (task.mode === 'ask') before = snapshot(task.workspaceDir);
      poll();
    }
    active = !signal.aborted;
    result = active ? await backend.execute(launch.config, task.mode, launch.prepared, {
      backend: task.backend, taskId: task.taskId, taskBase: file, token: task.token, jobToken: task.jobToken,
      signal, deadlineAt: task.deadline, report, registerSession, watchChild: watch
    }) : { status: 'CANCELLED', executionStarted: false };
  } catch (e) { result = failed(e, task.executionStarted); }
  let drained = !active, complete = true;
  try {
    if (watched) {
      if (result.status !== 'SUCCESS') await watched.requestDrain();
      const exit = await watched.waitFinished();
      drained = exit.drained;
      complete = exit.streamComplete;
      if (result.processExitCode === undefined) result = { ...result, processExitCode: exit.exitCode };
    } else if (active) drained = await drain();
    if (drained) reportChanges(task, before);
    poll();
  } catch (e) { failState(e); }
  finally { clearInterval(timer); }

  const { resetUnconfirmedProgress, ...execution } = result;
  const finishedAt = Date.now();
  const final = { ...task, ...execution, phase: result.status, finishedAt, lastObservedAt: finishedAt,
    cliMode: result.cliMode ?? task.cliMode, model: result.model ?? task.model, effort: result.effort ?? task.effort,
    conversationId: result.conversationId ?? task.conversationId };
  if (resetUnconfirmedProgress || result.errorCode === 'TURN_START_UNCONFIRMED') {
    final.executionStarted = false;
    final.conversationId = original;
    final.response = final.partialResponse = final.partialOutputPath = undefined;
    final.progress = { ...initial, progressRevision: (task.progress.progressRevision ?? 0) + 1 };
  } else if (result.conversationId) {
    try {
      if (task.conversationId && task.conversationId !== result.conversationId)
        throw new TaskError('CONVERSATION_MISMATCH', '返回会话与原会话不同。');
      if (!original || result.status === 'SUCCESS') register(dir, task, result.conversationId, final);
    } catch (e) { stateError ??= e; final.conversationId = task.conversationId; }
  }
  if (stateError) Object.assign(final, failed(stateError, final.executionStarted));
  else if (!drained || (!complete && result.status === 'SUCCESS')) {
    final.status = 'FAILED';
    final.errorCode = drained ? 'CLI_OUTPUT_INVALID' : 'PROCESS_TERMINATION_UNCONFIRMED';
    final.error = drained ? 'CLI 输出未正常结束。' : '无法确认 CLI 子树已排空。';
    final.failureStage = drained ? 'RESULT' : 'STOPPING';
  } else if (result.status === 'CANCELLED' || result.status === 'TIMEOUT') {
    final.status = signal.reason === 'TIMEOUT' ? 'TIMEOUT' : result.status;
    final.errorCode = final.status;
    final.error = final.status === 'TIMEOUT' ? '执行期限已到。' : '任务已取消。';
    final.failureStage = 'STOPPING';
  }
  const prior = readOutcome(file, task.token);
  if (prior?.kind === 'final') throw new TaskError('TASK_RECORD_INVALID', '禁止覆盖已结算任务。');
  if (prior || locked !== undefined) Object.assign(final, violation(prior?.errorMessage ?? locked!));
  final.phase = final.status;
  final.errorMessage = final.error && clean(final.error);
  final.executionStatus = final.errorCode ?? result.executionStatus ?? final.status;
  final.managedProcess = !drained || final.errorCode === 'TURN_START_UNCONFIRMED' ? 'UNKNOWN'
    : final.executionStarted ? 'EXITED' : 'NOT_STARTED';
  if (final.stderrTail) final.stderrTail = redact(final.stderrTail).slice(-8192);
  if (final.response) final.response = capResponse(final.response);
  if (final.usage !== undefined) final.usage = sanitizeUsage(final.usage);
  if (final.status === 'SUCCESS') final.partialResponse = final.partialOutputPath = undefined;
  else final.partialResponse = final.partialResponse?.slice(-MAX_PARTIAL_RESPONSE_CHARS);
  const snapshotResult = TerminalSnapshotSchema.parse(final);
  const outcome = OutcomeSchema.parse({ kind: 'final', token: task.token, result: snapshotResult });
  if (!write(file + '.outcome', outcome, !prior)) throw new TaskError('TASK_RECORD_INVALID', '结算凭据冲突。');
  Object.assign(task, snapshotResult);
  save(file, task);
}

export async function workerMain(file: string, token: string | undefined, timeoutMs = 30_000): Promise<void> {
  if (!token || !file || !path.isAbsolute(file) || !taskIdPattern.test(path.basename(file))) throw new Error('INVALID_LAUNCH');
  const until = Date.now() + timeoutMs;
  let binding;
  while (!(binding = bindingFor(file))) {
    if (Date.now() >= until) return; // 未获准入，不能根据 .launch 或 .json 自行接单。
    await sleep(25);
  }
  const task = readTask(file);
  if (!task || task.pid !== process.pid || task.createdAt !== requireSelfIdentity() || task.revision !== 1 || task.armed
    || task.status !== 'RUNNING' || binding.backend !== task.backend || task.token !== token || binding.token !== token
    || binding.workspaceDir !== task.workspaceDir) throw new Error('WORKER_BINDING_INVALID');
  const launch = read(file + '.launch') as Launch;
  const p = launch.prepared;
  if (launch.token !== token || launch.backend !== task.backend || p.backend !== task.backend || p.mode !== task.mode
    || p.workspaceDir !== task.workspaceDir || p.input.workspace_dir !== task.workspaceDir || p.readOnly !== task.readOnly
    || p.input.conversation_id !== task.conversationId || p.model !== task.model || p.effort !== task.effort
    || p.autoApprove !== task.autoApprove || p.cliMode !== task.cliMode || key(directory(launch.config)) !== key(path.dirname(file)))
    throw new Error('WORKER_BINDING_INVALID');
  retryIo(() => fs.unlinkSync(file + '.launch'));
  await runWorkerTask(file, task, launch, await getBackend(task.backend), true);
}

if (process.argv[1] && key(path.resolve(process.argv[1])) === key(fileURLToPath(import.meta.url))) {
  const token = process.env[BRIDGE_LAUNCH_TOKEN_ENV];
  deleteEnvKeys(process.env, [BRIDGE_LAUNCH_TOKEN_ENV, BRIDGE_JOB_TOKEN_ENV]);
  workerMain(process.argv[2], token).then(() => process.exit(0), () => process.exit(1));
}
