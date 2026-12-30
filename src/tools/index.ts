import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolRequestSchema, ErrorCode, McpError, type CallToolResult, type ServerNotification, type ServerRequest } from '@modelcontextprotocol/sdk/types.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import { z } from 'zod';
import { absolutePath, conversationIdPattern, effortName, modelName } from '../config.js';
import { clean } from '../shared/sanitize.js';
import { errorTask, isPublicError, normalizeModels, normalizeQuota, normalizeTaskResult, normalizeTasks,
  RESULT_SCHEMA_VERSION, StatusEnvelopeSchema, summarizeTask, TaskResultSchema } from '../protocol/result.js';
import { cancelTask, submitTask, taskStatus, waitTask, type TaskProgressListener } from '../tasks/index.js';
import { getBackend } from '../tasks/registry.js';
import type { BackendId, Config, StatusInput, TaskInput, ToolResult } from '../types.js';

type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,200}$/);
const conversationId = z.string().regex(conversationIdPattern);
const minutes = () => z.number().positive().max(1440).optional();
const common = {
  prompt: z.string().min(1).max(24000).refine(value => value.trim().length > 0, '任务不能为空'), workspace_dir: absolutePath,
  context: z.string().max(20000).optional(), model: modelName.optional(), effort: effortName.optional(), conversation_id: conversationId.optional(),
  async_mode: z.boolean().optional(), timeout_minutes: minutes(), execution_timeout_minutes: minutes(), debug_log: z.boolean().optional()
};
const statusBase = {
  task_id: id.optional(), workspace_dir: absolutePath.optional(),
  wait_for: z.enum(['terminal', 'progress', 'revision']).optional(), wait_ms: z.number().int().min(0).max(60000).optional(),
  after_revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional()
};
const waitArgs = { task_id: id, timeout_minutes: minutes(), view: z.enum(['summary', 'full']).optional() };

function invalid(error: string, backend?: BackendId): ToolResult { return { ...(backend ? { backend } : {}), status: 'FAILED', errorCode: 'INVALID_ARGUMENT', error }; }
function failed(error: unknown, backend?: BackendId): ToolResult { return { ...(backend ? { backend } : {}), status: 'FAILED', errorCode: 'TOOL_FAILED', error: clean(error instanceof Error ? error.message : '工具调用失败。') }; }
function taskResult(name: string, args: Record<string, unknown>, result: ToolResult): CallToolResult {
  const kind = name.endsWith('_status') && args.view === 'models' ? 'models'
    : name.endsWith('_status') && args.view === 'tasks' ? 'tasks' : name.endsWith('_status') && !args.task_id ? 'quota' : 'task';
  if (kind === 'quota') return envelope(kind, normalizeQuota(result), result.status !== 'SUCCESS' || !!result.errorCode);
  if (kind === 'models') return envelope(kind, normalizeModels(result), result.status !== 'SUCCESS' || !!result.errorCode);
  if (kind === 'tasks') return envelope(kind, normalizeTasks(result), result.status !== 'SUCCESS' || !!result.errorCode);
  const value = normalizeTaskResult(result, args.after_revision !== undefined && Number(result.revision) === args.after_revision);
  if (name.endsWith('_status') || name.endsWith('_wait')) {
    const summary = name.endsWith('_wait') ? args.view !== 'full' || result.summary === true : args.view === 'summary' || result.summary === true;
    return envelope('task', summary ? summarizeTask(value) : value, isPublicError(value));
  }
  return { isError: isPublicError(value), content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
}
function envelope(kind: 'task' | 'quota' | 'models' | 'tasks', data: unknown, isError: boolean): CallToolResult {
  const value = StatusEnvelopeSchema.parse({ schemaVersion: RESULT_SCHEMA_VERSION, kind, data });
  return { isError, content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
}
function progress(extra: Extra): TaskProgressListener | undefined {
  const token = extra._meta?.progressToken;
  if (token === undefined) return;
  let revision = -1, count = 0, pending = false;
  return (result, heartbeat = false) => {
    const next = typeof result.revision === 'number' ? result.revision : revision + 1;
    if (!heartbeat && next <= revision && result.status === 'RUNNING') return;
    revision = Math.max(revision, next);
    if (pending) return;
    pending = true;
    void extra.sendNotification({ method: 'notifications/progress', params: {
      progressToken: token, progress: ++count,
      message: [result.status, result.phase, result.taskId, result.errorCode, heartbeat ? 'heartbeat' : undefined].filter(Boolean).join(' · ').slice(0, 512)
    } }).catch(() => {}).finally(() => { pending = false; });
  };
}

async function statusCall(config: Config, target: BackendId, args: StatusInput, signal: AbortSignal, extra: Extra): Promise<ToolResult> {
  if (args.view === 'models' && target === 'agy') return invalid('antigravity_status 不支持 view=models。', target);
  if (args.view === 'tasks') {
    if (!args.workspace_dir || Object.keys(args).some(key => !['view', 'workspace_dir'].includes(key))) return invalid('view=tasks 只能搭配 workspace_dir。', target);
    return taskStatus(config, target, args, signal, progress(extra));
  }
  if (args.workspace_dir) return invalid('workspace_dir 必须配合 view=tasks。', target);
  if (args.view === 'models') {
    if (Object.keys(args).length !== 1) return invalid('view=models 不能与其他参数同用。', target);
    return { ...(await (await getBackend(target)).query(config, 'models', signal)), backend: target };
  }
  if (!args.task_id) {
    if (Object.keys(args).length) return invalid('查询额度请传空对象，查询任务需要 task_id。', target);
    return { ...(await (await getBackend(target)).query(config, 'quota', signal)), backend: target };
  }
  if (args.after_revision !== undefined && args.wait_for && args.wait_for !== 'revision') return invalid('after_revision 仅可用于按 revision 等待。', target);
  if (args.wait_for === 'revision' && args.after_revision === undefined) return invalid('按 revision 等待需要 after_revision。', target);
  if (args.wait_ms && !args.wait_for && args.after_revision === undefined) return invalid('等待时请指定 wait_for 或 after_revision。', target);
  return taskStatus(config, target, args, signal, progress(extra), value => { normalizeTaskResult(value); });
}

export function createServer(config: Config, target: BackendId, version: string,
  options: { disabledForRecursion?: boolean } = {}): McpServer {
  const server = new McpServer({ name: 'agy-codex-bridge', title: 'agy-codex-bridge', version }, { capabilities: { tools: {} } });
  if (options.disabledForRecursion) {
    server.server.setRequestHandler(CallToolRequestSchema, async () => {
      throw new McpError(ErrorCode.InvalidParams, 'RECURSION_BLOCKED: 当前处于受托子进程环境中，禁止递归委派。');
    });
    return server;
  }
  const calls = new Map<string, (args: Record<string, unknown>, extra: Extra) => Promise<CallToolResult>>();
  function register<S extends z.ZodRawShape>(name: string, description: string, shape: S,
    execute: (args: z.output<z.ZodObject<S>>, signal: AbortSignal, extra: Extra) => Promise<ToolResult>, annotations: Record<string, boolean>) {
    const schema = z.object(shape).strict();
    const invoke = async (args: Record<string, unknown>, extra: Extra): Promise<CallToolResult> => {
      const parsed = schema.safeParse(args);
      if (!parsed.success) return taskResult(name, args, invalid('参数无效：' + parsed.error.issues[0].message, target));
      try { return taskResult(name, args, await execute(parsed.data, extra.signal, extra)); }
      catch (error) { return taskResult(name, args, failed(error, target)); }
    };
    calls.set(name, invoke);
    server.registerTool(name, { description, inputSchema: schema, outputSchema: name.endsWith('_status') || name.endsWith('_wait') ? StatusEnvelopeSchema : TaskResultSchema,
      annotations }, (args, extra) => invoke(args, extra));
  }
  async function delegate(mode: 'ask' | 'code', input: TaskInput, signal: AbortSignal, extra: Extra): Promise<ToolResult> {
    if (input.async_mode && input.timeout_minutes !== undefined) return invalid('async_mode=true 时请省略 timeout_minutes。', target);
    return submitTask(config, target, mode, input, signal, progress(extra));
  }
  const askShape = target === 'codex' ? { ...common, read_only: z.literal(true).optional() } :
    { ...common, read_only: z.boolean().optional(), cli_mode: z.enum(['accept-edits', 'plan']).optional(), auto_approve: z.boolean().optional() };
  const codeShape = target === 'codex' ? { ...common, auto_approve: z.boolean().optional() } :
    { ...common, cli_mode: z.enum(['accept-edits', 'plan']).optional(), auto_approve: z.boolean().optional() };
  const statusShape = target === 'codex'
    ? { ...statusBase, view: z.enum(['full', 'summary', 'models', 'tasks']).optional() }
    : { ...statusBase, view: z.enum(['full', 'summary', 'tasks']).optional() };
  const prefix = target === 'codex' ? 'codex' : 'antigravity';
  register(prefix + '_ask', target === 'codex'
    ? '请本机 Codex 只读分析、问答或复核。RUNNING 时按 taskId 查询原任务。'
    : '请本机 Antigravity (agy) 分析、调研或复核；传 read_only=true 启用只读守卫与审计，支持 cli_mode=plan。',
    askShape, (args, signal, extra) => delegate('ask', args as unknown as TaskInput, signal, extra),
    { readOnlyHint: target === 'codex', destructiveHint: false, idempotentHint: true, openWorldHint: true });
  register(prefix + '_code', target === 'codex'
    ? '在授权范围内请本机 Codex 编码与测试。失败或取消保留改动，调用方须检查差异与测试。'
    : '在授权范围内请本机 Antigravity (agy) 编码与测试。失败或取消保留改动，调用方须验收。',
    codeShape, (args, signal, extra) => delegate('code', args as unknown as TaskInput, signal, extra),
    { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
  register(prefix + '_status', target === 'codex'
    ? '空参数查额度，view=models 查模型，view=tasks 加 workspace_dir 找回任务；按 task_id 默认 full 领取，summary 只读进度，支持 wait_for=terminal|progress|revision。'
    : '空参数查原生额度，view=tasks 加 workspace_dir 找回任务；按 task_id 默认 full 领取，summary 只读进度，支持 wait_for=terminal|progress|revision。',
    statusShape, (args, signal, extra) => statusCall(config, target, args as StatusInput, signal, extra),
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  if (target === 'codex') {
    register('codex_wait', '后台等待指定任务进入终态或出现错误码（默认 60 分钟、view=summary 不写已领取标记，不中断任务）。', waitArgs, (args, signal, extra) =>
      waitTask(config, target, args, signal, progress(extra), value => { normalizeTaskResult(value); }),
      { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  }
  register(prefix + '_cancel_task', '请求中断指定后台任务。', { task_id: id }, (args, signal, extra) =>
    cancelTask(config, target, args.task_id, signal, progress(extra), value => { normalizeTaskResult(value); }),
    { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
  server.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const args = request.params.arguments ?? {};
    if (request.params.task) return taskResult(request.params.name, args, invalid('请用 async_mode 提交后台任务。', target));
    const handler = calls.get(request.params.name);
    return handler ? handler(args, extra) : taskResult(request.params.name, args, errorTask('TOOL_NOT_FOUND', '工具不存在。', undefined, target));
  });
  return server;
}
