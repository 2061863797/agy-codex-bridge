import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { codexBackend } from '../src/backends/codex/index.js';
import { createMessageCollector } from '../src/backends/codex/message-collector.js';
import { findCodex, Rpc } from '../src/backends/codex/rpc.js';
import { createToolTracker } from '../src/backends/codex/tool-tracker.js';
import { BRIDGE_CHILD_ENV, LEGACY_CODEX_CHILD_ENV } from '../src/shared/env.js';
import type { ChildExitReport, Config, ExecutionContext, Progress } from '../src/types.js';

const fixture = fileURLToPath(new URL('./fixtures/mock-codex.mjs', import.meta.url));
function setup(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'acb-codex-'))), cwd = path.join(root, 'workspace');
  fs.mkdirSync(cwd);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config: Config = { schemaVersion: 1, stateDir: path.join(root, 'state'),
    codex: { codexPath: fixture, defaultAutoApprove: true }, agy: { defaultAutoApprove: true } };
  const context = (signal = new AbortController().signal): ExecutionContext => ({ backend: 'codex', taskId: 'task_test', taskBase: path.join(root, 'task'), token: 'token', jobToken: 'job-token', signal,
    report: () => {}, registerSession: () => {}, watchChild: child => {
      const finished = new Promise<ChildExitReport>(resolve => child.once('close', (exitCode, signalCode) => resolve({ exitCode, signal: signalCode, drained: true, streamComplete: true })));
      return { pid: child.pid, waitFinished: () => finished, requestDrain: async () => true };
    }
  });
  return { root, cwd, config, context };
}
async function execute(t: TestContext, scenario = '', mode: 'ask' | 'code' = 'ask') {
  const value = setup(t); process.env.MOCK_CODEX_SCENARIO = scenario;
  t.after(() => { delete process.env.MOCK_CODEX_SCENARIO; delete process.env[BRIDGE_CHILD_ENV]; delete process.env[LEGACY_CODEX_CHILD_ENV]; });
  const input = { prompt: 'inspect fixture', workspace_dir: value.cwd };
  const prepared = await codexBackend.prepare(value.config, mode, input, { workspaceDir: value.cwd });
  return codexBackend.execute(value.config, mode, prepared, value.context());
}

test('codex ask and code use the isolated fixture and return a response', async t => {
  assert.equal((await execute(t)).status, 'SUCCESS');
  const result = await execute(t, 'write', 'code');
  assert.equal(result.status, 'SUCCESS');
});

test('codex refuses recursive child flags and cleans both flags in child environment', async t => {
  const value = setup(t); t.after(() => { delete process.env[BRIDGE_CHILD_ENV]; delete process.env[LEGACY_CODEX_CHILD_ENV]; });
  process.env[BRIDGE_CHILD_ENV] = '1';
  await assert.rejects(() => codexBackend.prepare(value.config, 'ask', { prompt: 'x', workspace_dir: value.cwd }, { workspaceDir: value.cwd }),
    (error: unknown) => (error as { code?: string }).code === 'RECURSION_BLOCKED');
  delete process.env[BRIDGE_CHILD_ENV]; process.env[LEGACY_CODEX_CHILD_ENV] = '1';
  await assert.rejects(() => codexBackend.prepare(value.config, 'ask', { prompt: 'x', workspace_dir: value.cwd }, { workspaceDir: value.cwd }),
    (error: unknown) => (error as { code?: string }).code === 'RECURSION_BLOCKED');
});

test('codex interactive approval is declined and missing turn acknowledgement is unconfirmed', async t => {
  const blocked = await execute(t, 'blocked');
  assert.equal(blocked.errorCode, 'PERMISSION_BLOCKED');
  const unconfirmed = await execute(t, 'no-ack');
  assert.equal(unconfirmed.errorCode, 'TURN_START_UNCONFIRMED');
  assert.equal(unconfirmed.resetUnconfirmedProgress, true);
});

test('codex quota, models and doctor query the local fixture only', async t => {
  const value = setup(t); process.env.MOCK_CODEX_SCENARIO = '';
  const quota = await codexBackend.query(value.config, 'quota');
  assert.equal(quota.status, 'SUCCESS');
  const models = await codexBackend.query(value.config, 'models');
  assert.equal(models.status, 'SUCCESS');
  const doctor = await codexBackend.doctor(value.config, { env: process.env });
  assert.equal(doctor.ok, true);
});

test('codex verifies every configured external MCP server is disabled with empty tools map', async t => {
  assert.equal((await execute(t, 'configured-mcp-ok')).status, 'SUCCESS');
  assert.equal((await execute(t, 'configured-mcp-missing')).errorCode, 'TOOLS_NOT_ISOLATED');
  assert.equal((await execute(t, 'configured-mcp-bad-tools')).errorCode, 'TOOLS_NOT_ISOLATED');
  assert.equal((await execute(t, 'configured-mcp-invalid-shape')).errorCode, 'TOOLS_NOT_ISOLATED');
  assert.equal((await execute(t, 'external-tool')).errorCode, 'TOOLS_NOT_ISOLATED');
});

test('codex enforces 5 MiB RPC line cap, bounded tracker/collector memory, AbortSignal detach and resilient findCodex', async t => {
  const value = setup(t);
  process.env.MOCK_CODEX_SCENARIO = 'oversized-line';
  t.after(() => delete process.env.MOCK_CODEX_SCENARIO);
  const oversized = await codexBackend.query(value.config, 'quota');
  assert.equal(oversized.status, 'FAILED');

  const progress: Progress = { phase: 'running', commands: 0, files: 0, toolCalls: 0, recentTools: [] };
  const tracker = createToolTracker(progress, false);
  const collector = createMessageCollector();
  for (let i = 0; i < 4200; i++) {
    tracker.observe({ type: 'commandExecution', id: 'c' + i, command: 'echo ' + i, status: 'completed', exitCode: 0 }, 'DONE');
    collector.onDelta('m' + i, 'hi', progress);
  }
  assert.equal(progress.toolCalls, 4200);
  assert.equal(progress.commands, 4200);

  process.env.MOCK_CODEX_SCENARIO = '';
  const controller = new AbortController();
  const rpc = new Rpc(value.config, value.cwd, undefined, process.env, controller.signal);
  await rpc.close();
  assert.doesNotThrow(() => controller.abort());

  const binDir = path.join(value.root, 'bin');
  fs.mkdirSync(binDir);
  const fakeBin = path.join(binDir, process.platform === 'win32' ? 'codex.exe' : 'codex');
  fs.writeFileSync(fakeBin, 'stub');
  if (process.platform !== 'win32') fs.chmodSync(fakeBin, 0o755);
  const blockedDir = path.join(value.root, 'blocked');
  const origStat = fs.statSync;
  const mockStat = t.mock.method(fs, 'statSync', (p: fs.PathLike, opts?: fs.StatSyncOptions) => {
    if (String(p).startsWith(blockedDir)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    return origStat(p, opts as fs.StatSyncOptions & { throwIfNoEntry: false });
  });
  try {
    const found = findCodex({ defaultAutoApprove: true }, { PATH: blockedDir + path.delimiter + binDir });
    assert.equal(found, fakeBin);
  } finally { mockStat.mock.restore(); }
});

if (process.platform !== 'win32') test('POSIX findCodex 跳过不可执行文件并保留显式入口和 PATH 优先级', t => {
  const { root } = setup(t);
  const local = path.join(root, '.local/bin/codex'), candidate = path.join(root, 'codex');
  fs.mkdirSync(path.dirname(local), { recursive: true });
  fs.writeFileSync(local, 'stub', { mode: 0o755 });
  fs.writeFileSync(candidate, 'stub', { mode: 0o644 });
  const find = (codexPath?: string) => findCodex({ defaultAutoApprove: true, codexPath }, { PATH: root, HOME: root });
  assert.equal(find(), local);
  assert.throws(() => find(candidate), { code: 'CODEX_NOT_FOUND' });
  fs.chmodSync(candidate, 0o755);
  assert.equal(find(), candidate);
  assert.equal(find(local), local);
  assert.equal(find(fixture), fixture);
});
