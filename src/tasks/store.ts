import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { absolutePath, conversationIdPattern, effortName, modelName } from '../config.js';
import { MAX_RESPONSE_CHARS, obj } from '../shared/sanitize.js';
import { identityState, requireSelfIdentity } from './identity.js';
import type { BackendId, Config, PreparedTask, SessionRecord } from '../types.js';

const backend = z.enum(['codex', 'agy']);
const token = z.string().uuid();
const pid = z.number().int().positive().max(0x7fffffff);
const time = z.number().int().safe().nonnegative();
const owner = z.object({ token, pid, createdAt: z.string().regex(/^\d{1,30}$/).optional() });
const settings = { model: modelName.optional(), effort: effortName.optional() };
const conversationId = z.string().regex(conversationIdPattern);
const session = z.object({ backend, conversationId, workspaceDir: absolutePath, ...settings }).strict();
export const taskIdPattern = /^task_[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export const MAX_COMPLETED_TASKS = 100;
export const TASK_ARTIFACTS = [
  '.launch', '.armed', '.arming', '.stopping', '.drain', '.drained', '.partial.md', '.guard.log', '.log',
  '.workspace', '.json', '.cancel', '.collected', '.job-error', '.outcome', '.recovered', '.stopped', '.pruning'
] as const;
export const POSIX_SYSTEM_DIRECTORIES = ['/etc', '/usr', '/bin', '/sbin', '/lib', '/var', '/System', '/Library', '/private', '/Applications'] as const;
const activity = z.object({
  tool: z.string().max(128).optional(), file: z.string().max(2048).optional(), command: z.string().max(512).optional()
}).strict();
const progress = z.object({
  files: z.number().int().nonnegative(), commands: z.number().int().nonnegative(),
  filesRead: z.number().int().nonnegative().optional(), filesChanged: z.number().int().nonnegative().optional(),
  commandsRun: z.number().int().nonnegative().optional(), toolCalls: z.number().int().nonnegative().optional(),
  responseChars: z.number().int().nonnegative().optional(), latestText: z.string().max(4000).optional(),
  progressRevision: z.number().int().nonnegative().optional(), lastOutputAt: z.number().int().optional(),
  lastProgressAt: z.number().int().optional(), lastActivity: activity.optional(),
  recentTools: z.array(z.object({ stepId: z.string().max(256), stepIndex: z.number().int().nonnegative().optional(),
    tool: z.string().max(128).optional(), file: z.string().max(2048).optional(), command: z.string().max(512).optional(),
    state: z.enum(['ACTIVE', 'DONE']), success: z.boolean().optional() }).strict()).max(5).optional()
}).strict();
const text = z.string().optional();
const resultFields = {
  ...settings, cliMode: z.string().max(128).optional(), cliStatus: text, cliPermissionMode: text,
  conversationId: conversationId.optional(), executionStarted: z.boolean(), executionStatus: text,
  response: z.string().max(MAX_RESPONSE_CHARS).optional(), partialResponse: text, partialOutputPath: text, stderrTail: text, cliError: text,
  error: text, errorCode: text, errorMessage: text, exitReason: text,
  failureStage: z.enum(['INPUT', 'PREPARING', 'CLI', 'RESULT', 'STOPPING', 'QUERY']).optional(),
  processExitCode: z.number().int().nullable().optional(), usage: z.record(z.unknown()).optional(),
  usageScope: z.enum(['session', 'unknown']).optional(), upstreamDurationSeconds: z.number().finite().nonnegative().optional(),
  rawLog: z.object({ path: absolutePath, maxBytes: time, writtenBytes: time, truncated: z.boolean() }).optional(),
  workspaceChanged: z.boolean().optional(), workspaceChangeSummary: z.array(z.string()).max(20).optional(),
  managedProcess: z.enum(['NOT_STARTED', 'ALIVE', 'EXITED', 'UNKNOWN']).optional(),
  lastObservedAt: time.optional(), lastOutputAt: time.optional(), lastProgressAt: time.optional(),
  phase: z.string(), progress
};
export const TerminalSnapshotSchema = z.object({
  ...resultFields, status: z.enum(['SUCCESS', 'FAILED', 'CANCELLED', 'TIMEOUT']), finishedAt: time
});
export type TerminalSnapshot = z.infer<typeof TerminalSnapshotSchema>;
// 恢复时只从旧正文保留身份和准入参数，终态中已清空的字段不能从旧进度复活。
export const taskMetadata = owner.extend({
  backend, taskId: z.string().regex(taskIdPattern), mode: z.enum(['ask', 'code']),
  workspaceDir: absolutePath, autoApprove: z.boolean(), readOnly: z.boolean(), armed: z.boolean(),
  jobToken: token.optional(), cliPid: pid.optional(), cliStartTime: owner.shape.createdAt,
  startedAt: time, deadline: time.optional(), revision: time
});
const record = taskMetadata.extend({
  ...resultFields, finishedAt: time.optional(),
  status: z.enum(['RUNNING', ...TerminalSnapshotSchema.shape.status.options])
}).strict();
const binding = record.pick({ backend: true, token: true, taskId: true, workspaceDir: true });
export type Task = z.infer<typeof record>;
export interface Launch { backend: BackendId; token: string; config: Config; prepared: PreparedTask }
export const OutcomeSchema = z.discriminatedUnion('kind', [
  z.object({ token, kind: z.literal('violation-observed'), observedAt: time,
    errorCode: z.literal('READONLY_VIOLATION'), errorMessage: z.string() }).strict(),
  z.object({ token, kind: z.literal('final'), result: TerminalSnapshotSchema.strict() }).strict()
]);
const recovery = z.object({ token, revision: time, result: TerminalSnapshotSchema.strict() }).strict();

export class TaskError extends Error {
  constructor(readonly code: string, message: string, options?: ErrorOptions) { super(message, options); }
}

export function stripExtendedPrefix(p: string): string {
  if (process.platform === 'win32') {
    if (p.startsWith('\\\\?\\UNC\\')) return '\\\\' + p.slice(8);
    return p.replace(/^\\\\\?\\/, '');
  }
  return p;
}

function realOrResolve(value: string): string {
  const full = path.resolve(value);
  try { return stripExtendedPrefix(fs.realpathSync.native(full)); }
  catch { return stripExtendedPrefix(full); }
}

export function validateWorkspaceSafety(dirPath: string): { safe: boolean; reason?: string } {
  const normalized = realOrResolve(dirPath);
  const parsed = path.parse(normalized);

  if (normalized === parsed.root || normalized === parsed.root.slice(0, -1)) {
    return { safe: false, reason: `禁止在磁盘或系统根目录（${normalized}）中执行任务。` };
  }

  const same = (left: string, right: string) =>
    process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
  const home = realOrResolve(os.homedir());
  if (same(normalized, home)) {
    return { safe: false, reason: `禁止直接在用户主目录（${normalized}）中执行任务，请选择项目子目录。` };
  }

  if (process.platform !== 'win32') {
    const darwin = process.platform === 'darwin';
    const project = darwin && /^\/private\/tmp\/[^/]+(?=\/|$)/.exec(normalized)?.[0];
    if (project) {
      try {
        const stat = fs.lstatSync(project);
        if (stat.isDirectory() && stat.uid === process.getuid?.() && !(stat.mode & 0o002)) return { safe: true };
      } catch { return { safe: false, reason: '无法核验临时项目目录的归属和权限。' }; }
    }
    const dirs = darwin ? [...POSIX_SYSTEM_DIRECTORIES, '/opt/homebrew'] : POSIX_SYSTEM_DIRECTORIES;
    const target = darwin ? normalized.toLowerCase() : normalized;
    const blocked = dirs.find(dir => {
      const root = darwin ? dir.toLowerCase() : dir;
      return target === root || target.startsWith(root + '/');
    });
    if (blocked) {
      return { safe: false, reason: `目标目录（${normalized}）位于系统目录 ${blocked} 内，禁止执行任务。` };
    }
  } else {
    const lower = normalized.toLowerCase();
    const sysDirs = [
      process.env.WINDIR || process.env.SYSTEMROOT || 'C:\\Windows',
      process.env.ProgramFiles || 'C:\\Program Files',
      process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
    ];
    for (const sysDir of sysDirs) {
      const target = realOrResolve(sysDir).toLowerCase();
      if (lower === target || lower.startsWith(target + '\\') || lower.startsWith(target + '/')) {
        return { safe: false, reason: `目标目录（${normalized}）位于 Windows 系统目录或 Program Files 内，禁止执行任务。` };
      }
    }
  }

  return { safe: true };
}

export function workspace(dir: string): string {
  let resolved: string | undefined;
  try {
    if (absolutePath.safeParse(dir).success && fs.statSync(dir).isDirectory()) {
      resolved = stripExtendedPrefix(fs.realpathSync.native(dir));
    }
  } catch { /* 统一报告无效目录，不返回系统调用参数。 */ }
  if (!resolved) throw new TaskError('INVALID_ARGUMENT', 'workspace_dir 必须是已存在且可访问的绝对目录。');
  const safety = validateWorkspaceSafety(resolved);
  if (!safety.safe) throw new TaskError('INVALID_WORKSPACE', safety.reason ?? '禁止在该系统或根目录中执行任务。');
  return resolved;
}

export function key(dir: string): string {
  return process.platform === 'win32' ? dir.toLowerCase() : dir;
}
// APFS 可能通过不同的大小写或 Unicode 形式访问同一目录。只用于准入，不能放宽会话路径绑定。
function containsDirectory(root: string, candidate: string): boolean {
  try {
    const id = fs.statSync(root, { bigint: true });
    for (;;) {
      const current = fs.statSync(candidate, { bigint: true });
      if (current.dev === id.dev && current.ino === id.ino) return true;
      const parent = path.dirname(candidate);
      if (parent === candidate) return false;
      candidate = parent;
    }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw e;
  }
}
export function overlaps(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  const left = key(a), right = key(b);
  return left === right || left.startsWith(path.join(right, path.sep)) || right.startsWith(path.join(left, path.sep))
    || platform === 'darwin' && (containsDirectory(a, b) || containsDirectory(b, a));
}

function checkPrivateDir(target: string, stat: fs.Stats, platform: NodeJS.Platform, label: string): void {
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new TaskError('STATE_DIR_UNAVAILABLE', label + '不能是符号链接或非目录：' + target);
  if (platform !== 'win32' && (stat.mode & 0o777) !== 0o700)
    throw new TaskError('STATE_DIR_UNAVAILABLE', label + '权限必须为 0700，仅允许当前用户访问。');
}

function statePath(stateDir: string, platform: NodeJS.Platform): string {
  if (!absolutePath.safeParse(stateDir).success) throw new TaskError('INVALID_CONFIG', '状态目录必须为绝对路径。');
  const requested = stripExtendedPrefix(path.resolve(stateDir));
  if (platform === 'win32' && requested.startsWith('\\\\')) throw new TaskError('STATE_HARDLINK_UNAVAILABLE', '状态目录不支持 Windows 网络路径（UNC）。');
  const alias = platform === 'darwin' && /^\/(?:tmp|var)(?=\/|$)/.exec(requested)?.[0];
  if (!alias || !fs.lstatSync(alias).isSymbolicLink()) return requested;
  const link = fs.readlinkSync(alias);
  if (link !== 'private' + alias && link !== '/private' + alias)
    throw new TaskError('STATE_DIR_UNAVAILABLE', '系统目录别名指向异常：' + alias);
  return '/private' + requested;
}

export function checkStatePath(stateDir: string, platform: NodeJS.Platform = process.platform): string {
  const requested = statePath(stateDir, platform);
  let current = requested, deepest: string | undefined;
  for (;;) {
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (stat) {
      if (current === requested) checkPrivateDir(current, stat, platform, '状态目录');
      else if (stat.isSymbolicLink() || !stat.isDirectory())
        throw new TaskError('STATE_DIR_UNAVAILABLE', '状态目录路径不能包含符号链接或非目录：' + current);
      deepest ??= current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  if (!deepest) throw new TaskError('STATE_DIR_UNAVAILABLE', '状态目录根路径不存在：' + requested);
  const resolved = stripExtendedPrefix(fs.realpathSync.native(deepest));
  if (platform === 'win32' && resolved.startsWith('\\\\')) throw new TaskError('STATE_HARDLINK_UNAVAILABLE', '状态目录不支持 Windows 网络路径（UNC）。');
  return resolved;
}

export function checkJobsDir(stateDir: string, platform: NodeJS.Platform = process.platform): string {
  const parent = statePath(stateDir, platform), dir = path.join(parent, 'jobs-v1');
  checkStatePath(parent, platform);
  const existing = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (existing) checkPrivateDir(dir, existing, platform, '任务目录');
  return dir;
}

export function directory(config: Config, platform: NodeJS.Platform = process.platform): string {
  const dir = checkJobsDir(config.stateDir, platform), stateDir = path.dirname(dir);
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })) {
    checkStatePath(stateDir, platform);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const verifiedParent = checkStatePath(stateDir, platform);
  checkPrivateDir(dir, fs.lstatSync(dir), platform, '任务目录');
  const resolved = stripExtendedPrefix(fs.realpathSync.native(dir));
  if (key(resolved) !== key(path.join(verifiedParent, 'jobs-v1'))) throw new TaskError('STATE_DIR_UNAVAILABLE', '状态目录路径发生变化。');
  if (platform === 'win32' && resolved.startsWith('\\\\')) throw new TaskError('STATE_HARDLINK_UNAVAILABLE', '状态目录不支持 Windows 网络路径（UNC）。');
  return resolved;
}

const TRANSIENT_FS = new Set(['EPERM', 'EBUSY', 'EACCES']);
const HARDLINK_ERROR_CODES = new Set(['EXDEV', 'ENOTSUP', 'ENOSYS', 'EMLINK']);

export function retryIo<T>(action: () => T): T {
  for (let attempt = 0; ; attempt++) {
    try { return action(); }
    catch (e) {
      if (attempt >= 4 || !TRANSIENT_FS.has((e as NodeJS.ErrnoException)?.code ?? '')) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

export function read(file: string): unknown {
  const stat = fs.lstatSync(file);
  if (!stat.isFile()) throw new TaskError('TASK_RECORD_INVALID', '记录必须是普通文件。');
  return JSON.parse(retryIo(() => fs.readFileSync(file, 'utf8')));
}

export const absent = (e: unknown) => (e as NodeJS.ErrnoException)?.code === 'ENOENT';

// 独占发布用于首条记录和互斥标记，后续更新只由该任务的 worker 原子替换。
export function write(file: string, value: unknown, exclusive = false): boolean {
  return publish(file, JSON.stringify(value), exclusive);
}

export function publish(file: string, value: string, exclusive = true): boolean {
  const temp = file + '.' + randomUUID() + '.tmp';
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, value); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    if (exclusive) {
      try { fs.linkSync(temp, file); }
      catch (e) {
        const code = (e as NodeJS.ErrnoException).code ?? '';
        if (code === 'EEXIST') return false;
        if (HARDLINK_ERROR_CODES.has(code) || (code !== 'EACCES' && code !== 'ENOENT')) {
          throw new TaskError('STATE_HARDLINK_UNAVAILABLE', '状态目录不支持原子硬链接：' + path.dirname(file));
        }
        throw e;
      }
    } else retryIo(() => fs.renameSync(temp, file));
    return true;
  } finally {
    // 非递归 rmSync 不保证应用重试参数，单文件清理仍用 retryIo。
    retryIo(() => fs.rmSync(temp, { force: true, maxRetries: 4, retryDelay: 10 }));
  }
}

export function readTask(file: string): Task | undefined {
  try {
    const data = record.parse(read(file + '.json'));
    if (data.taskId === path.basename(file) && (data.finishedAt === undefined) === (data.status === 'RUNNING')
      && data.jobToken !== data.token) return data;
  } catch (e) { if (absent(e)) return; }
  throw new TaskError('TASK_RECORD_INVALID', '任务记录异常，保留现场，核查后再提交。');
}

// 单独登记目录，让无关工作区不用读取历史输出。此记录仅由提交方在启动时发布一次。
export function bindingFor(file: string, suffix: '.workspace' | '.pruning' = '.workspace') {
  try {
    const descriptor = binding.parse(read(file + suffix));
    if (descriptor.taskId === path.basename(file)) return descriptor;
  } catch (e) { if (absent(e)) return; }
  throw new TaskError('WORKSPACE_RECORD_INVALID', '无法核验任务所属的工作区，请检查目录登记文件。');
}

export function save(file: string, task: Task): void {
  const next = record.parse({ ...task, revision: task.revision + 1 });
  write(file + '.json', next);
  task.revision = next.revision;
}

// 两端使用同一严格 JSON 子集，仅接受两个字段、任意次序和 JSON 空白。拒绝重复键或嵌套伪造。
const ws = '[ \\t\\r\\n]*', sep = ws + ':' + ws;
const tag = '"token"' + sep + '"[0-9a-fA-F-]{36}"', stamp = '"time"' + sep + '(?:0|[1-9][0-9]{0,15})';
const comma = ws + ',' + ws;
export const CANCEL_PATTERN = '^' + ws + '\\{' + ws + '(?:' + tag + comma + stamp + '|' + stamp + comma + tag + ')' + ws + '\\}' + ws + '$';
const cancel = new RegExp(CANCEL_PATTERN);
export function stopReason(file: string, task: Task, at = Date.now()): 'CANCELLED' | 'TIMEOUT' | undefined {
  try {
    const stat = fs.lstatSync(file + '.cancel', { throwIfNoEntry: false });
    if (stat?.isFile() && stat.size <= 4096) {
      const raw = fs.readFileSync(file + '.cancel', 'utf8');
      if (cancel.test(raw)) {
        const request: { token: string; time: number } = JSON.parse(raw);
        if (request.token === task.token && Number.isSafeInteger(request.time)
          && request.time >= task.startedAt && request.time <= at)
          return task.deadline !== undefined && request.time >= task.deadline ? 'TIMEOUT' : 'CANCELLED';
      }
    }
  } catch (e) { if (!absent(e)) throw new TaskError('TASK_RECORD_INVALID', '无法读取取消标记。'); }
  if (task.deadline !== undefined && at >= task.deadline) return 'TIMEOUT';
}

export function hasToken(target: string, expected: string): boolean {
  try {
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    return !!stat?.isFile() && stat.nlink === 1 && stat.size === expected.length && fs.readFileSync(target, 'utf8') === expected;
  } catch (e) { if (absent(e)) return false; throw e; }
}

export function isCollected(file: string, expected: string): boolean {
  try {
    const stat = fs.lstatSync(file + '.collected', { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > 256) return false;
    return obj(JSON.parse(retryIo(() => fs.readFileSync(file + '.collected', 'utf8')))).token === expected;
  } catch { return false; }
}

export function readOutcome(file: string, expected: string) {
  try {
    const value = OutcomeSchema.parse(read(file + '.outcome'));
    if (value.token === expected) return value;
  } catch (e) { if (absent(e)) return; }
  throw new TaskError('TASK_RECORD_INVALID', '结算凭据损坏或身份不匹配。');
}

export function violation(message: string) {
  return { status: 'FAILED', phase: 'FAILED', errorCode: 'READONLY_VIOLATION', error: message,
    errorMessage: message, failureStage: 'RESULT', executionStatus: 'READONLY_VIOLATION' } as const;
}

// 查询可能晚于历史清理完成。只撤回本次独占创建、且已无正文的标记。
export function writeTaskMarker(file: string, suffix: '.collected' | '.recovered', value: unknown): void {
  const marker = file + suffix;
  if (write(marker, value, true) && !fs.lstatSync(file + '.json', { throwIfNoEntry: false })) {
    retryIo(() => fs.rmSync(marker, { force: true, maxRetries: 4, retryDelay: 10 }));
    throw new TaskError('TASK_RECORD_INVALID', '写入标记时任务正文已移除。');
  }
}

// 只在确认退出后恢复，首位观察者锁定同一 revision 的结果，其他观察者重读获胜者。
export function recoverExit(file: string, task: Task, receipt = true): TerminalSnapshot {
  const marker = file + '.recovered';
  if (!fs.lstatSync(marker, { throwIfNoEntry: false })) {
    const fresh = readTask(file);
    if (!fresh || fresh.token !== task.token || fresh.backend !== task.backend || fresh.revision !== task.revision)
      throw new TaskError('TASK_RECORD_INVALID', '恢复前任务版本已经改变。');
    const outcome = readOutcome(file, task.token);
    const stamp = receipt ? fs.lstatSync(file + '.stopped', { throwIfNoEntry: false }) : undefined;
    if (receipt && (!stamp?.isFile() || !hasToken(file + '.stopped', task.token)))
      throw new TaskError('TASK_RECORD_INVALID', '退出凭据无效。');
    const finishedAt = stamp ? Math.trunc(stamp.mtimeMs) : Date.now();
    const status = (!outcome && stopReason(file, task, finishedAt)) || 'FAILED';
    const errorCode = status === 'FAILED' ? 'WORKER_INTERRUPTED' : status;
    const fallback = { status, phase: status, errorCode, executionStatus: errorCode,
      error: '执行进程已退出，未收到完整结果，请检查保留的文件与阶段性输出。' };
    const result = outcome?.kind === 'final' ? outcome.result : TerminalSnapshotSchema.parse({
      ...fresh, finishedAt, lastObservedAt: finishedAt, managedProcess: 'EXITED',
      ...(outcome ? violation(outcome.errorMessage) : fallback)
    });
    writeTaskMarker(file, '.recovered', { token: task.token, revision: task.revision, result });
  }
  try {
    const saved = recovery.parse(read(marker));
    if (saved.token === task.token && saved.revision === task.revision) return saved.result;
  } catch (e) { throw new TaskError('TASK_RECORD_INVALID', '无法读取恢复凭据。', { cause: e }); }
  throw new TaskError('TASK_RECORD_INVALID', '恢复凭据与任务版本不匹配。');
}

// 锁只覆盖创建记录和会话登记。崩溃恢复需先确认原进程已退出，不能按锁龄强行删除。
export function coordinate<T>(dir: string, action: () => T, depth = 0): T {
  const lock = path.join(dir, 'guard' + '.recovery'.repeat(depth));
  const self = { token: randomUUID(), pid: process.pid, createdAt: requireSelfIdentity() };
  for (let n = 0; n < 80; n++) {
    if (write(lock, self, true)) {
      try { return action(); }
      finally { if (owner.parse(read(lock)).token === self.token) retryIo(() => fs.unlinkSync(lock)); }
    }
    if (n % 10 === 5 && depth < 2) {
      try {
        const previous = owner.parse(read(lock));
        if (identityState(previous.pid, previous.createdAt, undefined, true) === 'EXITED') {
          coordinate(dir, () => {
            if (owner.parse(read(lock)).token === previous.token) retryIo(() => fs.unlinkSync(lock));
          }, depth + 1);
        }
      } catch (e) { if (!absent(e)) throw e; }
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  throw new TaskError('LEASE_COORDINATION_BUSY', '其他进程正在登记任务，请稍后再试。');
}

export const sessionFile = (dir: string, backend: BackendId, id: string) =>
  path.join(dir, 'session-' + createHash('sha256').update(backend + '\0' + id).digest('hex') + '.json');

export function lookup(dir: string, backend: BackendId, id: string, cwd: string): SessionRecord {
  if (!conversationId.safeParse(id).success) throw new TaskError('INVALID_ARGUMENT', '会话 ID 格式无效。');
  try {
    const data = session.parse(read(sessionFile(dir, backend, id)));
    if (data.backend !== backend || data.conversationId !== id) throw new Error('Invalid session');
    if (key(data.workspaceDir) !== key(cwd)) throw new TaskError('CONVERSATION_WORKSPACE_MISMATCH', '请在会话原目录续接。');
    return data;
  } catch (e) {
    if (e instanceof TaskError && e.code === 'CONVERSATION_WORKSPACE_MISMATCH') throw e;
    if (absent(e)) throw new TaskError('CONVERSATION_UNKNOWN', '未找到本服务登记的会话。');
    throw new TaskError('CONVERSATION_RECORD_INVALID', '无法核验原会话记录。');
  }
}

export function register(dir: string, task: Task, id: string, meta?: { model?: string; effort?: string }): void {
  if (task.conversationId && task.conversationId !== id) throw new TaskError('CONVERSATION_MISMATCH', '返回会话与原会话不同。');
  const { backend, workspaceDir } = task;
  const data = session.parse({ backend, workspaceDir, conversationId: id, model: meta?.model ?? task.model, effort: meta?.effort ?? task.effort });
  coordinate(dir, () => {
    const file = sessionFile(dir, backend, id);
    if (fs.lstatSync(file, { throwIfNoEntry: false })) lookup(dir, backend, id, workspaceDir);
    write(file, data);
  });
  task.conversationId = id;
}
