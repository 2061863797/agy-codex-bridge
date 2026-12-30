import test from 'node:test';
import assert from 'node:assert/strict';
import { ERROR_RULES, errorTask, isPublicError, normalizeModels, normalizeQuota, normalizeTaskResult,
  normalizeTasks, StatusEnvelopeSchema, summarizeTask, TaskResultSchema, TaskSummarySchema } from '../src/protocol/result.js';

const interrupted = {
  backend: 'agy', mode: 'ask', status: 'FAILED', errorCode: 'WORKER_INTERRUPTED', executionStarted: true,
  workspaceDir: 'D:\\项目\\带 空格', conversationId: 'session_1', readOnly: false, autoApprove: true, cliMode: 'plan'
};

test('S01 结算参数使用原值，普通 antigravity_ask 不推断只读', () => {
  const result = normalizeTaskResult({ ...interrupted, cliStatus: 'INTERRUPTED', cliPermissionMode: 'plan',
    usage: { input: 12 }, usageScope: 'session', upstreamDurationSeconds: 1.25, processExitCode: 3 });
  assert.equal(result.schemaVersion, 3);
  assert.equal(result.status, 'ERROR');
  assert.equal(result.readOnly, false);
  assert.equal(result.autoApprove, true);
  assert.equal(result.cliMode, 'plan');
  assert.equal(result.cliPermissionMode, 'plan');
  assert.equal(result.cliStatus, 'INTERRUPTED');
  assert.equal(result.processExitCode, 3);
  assert.equal(result.usageScope, 'session');
  assert.equal(result.upstreamDurationSeconds, 1.25);
  assert.equal(result.failureStage, 'RESULT');
  assert.equal(result.managedProcess, 'EXITED');
  const bare = normalizeTaskResult({ mode: 'ask', status: 'RUNNING' });
  assert.equal(bare.readOnly, false);
  assert.equal(bare.cliMode, null);
  assert.equal(bare.cliPermissionMode, null);
  assert.ok(TaskResultSchema.safeParse(result).success);
});

test('S02 双端四个工具续接时保留原目录、模式和会话，拒绝猜测工具', () => {
  for (const backend of ['codex', 'agy']) for (const mode of ['ask', 'code']) {
    const readOnly = backend === 'codex' && mode === 'ask';
    const { resumeExample } = normalizeTaskResult({ ...interrupted, backend, mode, readOnly });
    assert.ok(resumeExample?.includes((backend === 'codex' ? 'codex_' : 'antigravity_') + mode));
    const args = JSON.parse(resumeExample!.slice(resumeExample!.indexOf('{')));
    assert.equal(args.conversation_id, interrupted.conversationId);
    assert.equal(args.workspace_dir, interrupted.workspaceDir);
    assert.equal(args.read_only, mode === 'ask' ? readOnly : undefined);
    assert.equal(args.cli_mode, backend === 'agy' ? 'plan' : undefined);
    assert.equal(args.auto_approve, mode === 'code' ? true : undefined);
  }
  for (const change of [{ executionStarted: false }, { managedProcess: 'UNKNOWN' }, { managedProcess: 'ALIVE' },
    { status: 'RUNNING' }, { status: 'SUCCESS' }, { resumeAvailable: false }, { backend: undefined },
    { mode: undefined }, { conversationId: '../bad' }])
    assert.equal(normalizeTaskResult({ ...interrupted, ...change }).resumeExample, null);
});

test('S03 错误规则覆盖两端，敏感失败禁止续接', () => {
  for (const [errorCode, stage] of Object.entries({
    AGY_VERSION_UNSUPPORTED: 'PREPARING', AGY_VERSION_UNREADABLE: 'PREPARING', RECURSION_BLOCKED: 'PREPARING',
    CLI_CONTENT_FILTERED: 'RESULT', READONLY_VIOLATION: 'RESULT', READONLY_GUARD_UNAVAILABLE: 'PREPARING',
    TURN_START_UNCONFIRMED: 'RESULT', PROCESS_TERMINATION_UNCONFIRMED: 'STOPPING', PERMISSION_BLOCKED: 'CLI',
    INTERRUPT_UNCONFIRMED: 'STOPPING', WORKSPACE_BUSY: 'PREPARING', TASK_RECORD_INVALID: 'QUERY',
    APPROVAL_MISMATCH: 'PREPARING', SANDBOX_MISMATCH: 'PREPARING', TOOLS_NOT_ISOLATED: 'PREPARING'
  })) {
    assert.ok(ERROR_RULES.has(errorCode), errorCode);
    const task = normalizeTaskResult({ ...interrupted, errorCode });
    assert.equal(task.failureStage, stage, errorCode);
    assert.equal(task.resumeExample, null, errorCode);
    assert.ok(task.nextAction);
    assert.ok(isPublicError(task));
  }
  const aborted = normalizeTaskResult({ ...interrupted, errorCode: 'CLI_BACKGROUND_ABORTED' });
  assert.equal(aborted.failureStage, 'CLI');
  assert.match(aborted.nextAction!, /前台/);
  assert.ok(aborted.resumeExample);
  assert.equal(errorTask('TASK_NOT_FOUND', 'missing').failureStage, 'QUERY');
  assert.equal(normalizeTaskResult({ ...interrupted, failureStage: 'CODEX' }).failureStage, 'CLI');
});

test('S04 摘要和完整结果遵守 v3，限长脱敏并剔除内部凭据及正文', () => {
  const task = normalizeTaskResult({ ...interrupted, pid: 1, token: 'internal', armed: true, jobToken: 'internal',
    startedAt: 1000, finishedAt: 3500, response: '正文', partialResponse: 'a'.repeat(9000),
    error: 'password=private', stderrTail: 'api_key=private', revision: 7,
    progress: { files: 2, commands: 3, latestText: 'x'.repeat(5000), lastActivity: { command: 'Bearer private' } } }, true);
  assert.equal(task.elapsedSeconds, 2.5);
  assert.equal(task.partialResponse?.length, 8000);
  assert.equal(task.latestText.length, 4000);
  assert.doesNotMatch(JSON.stringify(task), /private|internal/);
  assert.equal(task.progress.filesChanged, 2);
  assert.equal(task.progress.commandsRun, 3);
  const summary = summarizeTask(task);
  assert.ok(TaskSummarySchema.safeParse(summary).success);
  assert.ok(summary.unchanged);
  assert.equal(summary.schemaVersion, 3);
  assert.equal(summary.revision, 7);
  for (const key of ['partialResponse', 'response', 'stderrTail', 'usage', 'latestText', 'rawLog']) assert.ok(!(key in summary));
  assert.equal(normalizeTaskResult({ status: 'SUCCESS', partialResponse: 'partial' }).partialResponse, null);
});

test('S05 运行中活动、停止状态、异常时间与计数归一化', () => {
  const running = { ...interrupted, errorCode: undefined, status: 'RUNNING', recentTools: Array.from({ length: 8 },
    (_, index) => ({ stepId: String(index), tool: 'tool' + index, state: 'ACTIVE' })),
    startedAt: 1e30, revision: -5, progress: { files: -1, commandsRun: 3.9 } };
  const result = normalizeTaskResult(running);
  assert.equal(result.startedAt, null);
  assert.equal(result.revision, 0);
  assert.equal(result.progress.commandsRun, 3);
  assert.equal(result.progress.filesChanged, 0);
  assert.equal(result.recentTools.length, 5);
  assert.equal(result.activeTool, 'tool7');
  assert.equal(result.currentPhase, 'ANALYZING');
  const stopping = normalizeTaskResult({ ...running, phase: 'STOPPING', errorCode: 'PROCESS_TERMINATION_UNCONFIRMED' });
  assert.equal(stopping.activeTool, null);
  assert.equal(stopping.managedProcess, 'UNKNOWN');
  assert.equal(stopping.executionStatus, 'STOPPING');
  assert.equal(stopping.failureStage, 'STOPPING');
});

test('S06 配额兼容 Codex 多额度和 agy 原生分组，模型和任务列表按类型约束', () => {
  const quota = normalizeQuota({ status: 'SUCCESS', data: {
    ordinaryUsageAllowed: false, rateLimits: { limitId: 'abc', primary: { usedPercent: 99, resetsAt: 1700000000 } },
    rateLimitsByLimitId: { abc: { primary: null, secondary: { usedPercent: 7 } }, extra: { rateLimitReachedType: 'daily' } }
  } });
  assert.equal(quota.groups.length, 2);
  assert.equal(quota.groups[0].buckets[0].remaining_fraction, .01);
  assert.equal(quota.groups[0].buckets[0].reset_time, '2023-11-14T22:13:20.000Z');
  assert.ok(quota.warnings.length >= 3);
  const native = normalizeQuota({ status: 'SUCCESS', warnings: ['password=private'], groups: [
    { name: 'agy', buckets: [{ name: 'g', id: 'g', window: 'day', remaining_amount: 4 }] }
  ] });
  assert.equal(native.groups[0].buckets[0].remaining_amount, 4);
  assert.doesNotMatch(native.warnings[0], /private/);
  const models = normalizeModels({ status: 'SUCCESS', data: { models: Array(260).fill({ id: 'test' }) } });
  const tasks = normalizeTasks({ status: 'SUCCESS', tasks: Array(102).fill({ ...interrupted, pid: 123, token: 'private' }) });
  assert.equal((models.models as unknown[]).length, 256);
  assert.equal((tasks.tasks as unknown[]).length, 100);
  assert.doesNotMatch(JSON.stringify(tasks), /private/);
  for (const [kind, data] of Object.entries({ quota, models, tasks, task: normalizeTaskResult(interrupted) }))
    assert.ok(StatusEnvelopeSchema.safeParse({ schemaVersion: 3, kind, data }).success);
  assert.ok(!StatusEnvelopeSchema.safeParse({ schemaVersion: 3, kind: 'quota', data: tasks }).success);
});

test('S07 usage 递归脱敏敏感键与凭据字符串，并限制整体体积不超过 4096 字节', () => {
  const redacted = normalizeTaskResult({
    ...interrupted,
    usage: {
      input_tokens: 120, output_tokens: 45, accessToken: 'eyJsecret', token: 'raw_tok_1',
      nested: { password: 'pw1', note: 'Authorization: Bearer tok_secret_123; secret=my_sec_9' }
    }
  });
  assert.equal(redacted.usage?.input_tokens, 120);
  assert.equal(redacted.usage?.accessToken, '[已隐藏]');
  assert.equal(redacted.usage?.token, '[已隐藏]');
  assert.doesNotMatch(JSON.stringify(redacted.usage), /eyJsecret|raw_tok_1|pw1|tok_secret_123|my_sec_9/);
  const huge: Record<string, unknown> = { input_tokens: 99 };
  for (let i = 0; i < 30; i++) huge['k' + i] = 'x'.repeat(300);
  const capped = normalizeTaskResult({ ...interrupted, usage: huge });
  assert.ok(Buffer.byteLength(JSON.stringify(capped.usage), 'utf8') <= 4096);
  assert.equal(capped.usage?.input_tokens, 99);
  assert.equal(capped.usage?.truncated, true);
  for (const n of [1010, 1020, 1030, 1040, 1050]) {
    const boundary: Record<string, unknown> = { extra: 'x'.repeat(200) };
    for (let i = 0; i < 4; i++) boundary['k' + i + 'x'.repeat(n)] = i;
    const bounded = normalizeTaskResult({ ...interrupted, usage: boundary });
    assert.ok(Buffer.byteLength(JSON.stringify(bounded.usage), 'utf8') <= 4096, `n=${n}`);
  }
});

test('S08 原生 quota bucket 忽略上游扩展字段并脱敏文本；超长 response 保留开头且不脱敏代码正文', () => {
  const q = normalizeQuota({
    status: 'SUCCESS',
    groups: [{
      name: 'Gemini Models',
      buckets: [{
        id: 'b1', name: 'Five Hour', window: '5h', description: 'Authorization: Bearer sec_123',
        remaining_fraction: 0.5, reset_time: '2027-01-01T01:55:37Z', extra_future_field: true
      }]
    }]
  });
  assert.equal(q.groups[0].buckets[0].reset_time, '2027-01-01T01:55:37.000Z');
  assert.doesNotMatch(q.groups[0].buckets[0].description ?? '', /sec_123/);
  assert.ok(!('extra_future_field' in q.groups[0].buckets[0]));

  const hugeResp = 'HEADER: Authorization: Bearer demo_example\n' + 'a'.repeat(600_000);
  const res = normalizeTaskResult({ status: 'SUCCESS', response: hugeResp });
  assert.equal(res.response.length, 524_288);
  assert.ok(res.response.startsWith('HEADER: Authorization: Bearer demo_example\n'));
  assert.ok(res.response.endsWith('\n[响应过长已截断]'));
});
