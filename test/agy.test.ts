import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { agyBackend } from '../src/backends/agy/index.js';
import { CliEventParser } from '../src/backends/agy/cli-events.js';
import { findAgy } from '../src/backends/agy/command.js';
import { PartialOutput } from '../src/backends/agy/partial-output.js';
import { TaskProgress } from '../src/backends/agy/progress.js';
import { ensureReadonlyGuard, READONLY_ENV, READONLY_PLUGIN, ReadonlyAudit, verifyReadonlyGuard } from '../src/backends/agy/readonly-guard.js';
import { watchChild } from '../src/tasks/worker.js';
import type { Config, ExecutionContext } from '../src/types.js';

const fixture = fileURLToPath(new URL('./fixtures/mock-agy.mjs', import.meta.url));
function setup(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'acb-agy-')));
  const cwd = path.join(root, 'workspace'), home = path.join(root, 'home');
  fs.mkdirSync(cwd); fs.mkdirSync(home);
  const oldHome = process.env.HOME, oldProfile = process.env.USERPROFILE;
  process.env.HOME = home; process.env.USERPROFILE = home;
  t.after(() => {
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    if (oldProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = oldProfile;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const config: Config = { schemaVersion: 1, stateDir: path.join(root, 'state'), codex: { defaultAutoApprove: true },
    agy: { agyPath: fixture, defaultAutoApprove: true } };
  const context = (report = () => {}): ExecutionContext => {
    const controller = new AbortController();
    return {
      backend: 'agy', taskId: 'task_test', taskBase: path.join(root, 'task'), token: 'token', jobToken: 'job-token', signal: controller.signal,
      report, registerSession: () => {},
      watchChild: (child, options) => watchChild(child, controller.signal, async () => true, options)
    };
  };
  return { root, cwd, home, config, context };
}
async function execute(t: TestContext, scenario = '', readOnly = false, cliMode: 'accept-edits' | 'plan' = 'accept-edits') {
  const value = setup(t); process.env.MOCK_AGY_SCENARIO = scenario;
  t.after(() => delete process.env.MOCK_AGY_SCENARIO);
  const input = { prompt: 'inspect fixture', workspace_dir: value.cwd, read_only: readOnly, cli_mode: cliMode };
  const prepared = await agyBackend.prepare(value.config, 'ask', input, { workspaceDir: value.cwd });
  return agyBackend.execute(value.config, 'ask', prepared, value.context());
}

test('agy ask and plan mode complete through the local stream-json fixture', async t => {
  assert.equal((await execute(t)).status, 'SUCCESS');
  assert.equal((await execute(t, '', false, 'plan')).status, 'SUCCESS');
});

test('agy readonly audit verifies real guard.mjs log, catches missing log and retains READONLY_VIOLATION', async t => {
  assert.equal((await execute(t, 'write-tool', true)).errorCode, 'READONLY_VIOLATION');
  assert.equal((await execute(t, 'run-guard,denied-write', true)).status, 'SUCCESS');
  assert.equal((await execute(t, 'read-tool', true)).errorCode, 'READONLY_GUARD_UNAVAILABLE');
});

test('agy guard log cap, audit step cap and TaskProgress memory cap fail safely', t => {
  const value = setup(t);
  const dir = ensureReadonlyGuard();
  const guardLog = path.join(value.root, 'overflow.guard.log');
  fs.writeFileSync(guardLog, Buffer.alloc(5 * 1024 * 1024, 'x'));
  const output = execFileSync(process.execPath, [path.join(dir, 'guard.mjs')], {
    input: JSON.stringify({ conversationId: 'c1', stepIdx: 0, toolCall: { id: 'id1', name: 'read_file' } }),
    encoding: 'utf8', env: { ...process.env, [READONLY_ENV]: guardLog }, windowsHide: true
  });
  assert.equal(JSON.parse(output).decision, 'deny');

  const audit = new ReadonlyAudit();
  for (let i = 0; i <= 16_384; i++) {
    audit.observe({ kind: 'tool_end', stepId: 's' + i, tool: 'read_file', success: true });
  }
  assert.throws(() => audit.verify(path.join(value.root, 'missing.log')),
    (error: unknown) => (error as { code?: string }).code === 'READONLY_GUARD_UNAVAILABLE');

  const unnamedAudit = new ReadonlyAudit();
  for (let i = 0; i <= 16_384; i++) {
    unnamedAudit.observe({ kind: 'tool_start', stepId: 'u' + i });
  }
  assert.throws(() => unnamedAudit.verify(path.join(value.root, 'missing.log')),
    (error: unknown) => (error as { code?: string }).code === 'READONLY_GUARD_UNAVAILABLE');

  const targetFile = path.join(value.cwd, 'workspace.txt');
  const linkedLog = path.join(value.root, 'hardlinked.guard.log');
  fs.writeFileSync(targetFile, 'ORIGINAL');
  fs.linkSync(targetFile, linkedLog);
  const hardlinkOut = execFileSync(process.execPath, [path.join(dir, 'guard.mjs')], {
    input: JSON.stringify({ conversationId: 'c1', stepIdx: 0, toolCall: { id: 'id2', name: 'read_file' } }),
    encoding: 'utf8', env: { ...process.env, [READONLY_ENV]: linkedLog }, windowsHide: true
  });
  assert.equal(JSON.parse(hardlinkOut).decision, 'deny');
  assert.equal(fs.readFileSync(targetFile, 'utf8'), 'ORIGINAL');
  const linkedAudit = new ReadonlyAudit();
  linkedAudit.observe({ kind: 'tool_end', stepId: 'hl1', tool: 'read_file', success: true });
  assert.throws(() => linkedAudit.verify(linkedLog),
    (error: unknown) => (error as { code?: string }).code === 'READONLY_GUARD_UNAVAILABLE');

  const progress = new TaskProgress();
  let last;
  for (let i = 0; i < 4100; i++) {
    last = progress.observe({ kind: 'tool_end', stepId: 'r' + i, tool: 'read_file', file: 'f' + i + '.ts', success: true });
  }
  assert.equal(last?.filesRead, 4100);
  assert.equal(progress.filesRead.size, 4096);
});

test('agy doctor fails closed when readonly guard exists and plugin list fails or disables guard', async t => {
  const value = setup(t);
  t.after(() => delete process.env.MOCK_AGY_SCENARIO);
  const env = { ...process.env, HOME: value.home, USERPROFILE: value.home };
  // 未安装守卫时允许通过
  assert.equal((await agyBackend.doctor(value.config, { env })).ok, true);
  // 安装守卫后必须通过 plugin list --json 闭环核验
  ensureReadonlyGuard();
  for (const bad of ['plugin-list-fail', 'plugin-list-bad-json', 'plugin-disabled', 'plugin-bad-enabled', 'plugin-not-listed']) {
    const report = await agyBackend.doctor(value.config, { env: { ...env, MOCK_AGY_SCENARIO: bad } });
    assert.equal(report.ok, false, bad);
    assert.equal(report.errorCode, 'READONLY_GUARD_UNAVAILABLE', bad);
  }
  assert.equal((await agyBackend.doctor(value.config, { env: { ...env, MOCK_AGY_SCENARIO: '' } })).ok, true);
});

test('agy quota and content filtering use native fixture commands', async t => {
  const value = setup(t); process.env.MOCK_AGY_SCENARIO = '';
  t.after(() => delete process.env.MOCK_AGY_SCENARIO);
  assert.equal((await agyBackend.query(value.config, 'quota')).status, 'SUCCESS');
  process.env.MOCK_AGY_SCENARIO = 'filter';
  const prepared = await agyBackend.prepare(value.config, 'ask', { prompt: 'x', workspace_dir: value.cwd }, { workspaceDir: value.cwd });
  assert.equal((await agyBackend.execute(value.config, 'ask', prepared, value.context())).errorCode, 'CLI_CONTENT_FILTERED');
});

test('agy blocks recursive child execution before starting the CLI', async t => {
  const value = setup(t); t.after(() => delete process.env.AGY_CODEX_BRIDGE_CHILD); process.env.AGY_CODEX_BRIDGE_CHILD = '1';
  await assert.rejects(() => agyBackend.prepare(value.config, 'ask', { prompt: 'x', workspace_dir: value.cwd }, { workspaceDir: value.cwd }),
    (error: unknown) => (error as { code?: string }).code === 'RECURSION_BLOCKED');
});

test('C2/C3/M6/m5/m6 quota push error safety, tool-shaped unknown event audit, unknown-event flood cap, partial disk redaction and resilient findAgy', async t => {
  const value = setup(t);
  process.env.MOCK_AGY_SCENARIO = 'quota-bad-stream';
  t.after(() => delete process.env.MOCK_AGY_SCENARIO);
  const badQuota = await agyBackend.query(value.config, 'quota');
  assert.equal(badQuota.status, 'ERROR');

  // C3: tool-shaped unknown top-level event triggers tool_unidentified, while benign metadata does not break readonly audit
  const auditTool = new ReadonlyAudit();
  const parserTool = new CliEventParser(ev => auditTool.observe(ev));
  parserTool.push('{"event":"tool_execution","tool_name":"write_file","state":"DONE"}\n');
  assert.throws(() => auditTool.verify(path.join(value.root, 'no.guard.log')),
    (error: unknown) => (error as { code?: string }).code === 'READONLY_GUARD_UNAVAILABLE');

  const auditBenign = new ReadonlyAudit();
  const parserBenign = new CliEventParser(ev => auditBenign.observe(ev));
  parserBenign.push('{"event":"heartbeat","ts":1}\n');
  assert.doesNotThrow(() => auditBenign.verify(path.join(value.root, 'no.guard.log')));

  // M6: unknown event flood (> 10,000) throws CLI_OUTPUT_INVALID
  const floodParser = new CliEventParser();
  const batch = '{"event":"heartbeat"}\n'.repeat(10_001);
  assert.throws(() => floodParser.push(batch), (error: unknown) => (error as { code?: string }).code === 'CLI_OUTPUT_INVALID');

  // m5: PartialOutput redacts both inline and cross-chunk credentials on disk
  const partialFile = path.join(value.root, 'partial.md');
  const partial = new PartialOutput(partialFile);
  partial.text('s1', 'Authorization: Bea');
  partial.text('s1', 'rer sk-abcdefghijkl123456\n');
  const failed = partial.failure(new TaskProgress(), 0);
  const onDisk = fs.readFileSync(partialFile, 'utf8');
  assert.doesNotMatch(onDisk, /sk-abcdefghijkl123456/);
  assert.doesNotMatch(failed?.partialResponse ?? '', /sk-abcdefghijkl123456/);

  // m6: findAgy skips inaccessible PATH entry throwing EACCES
  const binDir = path.join(value.root, 'agy-bin');
  fs.mkdirSync(binDir);
  const fakeAgy = path.join(binDir, process.platform === 'win32' ? 'agy.exe' : 'agy');
  fs.writeFileSync(fakeAgy, 'stub');
  if (process.platform !== 'win32') fs.chmodSync(fakeAgy, 0o755);
  const blockedDir = path.join(value.root, 'blocked');
  const origStat = fs.statSync;
  const mockStat = t.mock.method(fs, 'statSync', (p: fs.PathLike, opts?: fs.StatSyncOptions) => {
    if (String(p).startsWith(blockedDir)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    return origStat(p, opts as fs.StatSyncOptions & { throwIfNoEntry: false });
  });
  try {
    const found = findAgy({ ...value.config, agy: { defaultAutoApprove: true } }, { PATH: blockedDir + path.delimiter + binDir });
    assert.equal(found.executable, fakeAgy);
  } finally { mockStat.mock.restore(); }
});

if (process.platform !== 'win32') {
  test('POSIX findAgy 跳过不可执行文件，依次使用显式路径、PATH、用户安装目录', t => {
    const { config, root, home } = setup(t);
    const local = path.join(home, '.local/bin/agy'), candidate = path.join(root, 'agy');
    fs.mkdirSync(path.dirname(local), { recursive: true });
    fs.writeFileSync(local, 'stub', { mode: 0o755 });
    fs.writeFileSync(candidate, 'stub', { mode: 0o644 });
    const find = (agyPath?: string) => findAgy({ ...config, agy: { ...config.agy, agyPath } }, { PATH: root, HOME: home });
    assert.equal(find().executable, local);
    assert.throws(() => find(candidate), { code: 'AGY_NOT_FOUND' });
    fs.chmodSync(candidate, 0o755);
    assert.equal(find().executable, candidate);
    assert.equal(find(local).executable, local);
    assert.deepEqual(find(fixture).cliArgsPrefix, [fixture]);
  });

  test('POSIX 只读钩子在无 PATH 和含空格、单引号、中文的路径下执行并拒绝链接', t => {
    const { root } = setup(t);
    process.env.HOME = path.join(root, "只读 ' 目录");
    const directory = ensureReadonlyGuard();
    const hooks = JSON.parse(fs.readFileSync(path.join(directory, 'hooks.json'), 'utf8'));
    const command = hooks[READONLY_PLUGIN].PreToolUse[0].hooks[0].command;
    assert.match(command, /^\/bin\/sh /);
    const wrapper = fs.readFileSync(path.join(directory, 'guard.sh'), 'utf8');
    assert.doesNotMatch(wrapper, /dirname/);
    assert.match(wrapper, /\/bin\/cat/);
    const log = path.join(root, 'audit.log');
    const run = (tool: string, file?: string) => execFileSync('/bin/sh', ['-c', command], {
      env: { PATH: '', [READONLY_ENV]: file }, encoding: 'utf8', stdio: 'pipe', input: JSON.stringify({ toolCall: { name: tool } })
    });
    assert.equal(run('write_file'), '');
    assert.equal(run('read_file', log), '');
    assert.equal(JSON.parse(run('write_file', log)).decision, 'deny');
    assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, 2);
    ensureReadonlyGuard(path.join(root, "不存在的 ' node"));
    assert.equal(JSON.parse(run('read_file', log)).decision, 'deny');
    const link = path.join(root, 'guard-link');
    fs.symlinkSync(directory, link);
    assert.throws(() => verifyReadonlyGuard(process.execPath, link), { code: 'READONLY_GUARD_UNAVAILABLE' });
  });
}
