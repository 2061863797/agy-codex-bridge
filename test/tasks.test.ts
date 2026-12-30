import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import type { Backend, BackendId, Config, Execution, PreparedTask, TaskInput } from '../src/types.js';
import { BRIDGE_JOB_TOKEN_ENV } from '../src/shared/env.js';
import { captureCreatedAt, captureCreatedAtAsync, identityState, identityStateAsync,
  rememberIdentity, requireSelfIdentity } from '../src/tasks/identity.js';
import { cancelTask, pruneTasks, submitTask, taskStatus, waitTask } from '../src/tasks/index.js';
import { abortWindowsWorker, drainJob, startWindowsWorker, supervisor } from '../src/tasks/job.js';
import { cliSpawnOptions, confirmPosixStop, darwinSnapshot, drainPosix, procIdentity, requireDarwinLeader, trackGroup } from '../src/tasks/posix.js';
import { getBackend, registerBackend } from '../src/tasks/registry.js';
import { bindingFor, checkJobsDir, checkStatePath, coordinate, directory, hasToken, isCollected, lookup, OutcomeSchema, overlaps, publish, read, readOutcome, readTask,
  recoverExit, register, save, sessionFile, stopReason, TASK_ARTIFACTS, TaskError, TerminalSnapshotSchema,
  validateWorkspaceSafety, workspace, write, type Launch, type Task } from '../src/tasks/store.js';
import { runWorkerTask, watchChild, workerMain } from '../src/tasks/worker.js';

const win = process.platform === 'win32';
const ioError = (code: string) => Object.assign(new Error(code), { code });
const codeIs = (code: string) => (e: unknown) => e instanceof TaskError && e.code === code;
const success: Execution = { executionStarted: true, status: 'SUCCESS', response: 'done' };

function fixture(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-')));
  t.after(() => fs.rmSync(root, { force: true, recursive: true, maxRetries: 10, retryDelay: 150 }));
  const rawCwd = path.join(root, '项目 work');
  fs.mkdirSync(rawCwd);
  const cwd = workspace(rawCwd);
  const config: Config = { stateDir: path.join(root, 'state'), schemaVersion: 1,
    codex: { defaultAutoApprove: false }, agy: { defaultAutoApprove: true } };
  const dir = directory(config);
  const input: TaskInput = { prompt: 'unit test', workspace_dir: cwd };
  const create = (extra: Partial<Task> = {}) => {
    const task: Task = { backend: 'agy', mode: 'ask', armed: true, taskId: 'task_' + randomUUID(), token: randomUUID(),
      pid: process.pid, createdAt: requireSelfIdentity(), startedAt: Date.now() - 2000, readOnly: false,
      autoApprove: true, cliMode: 'plan', workspaceDir: cwd, revision: 1, status: 'RUNNING',
      executionStarted: false, phase: 'PREPARING', progress: { files: 0, commands: 0 }, ...extra };
    const { backend, mode, workspaceDir, taskId, token, readOnly, autoApprove, cliMode } = task;
    const file = path.join(dir, taskId);
    const prepared: PreparedTask = { backend, mode, workspaceDir, readOnly, autoApprove, cliMode, input: { ...input, workspace_dir: workspaceDir } };
    const launch: Launch = { backend, token, config, prepared };
    const binding = { backend, taskId, token, workspaceDir };
    write(file + '.json', task);
    write(file + '.workspace', binding);
    if (task.armed && win) publish(file + '.armed', token);
    return { file, task, launch, binding };
  };
  return { cwd, dir, config, input, create };
}

function backend(id: BackendId, execute: Backend['execute'] = async () => success): Backend {
  return {
    id, execute,
    async prepare(_config, mode, input, ctx) {
      return { backend: id, mode, input, workspaceDir: ctx.workspaceDir, readOnly: false, autoApprove: true, cliMode: 'plan' };
    },
    async query() { throw new Error('unexpected query'); },
    async doctor() { throw new Error('unexpected doctor'); }
  };
}

async function execute(data: ReturnType<ReturnType<typeof fixture>['create']>, run: Backend['execute']) {
  const { file, task, launch } = data;
  const timer = setInterval(() => {
    if (win && hasToken(file + '.drain', task.token) && !fs.existsSync(file + '.drained')) publish(file + '.drained', task.token);
  }, 5);
  try { await runWorkerTask(file, task, launch, backend(task.backend, run)); }
  finally { clearInterval(timer); }
}

if (win) {
  test('W01 只有自身 ETIMEDOUT 重试一次，失败保持 UNKNOWN，CIM 注入使旧探测失效', async t => {
    const real = requireSelfIdentity()!;
    t.after(() => rememberIdentity(process.pid, real));
    let calls = 0;
    t.mock.method(childProcess, 'execFileSync', () => {
      if (++calls === 1) throw ioError('ETIMEDOUT');
      return '123';
    });
    assert.equal(captureCreatedAt(process.pid, undefined, true), '123');
    assert.equal(calls, 2);
    let attempts = 0;
    t.mock.method(childProcess, 'execFile', (...args: unknown[]) => {
      const cb = args.at(-1) as (err: Error | null, data?: string) => void;
      if (++attempts === 1) cb(ioError('ETIMEDOUT'));
      else cb(null, '456');
    });
    assert.equal(await captureCreatedAtAsync(process.pid, undefined, true), '456');
    assert.equal(attempts, 2);
    const late = captureCreatedAtAsync(process.pid, undefined, true);
    rememberIdentity(process.pid, '789');
    assert.equal(await late, undefined);
    assert.equal(identityState(process.pid, '789'), 'ALIVE');
    assert.equal(identityState(process.pid, '456'), 'EXITED');
    assert.equal(identityState(process.pid), 'UNKNOWN');
  });

  test('W02 同 PID 和期望实例共享探测，单个请求撤销不影响其他请求，缓存 5 秒', async t => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},15000)'], { stdio: 'ignore', windowsHide: true });
    t.after(() => { child.kill(); });
    const pid = child.pid!;
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const probes: ((err: Error | null, output: string) => void)[] = [];
    t.mock.method(childProcess, 'execFile', (...args: unknown[]) => probes.push(args.at(-1) as typeof probes[number]));
    rememberIdentity(pid, '1');
    now += 4999;
    assert.equal(await identityStateAsync(pid, '1'), 'ALIVE');
    assert.equal(probes.length, 0);
    now += 1;
    const controller = new AbortController();
    const first = identityStateAsync(pid, '1', undefined, false, undefined, controller.signal);
    const shared = identityStateAsync(pid, '1');
    assert.equal(probes.length, 1);
    controller.abort();
    assert.equal(await first, 'UNKNOWN');
    probes[0](null, '1');
    assert.equal(await shared, 'ALIVE');
    const different = identityStateAsync(pid, '2');
    assert.equal(probes.length, 2);
    probes[1](ioError('ETIMEDOUT'), '');
    assert.equal(await different, 'UNKNOWN');
    assert.equal(probes.length, 2);
  });

  test('W03 CIM 失败不会回退 spawn，不发布任务，预检拒绝无效工作区和未知会话', async t => {
    const { config, input, dir } = fixture(t);
    const fake = backend('codex');
    const prepare = t.mock.method(fake, 'prepare');
    registerBackend('codex', async () => fake);
    assert.equal(await getBackend('codex'), fake);
    assert.equal((await submitTask(config, 'codex', 'ask', { ...input, conversation_id: 'missing' })).errorCode, 'CONVERSATION_UNKNOWN');
    assert.equal((await submitTask(config, 'codex', 'ask', { ...input, workspace_dir: '.' })).errorCode, 'INVALID_ARGUMENT');
    assert.equal(prepare.mock.callCount(), 0);
    requireSelfIdentity();
    const spawnMock = t.mock.method(childProcess, 'spawn', () => { throw new Error('unexpected spawn'); });
    const cim = t.mock.method(childProcess, 'execFile', (...args: unknown[]) => {
      assert.match(String(args[1]), /0x01000608/);
      (args.at(-1) as (e: Error) => void)(ioError('EPERM'));
    });
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    const result = await submitTask(config, 'codex', 'ask', input);
    assert.equal(result.errorCode, 'WORKER_START_FAILED');
    assert.equal(cim.mock.callCount(), 1);
    assert.equal(spawnMock.mock.callCount(), 0);
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  test('W04 锁外并发 CIM，跨端父子工作区只有一个获准，依次独占发布，隐藏对端 ID', { timeout: 8000 }, async t => {
    const { cwd, config, input, dir } = fixture(t);
    const sub = path.join(cwd, 'sub');
    fs.mkdirSync(sub);
    for (const id of ['codex', 'agy'] as const) registerBackend(id, async () => backend(id));
    const createdAt = requireSelfIdentity();
    const starts: (() => void)[] = [];
    let release: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    t.mock.method(childProcess, 'execFile', (...args: unknown[]) => {
      assert.equal(fs.existsSync(path.join(dir, 'guard')), false);
      const cb = args.at(-1) as (e: null, value: string) => void;
      starts.push(() => cb(null, JSON.stringify({ pid: process.pid, createdAt })));
      if (starts.length === 2) release();
    });
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    const link = fs.linkSync, publication: string[] = [];
    t.mock.method(fs, 'linkSync', (a: string, b: string) => {
      if (path.basename(b).startsWith('task_')) publication.push(path.extname(b));
      return link(a, b);
    });
    const a = submitTask(config, 'codex', 'code', { ...input, async_mode: true });
    const b = submitTask(config, 'agy', 'ask', { ...input, async_mode: true, workspace_dir: sub });
    await barrier;
    assert.deepEqual(fs.readdirSync(dir), []);
    starts[0]();
    const winner = await a;
    starts[1]();
    const loser = await b;
    assert.equal(winner.status, 'RUNNING');
    assert.equal(loser.errorCode, 'WORKSPACE_BUSY');
    assert.ok(!JSON.stringify(loser).includes(String(winner.taskId)));
    assert.deepEqual(publication, ['.launch', '.json', '.workspace']);
    for (const suffix of publication) assert.equal((read(path.join(dir, winner.taskId + suffix)) as { backend: string }).backend, 'codex');
    assert.ok(!('token' in winner || 'pid' in winner));
  });
}

test('W05 未获得 .workspace 的 worker 限时退出，错误的登记和启动令牌不能执行', async t => {
  const { create } = fixture(t);
  const { file, task, launch, binding } = create({ armed: false });
  write(file + '.launch', launch);
  fs.unlinkSync(file + '.workspace');
  await workerMain(file, task.token, 5);
  assert.ok(fs.existsSync(file + '.launch'));
  assert.ok(!fs.existsSync(file + '.armed'));
  write(file + '.workspace', { ...binding, backend: 'codex' });
  await assert.rejects(workerMain(file, task.token), /WORKER_BINDING_INVALID/);
  write(file + '.workspace', binding);
  write(file + '.launch', { ...launch, token: randomUUID() });
  await assert.rejects(workerMain(file, task.token), /WORKER_BINDING_INVALID/);
});

test('W06 取消必须匹配 token 和有效时间，损坏或伪造数据不触发停止，期限优先级固定', t => {
  const { file, task } = fixture(t).create({ startedAt: 100, deadline: 200 });
  const { token } = task;
  for (const raw of ['{', '{"time":120}', '{"token":"' + token + '","time":120,}', '{"time":120,"time":125,"token":"' + token + '"}',
    JSON.stringify({ token: randomUUID(), time: 120 }), ...[99, 125.5, 180, '130', null].map(time => JSON.stringify({ token, time }))]) {
    fs.writeFileSync(file + '.cancel', raw);
    assert.equal(stopReason(file, task, 150), undefined);
  }
  write(file + '.cancel', { time: 100, token });
  assert.equal(stopReason(file, task, 250), 'CANCELLED');
  write(file + '.cancel', { token, time: 200 });
  assert.equal(stopReason(file, task, 250), 'TIMEOUT');
  fs.writeFileSync(file + '.cancel', 'invalid');
  assert.equal(stopReason(file, task, 250), 'TIMEOUT');
});

test('W07 排空请求校验凭据，取消立刻排空，重复请求只执行一次', async t => {
  const { file, task } = fixture(t).create();
  publish(file + '.drain', randomUUID());
  assert.equal(await drainJob(file, task.token), false);
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},5000)'], { windowsHide: true });
  t.after(() => { if (child.exitCode === null && !child.killed) child.kill(); });
  const controller = new AbortController();
  let drains = 0;
  const watched = watchChild(child, controller.signal, async () => { drains++; child.kill(); return true; });
  controller.abort();
  assert.equal(drains, 1);
  assert.equal(await watched.requestDrain(), true);
  assert.equal((await watched.waitFinished()).drained, true);
  assert.equal(drains, 1);
});

test('W08 根进程 exit 后等待自然 close，异常销毁或没有 EOF 不能算作成功', async t => {
  for (const destroy of [false, true]) {
    const child = spawn(process.execPath, ['-e', 'process.stdout.write("ok")'], { windowsHide: true });
    const stream = new PassThrough();
    stream.resume();
    const watched = watchChild(child, new AbortController().signal, async () => true, { streams: [stream] });
    if (destroy) stream.destroy(); else stream.end('ok');
    const report = await watched.waitFinished();
    assert.equal(report.exitCode, 0);
    assert.equal(report.streamComplete, !destroy);
  }
  const data = fixture(t).create();
  await execute(data, async (_cfg, _mode, _p, ctx) => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},100)'], { ...cliSpawnOptions(ctx, process.env) });
    const stream = new PassThrough();
    const watched = ctx.watchChild(child, { streams: [stream] });
    stream.destroy();
    await watched.waitFinished();
    assert.throws(() => cliSpawnOptions(ctx, process.env), codeIs('STOPPING'));
    return { ...success };
  });
  assert.equal(data.task.status, 'FAILED');
  assert.equal(data.task.errorCode, 'CLI_OUTPUT_INVALID');
});

test('W09 终态正文不能代替 .stopped，未确认前不公开结果、不清理、不领取', async t => {
  const { config, create } = fixture(t);
  const { task, file } = create({ status: 'SUCCESS', response: 'done', finishedAt: Date.now() - 11000 });
  fs.writeFileSync(file + '.guard.log', 'guard');
  publish(file + '.stopped', randomUUID());
  const waiting = await taskStatus(config, task.backend, { task_id: task.taskId });
  assert.equal(waiting.status, 'RUNNING');
  assert.equal(waiting.errorCode, 'PROCESS_TERMINATION_UNCONFIRMED');
  assert.equal(waiting.response, undefined);
  assert.equal(pruneTasks(path.dirname(file), 0), 0);
  assert.ok(!fs.existsSync(file + '.collected') && fs.existsSync(file + '.guard.log'));
  publish(file + '.stopped', task.token, false);
  const done = await taskStatus(config, task.backend, { task_id: task.taskId, view: 'summary' });
  assert.equal(done.status, 'SUCCESS');
  assert.ok(!fs.existsSync(file + '.guard.log') && !fs.existsSync(file + '.collected'));
});

// 仅在独立测试 worker 中注册假后端，不依赖将来的真实 CLI 或插件。
test('W10 真实独立 worker 和子树，扩容枚举、排空继承管道、后续进程不被误杀、首次提交不领取', async t => {
  const { config, input, dir, create } = fixture(t);
  const deleted = create({ workspaceDir: path.join(dir, 'deleted'), status: 'SUCCESS', finishedAt: Date.now() });
  publish(deleted.file + '.stopped', deleted.task.token);
  registerBackend('agy', async () => backend('agy'));
  const urls = ['registry', 'posix'].map(name => new URL('../src/tasks/' + name + '.ts', import.meta.url).href);
  const cli = [
    'const {spawn}=require("node:child_process");',
    'for(let n=0;n<' + (win ? 10 : 1) + ';n++) spawn(process.execPath,["-e","setTimeout(()=>{},18000)"],',
    '{stdio:["ignore",1,2],windowsHide:true}).unref();',
    'process.stdout.write("ok");'
  ].join('');
  const preload = `
    if (process.env.ACB_LAUNCH_TOKEN && process.argv[1]?.endsWith('worker.ts')) {
      delete process.env.NODE_OPTIONS;
      const { registerBackend } = await import('${urls[0]}');
      const { cliSpawnOptions } = await import('${urls[1]}');
      const { spawn, execFileSync } = await import('node:child_process');
      const fs = await import('node:fs');
      registerBackend('agy', async () => ({ id: 'agy', async execute(config, mode, prepared, ctx) {
        if (process.env.AGY_CODEX_BRIDGE_JOB_TOKEN || process.env.ACB_LAUNCH_TOKEN) throw Error('worker env');
        const stored = JSON.parse(fs.readFileSync(ctx.taskBase + '.json'));
        if (process.platform !== 'win32' && (!ctx.jobToken || ctx.jobToken !== stored.jobToken || ctx.jobToken === ctx.token))
          throw Error('missing persisted job identity');
        const child = spawn(process.execPath, ['-e', ${JSON.stringify(cli)}], cliSpawnOptions(ctx, process.env));
        let body = '';
        const watch = ctx.watchChild(child, { naturalCloseGraceMs: 80 });
        child.stdout.on('data', data => body += data);
        child.stderr.resume();
        const report = await watch.waitFinished();
        if (!report.streamComplete || !report.drained || report.exitCode !== 0) throw Error('incomplete');
        const after = execFileSync(process.execPath, ['-e', 'setTimeout(()=>process.stdout.write("after"),200)'], {windowsHide:true});
        return { status:'SUCCESS', executionStarted:true, response:body + after, conversationId:'real_worker' };
      }}));
    }`;
  const old = process.env.NODE_OPTIONS, oldJob = process.env[BRIDGE_JOB_TOKEN_ENV];
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
  process.env.NODE_OPTIONS = '--import=' + tsx + ' --import=data:text/javascript;base64,' + Buffer.from(preload).toString('base64');
  process.env[BRIDGE_JOB_TOKEN_ENV] = 'stale';
  let result;
  try { result = await submitTask(config, 'agy', 'ask', { ...input, timeout_minutes: .6 }); }
  finally {
    if (old === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = old;
    if (oldJob === undefined) delete process.env[BRIDGE_JOB_TOKEN_ENV]; else process.env[BRIDGE_JOB_TOKEN_ENV] = oldJob;
  }
  assert.equal(result.status, 'SUCCESS', JSON.stringify({ code: result.errorCode, error: result.error, phase: result.phase }));
  assert.equal(result.response, 'okafter');
  assert.equal(result.readOnly, false);
  assert.equal(result.cliMode, 'plan');
  const file = path.join(dir, String(result.taskId)), task = readTask(file)!;
  assert.ok(stoppedAndDrained());
  function stoppedAndDrained() {
    return ['.drain', '.stopped', ...(win ? ['.armed', '.drained'] : [])].every(suffix => hasToken(file + suffix, task.token));
  }
  assert.ok(!fs.existsSync(file + '.collected'));
  const full = await waitTask(config, 'agy', { task_id: task.taskId, view: 'full' });
  assert.equal(full.status, 'SUCCESS');
  assert.ok(fs.existsSync(file + '.collected'));
});

function fakeProc(task: Task) {
  const state = { alive: true, token: task.jobToken!, start: '100', denied: '', enumerations: 0, groupAlive: false };
  const sent: [number, string][] = [];
  const io = {
    list: () => { state.enumerations++; return ['self', '1', '232301', '232302', '232303']; },
    read(pid: number, file: 'stat' | 'environ') {
      if (pid === 232302) throw ioError('EACCES');
      if (pid === 232303 || !state.alive) throw ioError('ENOENT');
      if (state.denied) throw ioError(state.denied);
      if (file === 'environ') return 'other=1\0' + BRIDGE_JOB_TOKEN_ENV + '=' + state.token + '\0';
      return '232301 (complex ) process) S 1 232301 ' + '0 '.repeat(16) + state.start + ' 0';
    },
    signal(pid: number, name: NodeJS.Signals | 0) {
      if (!name) { if (!state.groupAlive) throw ioError('ESRCH'); return; }
      sent.push([pid, name]);
    }
  };
  return { io, state, sent };
}

test('L01 独立进程组和转义后代按完整令牌匹配，stop 前要求原 worker 退出和两次空扫描', t => {
  const { file, task } = fixture(t).create({ cliPid: 232301, cliStartTime: '100', jobToken: randomUUID() });
  const { io, state } = fakeProc(task);
  assert.deepEqual(procIdentity(io.read(232301, 'stat')), { group: 232301, start: '100' });
  assert.equal(confirmPosixStop(file, task, false, io), false);
  assert.equal(confirmPosixStop(file, task, true, io), false);
  state.token += '-extra';
  state.groupAlive = true;
  assert.equal(confirmPosixStop(file, task, true, io), false);
  state.groupAlive = false;
  state.enumerations = 0;
  assert.equal(confirmPosixStop(file, task, true, io), true);
  assert.equal(state.enumerations, 2);
  assert.ok(hasToken(file + '.stopped', task.token));
  state.token = task.jobToken!;
  assert.equal(confirmPosixStop(file, task, false, io), true);
  assert.equal(state.enumerations, 2);
});

test('L02 全局 /proc 读取失败、已知目标权限失败、第二次扫描出现子进程均不能签发停止凭据', t => {
  const { file, task } = fixture(t).create({ cliPid: 232301, jobToken: randomUUID() });
  const { io, state } = fakeProc(task);
  const confirm = () => confirmPosixStop(file, task, true, io);
  state.denied = 'EPERM';
  assert.equal(confirm(), false);
  state.denied = 'EACCES';
  assert.equal(confirm(), false);
  state.denied = '';
  io.list = () => { throw ioError('EIO'); };
  assert.equal(confirm(), false);
  let queries = 0;
  io.list = () => ++queries === 1 ? [] : ['232301'];
  assert.equal(confirm(), false);
  assert.equal(queries, 2);
  assert.ok(!fs.existsSync(file + '.stopped'));
});

test('L03 SIGKILL 前重新读取 token 和 starttime，复用 PID 或 PGID 绝不误杀', async t => {
  const { task } = fixture(t).create({ cliPid: 232301, jobToken: randomUUID(), cliStartTime: '100' });
  for (const mutation of ['start', 'token'] as const) {
    const { io, state, sent } = fakeProc(task);
    const send = io.signal;
    io.signal = (pid, sig) => {
      send(pid, sig);
      if (sig === 'SIGTERM') state[mutation] += '9';
    };
    const ok = await drainPosix(task, io, 25);
    assert.equal(ok, mutation === 'token');
    assert.deepEqual(sent, [[232301, 'SIGTERM']]);
  }
});

test('L04 TERM 后仍在的脱组进程按同一实例 KILL，发送失败保持未确认', async t => {
  const { task } = fixture(t).create({ cliPid: 232311, jobToken: randomUUID() });
  const { io, state, sent } = fakeProc(task);
  const send = io.signal;
  io.signal = (pid, sig) => {
    send(pid, sig);
    if (sig === 'SIGKILL') state.alive = false;
  };
  assert.equal(await drainPosix(task, io, 25), true);
  assert.deepEqual(sent, [[232301, 'SIGTERM'], [232301, 'SIGKILL']]);
  state.alive = true;
  io.signal = () => { throw ioError('EPERM'); };
  assert.equal(await drainPosix(task, io, 0), false);
});

function fakeDarwin(t: TestContext) {
  const worker = process.pid, probe = worker + 1, cli = worker + 2, descendant = worker + 3;
  const state = { scans: 0, leader: worker, more: '', groupAlive: false, error: '' };
  const sent: [number, NodeJS.Signals | 0][] = [];
  const row = (pid: number, group = worker, second = 1) => `  ${pid}  ${group} Fri Jan  2 03:04:0${second} 1970\n`;
  t.mock.method(childProcess, 'spawnSync', () => {
    state.scans++;
    const stdout = row(0, 0) + row(1, 1) + row(worker, state.leader) + row(probe, state.leader) + state.more;
    return { stdout, stderr: state.error, status: 0, pid: probe };
  });
  const io = {
    snapshot: darwinSnapshot,
    signal(pid: number, name: NodeJS.Signals | 0) {
      sent.push([pid, name]);
      if (!name && !state.groupAlive) throw ioError('ESRCH');
    }
  };
  return { worker, probe, cli, descendant, state, sent, row, io };
}

test('Darwin ps 仅接受完整快照，lstart 转 UTC 秒，独立组长与 CLI 组必须匹配', t => {
  const { task } = fixture(t).create({ jobToken: randomUUID() });
  const { worker, probe, cli, state, row, io } = fakeDarwin(t);
  state.more = row(cli);
  const snapshot = io.snapshot();
  assert.ok(!snapshot.has(probe));
  assert.deepEqual(snapshot.get(cli), { group: worker, start: String(Date.UTC(1970, 0, 2, 3, 4, 1) / 1000) });
  requireDarwinLeader();
  trackGroup(task, cli, io);
  assert.equal(task.cliStartTime, '97441');
  state.leader = 1;
  assert.throws(() => requireDarwinLeader(), codeIs('JOB_UNAVAILABLE'));
  state.leader = worker;
  state.more = row(cli, cli);
  assert.throws(() => trackGroup(task, cli, io), codeIs('JOB_UNAVAILABLE'));
  for (const bad of ['invalid\n', row(cli).replace('Jan  2', 'Feb 31'), row(cli).replace('Fri', 'Sun'),
    row(cli).replace('03:04', '24:00'), row(cli).trimEnd(), row(cli) + row(cli), row(0x80000000)]) {
    state.more = bad;
    assert.throws(io.snapshot);
  }
  state.more = '';
  state.error = 'partial output';
  assert.throws(io.snapshot);
});

test('Darwin 组内逐 PID 复核后才发 TERM/KILL，不信任复用 PID、脱组 CLI 或非组长', async t => {
  const { task } = fixture(t).create({ jobToken: randomUUID() });
  const { worker, cli, descendant, state, sent, row, io } = fakeDarwin(t);
  state.more = row(cli) + row(descendant) + row(worker + 4, 1);
  trackGroup(task, cli, io);
  const send = io.signal;
  io.signal = (pid, name) => {
    send(pid, name);
    if (name === 'SIGTERM' && pid === cli) state.more = row(descendant);
    if (name === 'SIGKILL') state.more = '';
  };
  assert.equal(await drainPosix(task, io, 100), true);
  const delivered = () => sent.filter(([, name]) => name !== 0);
  assert.deepEqual(delivered(), [[cli, 'SIGTERM'], [descendant, 'SIGTERM'], [descendant, 'SIGKILL']]);
  sent.length = 0;
  for (const change of [row(cli, worker, 2), row(cli, cli)]) {
    let calls = 0;
    io.snapshot = () => { state.more = ++calls === 1 ? row(cli) : change; return darwinSnapshot(); };
    assert.equal(await drainPosix(task, io, 0), false);
    assert.ok(calls >= 2);
  }
  state.leader = 1;
  assert.equal(await drainPosix(task, io, 0), false);
  assert.deepEqual(delivered(), []);
});

test('Darwin 冷启动只观察旧组，两次空扫描之间必须收到 ESRCH，脱组或探针不确定不签发 .stopped', async t => {
  const { worker, cli, state, sent, row, io } = fakeDarwin(t);
  const old = worker + 10;
  const { file, task } = fixture(t).create({ pid: old, cliPid: cli, cliStartTime: '97441', jobToken: randomUUID() });
  const confirm = () => confirmPosixStop(file, task, true, io);
  assert.equal(confirmPosixStop(file, { ...task, jobToken: undefined }, true, io), false);
  assert.equal(confirmPosixStop(file, { ...task, jobToken: task.token }, true, io), false);
  state.more = row(cli, old);
  assert.equal(confirmPosixStop(file, task, false, io), false);
  assert.equal(confirm(), false);
  assert.equal(await drainPosix(task, io, 0), false);
  state.more = row(cli, cli);
  assert.equal(confirm(), false);
  state.more = '';
  state.error = 'incomplete';
  assert.equal(confirm(), false);
  state.error = '';
  state.groupAlive = true;
  assert.equal(confirm(), false);
  state.groupAlive = false;
  const send = io.signal;
  io.signal = () => { throw ioError('EPERM'); };
  assert.equal(confirm(), false);
  io.signal = (pid, name) => { if (pid === -old) state.more = row(cli, old); send(pid, name); };
  assert.equal(confirm(), false);
  assert.ok(!fs.existsSync(file + '.stopped'));
  state.more = '';
  state.scans = 0;
  io.signal = send;
  assert.equal(confirm(), true);
  assert.equal(state.scans, 2);
  assert.ok(sent.some(([pid]) => pid === -old));
  assert.ok(sent.every(([, name]) => name === 0));
  assert.ok(hasToken(file + '.stopped', task.token));
});

if (process.platform === 'darwin') test('Darwin 状态查询只观察，不接管旧组，普通进程直接执行时不排空自己的组', async t => {
  const { create, config } = fixture(t);
  const old = process.pid + 10;
  const { task, file } = create({ pid: old, jobToken: randomUUID() });
  const { state, row, cli } = fakeDarwin(t);
  state.more = row(cli, old);
  const signals: number[] = [];
  t.mock.method(process, 'kill', (pid: number, signal: NodeJS.Signals | 0) => {
    if (signal !== 0) signals.push(pid);
    if (pid === old) throw ioError('ESRCH');
    return true;
  });
  const result = await taskStatus(config, 'agy', { task_id: task.taskId });
  assert.equal(result.phase, 'STOPPING');
  assert.equal(result.errorCode, 'PROCESS_TERMINATION_UNCONFIRMED');
  assert.ok(!fs.existsSync(file + '.stopped'));
  assert.equal(state.scans, 1);
  state.more = row(cli);
  const data = create({ mode: 'code' });
  await execute(data, async (_c, _m, _p, ctx) => {
    assert.equal('detached' in cliSpawnOptions(ctx, {}), false);
    assert.throws(() => cliSpawnOptions({ ...ctx, jobToken: ctx.token }, {}), codeIs('JOB_UNAVAILABLE'));
    assert.throws(() => cliSpawnOptions({ ...ctx, signal: AbortSignal.abort() }, {}), codeIs('STOPPING'));
    return { ...success };
  });
  assert.equal(data.task.status, 'SUCCESS');
  assert.deepEqual(signals, []);
  assert.equal(state.scans, 1);

  const standby = create({ armed: false });
  write(standby.file + '.launch', standby.launch);
  let started = false;
  registerBackend('agy', async () => backend('agy', async () => { started = true; return { ...success }; }));
  state.leader = 1;
  await workerMain(standby.file, standby.task.token);
  assert.equal(started, false);
  assert.equal(readTask(standby.file)?.errorCode, 'JOB_UNAVAILABLE');
  assert.equal(readTask(standby.file)?.armed, false);
  assert.deepEqual(signals, []);
});

test('Darwin dev + ino 互斥只比较根与祖先，共同父目录不冲突，续接仍严格绑定原路径', t => {
  const { cwd, create, dir } = fixture(t);
  const sibling = path.join(path.dirname(cwd), 'sibling'), alias = path.join(path.dirname(cwd), 'alias');
  const sub = path.join(sibling, 'child');
  fs.mkdirSync(sub, { recursive: true });
  fs.symlinkSync(sibling, alias, win ? 'junction' : 'dir');
  assert.equal(overlaps(alias, sibling, 'darwin'), true);
  assert.equal(overlaps(alias, sub, 'darwin'), true);
  assert.equal(overlaps(sub, alias, 'darwin'), true);
  assert.equal(overlaps(cwd, sub, 'darwin'), false);
  assert.equal(overlaps(path.join(dir, 'missing-workspace'), sibling, 'darwin'), false);
  assert.equal(overlaps(alias, sub, 'linux'), false);
  const { task } = create();
  register(dir, task, 'original');
  fs.rmdirSync(cwd);
  fs.symlinkSync(sibling, cwd, win ? 'junction' : 'dir');
  assert.equal(overlaps(cwd, sibling, 'darwin'), true);
  assert.throws(() => lookup(dir, 'agy', 'original', workspace(cwd)), codeIs('CONVERSATION_WORKSPACE_MISMATCH'));
});

if (process.platform === 'darwin') {
  test('Darwin 仅信任首级 /tmp 与 /var 系统别名，后续链接和替换后的别名均拒绝', t => {
    const { config, dir } = fixture(t);
    assert.equal(config.stateDir.startsWith('/private/tmp/'), true);
    const alias = config.stateDir.slice('/private'.length);
    assert.equal(checkStatePath(alias), config.stateDir);
    assert.equal(checkJobsDir(alias), dir);
    assert.equal(directory({ ...config, stateDir: alias }), dir);
    assert.equal(checkStatePath('/var/' + randomUUID()), '/private/var');
    assert.throws(() => checkStatePath(alias, 'linux'), codeIs('STATE_DIR_UNAVAILABLE'));
    const link = path.join(path.dirname(alias), 'user-link');
    fs.symlinkSync(config.stateDir, link);
    const stateDir = path.join(link, 'subdir');
    assert.throws(() => checkStatePath(stateDir), codeIs('STATE_DIR_UNAVAILABLE'));
    assert.throws(() => checkJobsDir(stateDir), codeIs('STATE_DIR_UNAVAILABLE'));
    assert.throws(() => directory({ ...config, stateDir }), codeIs('STATE_DIR_UNAVAILABLE'));
    assert.ok(!fs.existsSync(path.join(config.stateDir, 'subdir')));
    const readlink = t.mock.method(fs, 'readlinkSync', () => 'private/tmp/../other');
    assert.throws(() => checkStatePath(alias), codeIs('STATE_DIR_UNAVAILABLE'));
    assert.throws(() => checkStatePath('/var/' + randomUUID()), codeIs('STATE_DIR_UNAVAILABLE'));
    assert.equal(checkStatePath('/tmpfoo-' + randomUUID() + '/dir'), '/');
    assert.equal(readlink.mock.callCount(), 2);
  });

  test('Darwin 仅允许当前用户所有且非全局可写的 /private/tmp 项目，保护系统和 Homebrew', t => {
    for (const root of ['/private', '/private/tmp', '/private/etc', '/private/var', '/private/var/folders',
      '/private/tmpfoo/a', '/Applications', '/Applications/a', '/opt/homebrew', '/opt/homebrew/bin']) {
      assert.equal(validateWorkspaceSafety(root).safe, false, root);
    }
    const root = fs.mkdtempSync('/private/tmp/acb-safe-');
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const child = path.join(root, 'child');
    fs.mkdirSync(child);
    assert.equal(workspace(child), child);
    assert.equal(workspace(root.slice('/private'.length)), root);
    fs.chmodSync(root, 0o707);
    assert.throws(() => workspace(child), codeIs('INVALID_WORKSPACE'));
    fs.chmodSync(root, 0o700);
    assert.ok(process.getuid);
    t.mock.method(process as { getuid(): number }, 'getuid', () => fs.statSync(root).uid + 1);
    assert.throws(() => workspace(child), codeIs('INVALID_WORKSPACE'));
  });
}

test('S01 目录真实路径、锁退出、会话 256 字符与分端 SHA-256 绑定', t => {
  const { cwd, dir, create } = fixture(t);
  assert.equal(path.basename(dir), 'jobs-v1');
  assert.throws(() => workspace(path.parse(cwd).root), codeIs('INVALID_WORKSPACE'));
  assert.throws(() => coordinate(dir, () => { throw new Error('inside'); }), /inside/);
  assert.ok(!fs.existsSync(path.join(dir, 'guard')));
  const id = 'A_-b'.repeat(64);
  for (const backend of ['codex', 'agy'] as const) {
    const { task } = create({ backend, model: backend });
    register(dir, task, id);
    const digest = createHash('sha256').update(backend + '\0' + id).digest('hex');
    assert.equal(sessionFile(dir, backend, id), path.join(dir, 'session-' + digest + '.json'));
    assert.equal(lookup(dir, backend, id, cwd).model, backend);
    assert.throws(() => lookup(dir, backend, id, path.join(cwd, 'sub')), codeIs('CONVERSATION_WORKSPACE_MISMATCH'));
  }
  assert.throws(() => lookup(dir, 'agy', id + 'a', cwd), codeIs('INVALID_ARGUMENT'));
  write(sessionFile(dir, 'agy', id), lookup(dir, 'codex', id, cwd));
  assert.throws(() => lookup(dir, 'agy', id, cwd), codeIs('CONVERSATION_RECORD_INVALID'));
});

test('S02 查询、等待、取消和列表按后端隔离。摘要、中止和校验异常均不能领取', async t => {
  const { cwd, config, create } = fixture(t);
  const foreign = create({ backend: 'codex' }), own = create({ status: 'SUCCESS', finishedAt: Date.now(), response: 'done' });
  const task_id = foreign.task.taskId;
  for (const response of await Promise.all([taskStatus(config, 'agy', { task_id }), waitTask(config, 'agy', { task_id }),
    cancelTask(config, 'agy', task_id)])) {
    assert.equal(response.errorCode, 'TASK_NOT_FOUND');
    assert.ok(!JSON.stringify(response).includes(task_id));
  }
  assert.ok(!fs.existsSync(foreign.file + '.cancel'));
  publish(own.file + '.stopped', own.task.token);
  const list = () => taskStatus(config, 'agy', { view: 'tasks', workspace_dir: cwd });
  const ids = (await list()).tasks as { taskId: string }[];
  assert.deepEqual(ids.map(task => task.taskId), [own.task.taskId]);
  const args = { task_id: own.task.taskId };
  const brief = await waitTask(config, 'agy', args);
  assert.equal(brief.summary, true);
  assert.equal(brief.response, undefined);
  await taskStatus(config, 'agy', args, AbortSignal.abort());
  const rejected = await taskStatus(config, 'agy', args, undefined, undefined, () => { throw new Error('bad validation'); });
  assert.equal(rejected.status, 'FAILED');
  assert.ok(!fs.existsSync(own.file + '.collected'));
  const full = await taskStatus(config, 'agy', args);
  assert.equal(full.response, 'done');
  assert.ok(fs.existsSync(own.file + '.collected'));
  assert.deepEqual((await list()).tasks, []);
  assert.equal((await taskStatus(config, 'agy', args)).response, 'done');
});

test('S03 小于 200 条时仍按 backend 各保留最近 100 条，未确认任务不清理', t => {
  const { dir, create } = fixture(t);
  const completed = (backend: BackendId, index: number) => {
    const d = create({ backend, status: 'SUCCESS', finishedAt: 1000 + index });
    publish(d.file + '.stopped', d.task.token);
    return d.file;
  };
  const agy = Array.from({ length: 101 }, (_, i) => completed('agy', i));
  const codex = completed('codex', 0);
  const pending = create({ backend: 'codex', status: 'SUCCESS', finishedAt: 1 });
  assert.equal(pruneTasks(dir), 1);
  assert.ok(!readTask(agy[0]) && readTask(agy[1]) && readTask(codex));
  for (let i = 1; i <= 101; ++i) completed('codex', i);
  assert.equal(pruneTasks(dir), 2);
  assert.ok(!readTask(codex) && readTask(pending.file));
  const records = fs.readdirSync(dir).filter(name => name.endsWith('.json')).map(name => readTask(path.join(dir, name.slice(0, -5)))!);
  assert.equal(records.filter(task => task.backend === 'agy').length, 100);
  assert.equal(records.filter(task => task.backend === 'codex').length, 101);
});

test('S04 删除正文故障留下 .pruning 和结算凭据，重试可完成，票据后端必须匹配', t => {
  const { dir, create } = fixture(t);
  const { file, task, binding } = create({ status: 'FAILED', finishedAt: Date.now() });
  publish(file + '.stopped', task.token);
  write(file + '.outcome', { kind: 'final', token: task.token, result: TerminalSnapshotSchema.parse(task) });
  write(file + '.pruning', { ...binding, backend: 'codex' });
  assert.equal(pruneTasks(dir, 0), 0);
  fs.unlinkSync(file + '.pruning');
  recoverExit(file, task);
  for (const suffix of ['.drain', '.drained', '.partial.md', '.guard.log']) {
    assert.ok(TASK_ARTIFACTS.some(item => item === suffix));
    fs.writeFileSync(file + suffix, 'evidence');
  }
  const rm = fs.rmSync;
  const mock = t.mock.method(fs, 'rmSync', (target: fs.PathLike, opts?: fs.RmOptions) => {
    if (target === file + '.json') throw ioError('EIO');
    return rm(target, opts);
  });
  assert.throws(() => pruneTasks(dir, 0), /EIO/);
  mock.mock.restore();
  assert.equal(bindingFor(file, '.pruning')?.backend, 'agy');
  for (const suffix of ['.json', '.outcome', '.recovered']) assert.ok(fs.existsSync(file + suffix));
  assert.equal(pruneTasks(dir), 1);
  assert.ok(!fs.readdirSync(dir).some(name => name.startsWith(task.taskId)));
});

test('S05 普通 ask 跟踪未提交仓库内同名文件的内容变化，Git 快照不刷新索引', async t => {
  const { cwd, create } = fixture(t);
  const git = (...args: string[]) => execFileSync('git', args, { cwd, windowsHide: true, stdio: 'pipe' });
  git('init', '-q');
  fs.writeFileSync(path.join(cwd, 'tracked.txt'), 'staged');
  git('add', '--', 'tracked.txt');
  const index = path.join(cwd, '.git', 'index'), before = fs.statSync(index).mtimeMs;
  const name = path.join(cwd, 'dirty.txt');
  fs.writeFileSync(name, 'before');
  const data = create({ readOnly: false });
  await execute(data, async () => { fs.writeFileSync(name, 'after-'); return { ...success }; });
  assert.equal(data.task.readOnly, false);
  assert.equal(data.task.workspaceChanged, true);
  assert.deepEqual(data.task.workspaceChangeSummary, ['dirty.txt']);
  assert.equal(fs.statSync(index).mtimeMs, before);
  const code = create({ mode: 'code' });
  await execute(code, async () => { fs.writeFileSync(name, 'again'); return { ...success }; });
  assert.equal(code.task.workspaceChanged, undefined);
});

test('S06 保存失败不增加内存 revision，进度候选未确认时清除且不登记会话', async t => {
  const { create, dir } = fixture(t);
  const data = create();
  const rename = t.mock.method(fs, 'renameSync', () => { throw ioError('ENOSPC'); });
  assert.throws(() => save(data.file, data.task), /ENOSPC/);
  rename.mock.restore();
  assert.equal(data.task.revision, 1);
  assert.equal(readTask(data.file)?.revision, 1);
  await execute(data, async (_c, _m, _p, ctx) => {
    ctx.report({ kind: 'progress', progress: { phase: 'ANALYZING', files: 1, commands: 0,
      startPending: true, conversationId: 'candidate', partialResponse: 'private' } });
    return { executionStarted: true, status: 'FAILED', errorCode: 'TURN_START_UNCONFIRMED', response: 'private' };
  });
  assert.equal(data.task.conversationId, undefined);
  assert.equal(data.task.partialResponse, undefined);
  assert.equal(data.task.executionStarted, false);
  assert.equal(data.task.managedProcess, 'UNKNOWN');
  assert.ok(!fs.existsSync(sessionFile(dir, 'agy', 'candidate')));
});

test('R01 违规即时独占，进度写入异常、取消和普通终态均不能覆盖，保留完整 CLI 数据', async t => {
  const { create, config } = fixture(t);
  for (const status of ['SUCCESS', 'TIMEOUT', 'CANCELLED', 'FAILED'] as const) {
    const data = create({ readOnly: true });
    const { task, file } = data;
    fs.writeFileSync(file + '.guard.log', 'evidence');
    fs.writeFileSync(file + '.partial.md', 'partial');
    await execute(data, async (_c, _m, _p, ctx) => {
      if (status === 'CANCELLED') {
        const mock = t.mock.method(fs, 'renameSync', () => { throw ioError('ENOSPC'); });
        ctx.report({ kind: 'progress', progress: { files: 1, commands: 2, phase: 'ANALYZING' } });
        mock.mock.restore();
        assert.ok(ctx.signal.aborted);
      }
      ctx.report({ kind: 'violation', errorCode: 'READONLY_VIOLATION', errorMessage: 'first' });
      assert.equal(OutcomeSchema.parse(read(file + '.outcome')).kind, 'violation-observed');
      ctx.report({ kind: 'violation', errorCode: 'READONLY_VIOLATION', errorMessage: 'second' });
      write(file + '.cancel', { token: task.token, time: Date.now() });
      return { executionStarted: true, status, response: 'body', usage: { total: 42 }, cliStatus: 'DONE',
        cliPermissionMode: 'plan', stderrTail: 'diagnostic', processExitCode: 2, errorCode: 'CLI_ERROR' };
    });
    const proof = readOutcome(file, task.token);
    assert.ok(proof?.kind === 'final');
    assert.equal(proof.result.errorCode, 'READONLY_VIOLATION');
    publish(file + '.stopped', task.token);
    const result = await taskStatus(config, task.backend, { task_id: task.taskId });
    assert.equal(result.status, 'FAILED');
    assert.equal(result.errorMessage, 'first');
    assert.equal(result.response, 'body');
    assert.equal(result.cliStatus, 'DONE');
    assert.equal(result.cliPermissionMode, 'plan');
    assert.equal(result.stderrTail, 'diagnostic');
    assert.equal(result.processExitCode, 2);
    assert.deepEqual(result.usage, { total: 42 });
    assert.ok(fs.existsSync(file + '.guard.log') && fs.existsSync(file + '.partial.md'));
  }
});

test('R01 final 落盘后正文写入失败，观察者恢复 SUCCESS。已恢复结果优先于后来的 .outcome', async t => {
  const { create, config } = fixture(t);
  const data = create(), { file, task } = data;
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (src: fs.PathLike, dst: fs.PathLike) => {
    if (dst === file + '.json' && fs.existsSync(file + '.outcome')) throw ioError('ENOSPC');
    rename(src, dst);
  });
  await assert.rejects(execute(data, async () => {
    fs.writeFileSync(file + '.guard.log', 'proof');
    fs.writeFileSync(file + '.partial.md', 'body');
    write(file + '.cancel', { token: task.token, time: Date.now() });
    return { ...success, usage: { total: 12 }, cliStatus: 'DONE' };
  }), /ENOSPC/);
  mock.mock.restore();
  const persisted = readTask(file)!;
  assert.equal(persisted.status, 'RUNNING');
  assert.equal(persisted.revision, task.revision);
  assert.equal(readOutcome(file, task.token)?.kind, 'final');
  assert.ok(fs.existsSync(file + '.guard.log') && fs.existsSync(file + '.partial.md'));
  publish(file + '.stopped', task.token);
  const recovered = await taskStatus(config, 'agy', { task_id: task.taskId });
  assert.equal(recovered.status, 'SUCCESS');
  assert.equal(recovered.response, 'done');
  assert.deepEqual(recovered.usage, { total: 12 });
  assert.ok(fs.existsSync(file + '.recovered'));
  assert.ok(!fs.existsSync(file + '.guard.log') && !fs.existsSync(file + '.partial.md'));
  write(file + '.outcome', { kind: 'violation-observed', token: task.token, observedAt: Date.now(),
    errorCode: 'READONLY_VIOLATION', errorMessage: 'conflict' });
  fs.writeFileSync(file + '.guard.log', 'conflicting evidence');
  assert.equal(recoverExit(file, persisted).status, 'SUCCESS');
  assert.equal((await taskStatus(config, 'agy', { task_id: task.taskId })).status, 'SUCCESS');
  assert.ok(fs.existsSync(file + '.guard.log'));
});

test('R01 替换 final 途中失败保留首份违规凭据，退出推断仅在无凭据时使用', async t => {
  const { create } = fixture(t);
  const data = create(), { file, task } = data;
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (src: fs.PathLike, dst: fs.PathLike) => {
    if (dst === file + '.outcome') throw ioError('EIO');
    rename(src, dst);
  });
  await assert.rejects(execute(data, async (_c, _m, _p, ctx) => {
    ctx.report({ kind: 'violation', errorCode: 'READONLY_VIOLATION', errorMessage: 'locked' });
    write(file + '.cancel', { token: task.token, time: task.startedAt });
    return { ...success };
  }), /EIO/);
  mock.mock.restore();
  publish(file + '.stopped', task.token);
  assert.equal(recoverExit(file, readTask(file)!).errorCode, 'READONLY_VIOLATION');
  for (const code of ['TIMEOUT', 'CANCELLED', 'WORKER_INTERRUPTED']) {
    const item = create({ deadline: code === 'TIMEOUT' ? Date.now() - 1000 : undefined });
    if (code === 'CANCELLED') write(item.file + '.cancel', { token: item.task.token, time: item.task.startedAt });
    publish(item.file + '.stopped', item.task.token);
    assert.equal(recoverExit(item.file, item.task).errorCode, code);
    write(item.file + '.cancel', { token: randomUUID(), time: item.task.startedAt });
    assert.equal(recoverExit(item.file, item.task).errorCode, code);
  }
});

test('R01 损坏或 token 不符的 .outcome 不会退化为中断或成功，错误的恢复版本也拒绝', async t => {
  const { config, create } = fixture(t);
  for (const raw of ['{', '{}', JSON.stringify({ token: randomUUID(), kind: 'violation-observed', observedAt: 1,
    errorCode: 'READONLY_VIOLATION', errorMessage: 'foreign' })]) {
    const { file, task } = create();
    fs.writeFileSync(file + '.outcome', raw);
    publish(file + '.stopped', task.token);
    const result = await taskStatus(config, 'agy', { task_id: task.taskId });
    assert.equal(result.errorCode, 'TASK_RECORD_INVALID');
    assert.ok(!fs.existsSync(file + '.recovered'));
    assert.ok(!fs.existsSync(file + '.collected'));
  }
  const { file, task } = create();
  publish(file + '.stopped', task.token);
  recoverExit(file, task);
  assert.throws(() => recoverExit(file, { ...task, revision: task.revision + 1 }), codeIs('TASK_RECORD_INVALID'));
});

if (win) test('W06/W10 真实 Supervisor 在 Unicode TEMP 下拒绝伪造取消，有效取消撤回后仍执行 15 秒硬截止',
  { timeout: 52000 }, async t => {
    const { dir, create } = fixture(t);
    const { task, file } = create({ armed: false });
    const temp = path.join(dir, '临时🧪');
    fs.mkdirSync(temp);
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},46000)'], { stdio: 'ignore', windowsHide: true });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
    await once(child, 'spawn');
    const created = captureCreatedAt(child.pid!);
    assert.ok(created);
    const host = "const r=require('node:child_process').spawnSync(process.argv[1],process.argv.slice(2),{windowsHide:true});process.exitCode=r.status??1";
    const ps = path.join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    write(file + '.cancel', { token: randomUUID(), time: task.startedAt });
    const { pid, createdAt } = await startWindowsWorker(process.execPath, ['-e', host, ps, '-NoProfile', '-NonInteractive',
      '-EncodedCommand', Buffer.from(supervisor, 'utf16le').toString('base64')], dir, {
      ...process.env, TEMP: temp, TMP: temp, LOCALAPPDATA: path.dirname(dir),
      ACB_PID: String(child.pid), ACB_CREATED: created, ACB_FILE: file, ACB_TOKEN: task.token,
      ACB_STARTED: String(task.startedAt), ACB_DEADLINE: '0'
    });
    assert.equal(identityState(pid, createdAt), 'ALIVE');
    const awaitReceipt = async (suffix: string, budget: number) => {
      const end = Date.now() + budget;
      while (!hasToken(file + suffix, task.token) && Date.now() < end) await sleep(50);
      assert.ok(hasToken(file + suffix, task.token), suffix);
    };
    await awaitReceipt('.armed', 8000);
    await sleep(15_250);
    assert.equal(child.exitCode, null);
    assert.ok(!fs.existsSync(file + '.stopped'));
    const started = Date.now();
    write(file + '.cancel', { time: started, token: task.token });
    await sleep(450);
    write(file + '.cancel', { time: task.startedAt - 1, token: task.token });
    await awaitReceipt('.stopped', 18500);
    assert.ok(Date.now() - started >= 14900);
    assert.equal(identityState(child.pid!, created), 'EXITED');
    const supEnd = Date.now() + 5000;
    while (identityState(pid, createdAt) !== 'EXITED' && Date.now() < supEnd) await sleep(50);
    assert.equal(identityState(pid, createdAt), 'EXITED');
  });

test('R01 恢复快照不能复活未确认轮次的候选会话和文字', async t => {
  const { config, create } = fixture(t);
  const data = create(), { file, task } = data;
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (src: fs.PathLike, dst: fs.PathLike) => {
    if (dst === file + '.json' && fs.existsSync(file + '.outcome')) throw ioError('ENOSPC');
    rename(src, dst);
  });
  await assert.rejects(execute(data, async (_c, _m, _p, ctx) => {
    ctx.report({ kind: 'progress', progress: { files: 1, commands: 0, phase: 'ANALYZING', startPending: true,
      conversationId: 'candidate', partialResponse: 'unconfirmed' } });
    return { status: 'FAILED', executionStarted: false, errorCode: 'TURN_START_UNCONFIRMED' };
  }), /ENOSPC/);
  mock.mock.restore();
  assert.equal(readTask(file)?.conversationId, 'candidate');
  publish(file + '.stopped', task.token);
  const observed = await taskStatus(config, 'agy', { task_id: task.taskId });
  assert.equal(observed.errorCode, 'TURN_START_UNCONFIRMED');
  assert.equal(observed.conversationId, undefined);
  assert.equal(observed.partialResponse, undefined);
});

test('R01 旧 revision 不得抢先固化恢复结果', t => {
  const { file, task } = fixture(t).create();
  const stale = readTask(file)!;
  save(file, task);
  publish(file + '.stopped', task.token);
  assert.throws(() => recoverExit(file, stale), codeIs('TASK_RECORD_INVALID'));
  assert.ok(!fs.existsSync(file + '.recovered'));
  assert.equal(recoverExit(file, task).errorCode, 'WORKER_INTERRUPTED');
});

test('W09 .armed 硬链接不能充当独立的 .stopped 凭据', async t => {
  const { config, create } = fixture(t);
  const { file, task } = create({ status: 'SUCCESS', finishedAt: Date.now() });
  if (!win) publish(file + '.armed', task.token);
  fs.linkSync(file + '.armed', file + '.stopped');
  const result = await taskStatus(config, task.backend, { task_id: task.taskId });
  assert.equal(result.status, 'RUNNING');
  assert.equal(pruneTasks(path.dirname(file), 0), 0);
});

test('等待 revision 变化后立即返回，等待者撤销不取消任务，主动取消才写有效标记', async t => {
  const { create, config } = fixture(t);
  const { task, file } = create();
  const task_id = task.taskId;
  const revisions: number[] = [];
  const update = await taskStatus(config, task.backend, { task_id, wait_for: 'revision', wait_ms: 3000 }, undefined, result => {
    revisions.push(Number(result.revision));
    if (revisions.length === 1) save(file, task);
  });
  assert.equal(update.revision, 2);
  assert.deepEqual(revisions, [1, 2]);
  const controller = new AbortController();
  const aborted = await waitTask(config, task.backend, { task_id }, controller.signal, () => controller.abort());
  assert.equal(aborted.status, 'RUNNING');
  assert.ok(!fs.existsSync(file + '.cancel'));
  const result = await cancelTask(config, task.backend, task_id, undefined, info => {
    if (info.status !== 'RUNNING') return;
    assert.equal(stopReason(file, task), 'CANCELLED');
    const request = read(file + '.cancel') as { time: number };
    publish(file + '.stopped', task.token);
    fs.utimesSync(file + '.stopped', new Date(), new Date(request.time + 100));
  });
  assert.equal(result.status, 'CANCELLED');
  assert.ok(fs.existsSync(file + '.collected'));
});

test('取消及执行超时先于接单，均不启动 CLI。排空失败不能结算成功', async t => {
  const { create } = fixture(t);
  for (const status of ['TIMEOUT', 'CANCELLED'] as const) {
    const data = create({ armed: false, deadline: status === 'TIMEOUT' ? Date.now() - 50 : undefined });
    if (status === 'CANCELLED') write(data.file + '.cancel', { token: data.task.token, time: data.task.startedAt });
    let started = false;
    await execute(data, async () => { started = true; return { ...success }; });
    assert.equal(started, false);
    assert.equal(data.task.status, status);
    assert.equal(data.task.executionStarted, false);
  }
  const data = create();
  await execute(data, async () => {
    publish(data.file + '.drain', randomUUID());
    return { ...success };
  });
  assert.equal(data.task.status, 'FAILED');
  assert.equal(data.task.errorCode, 'PROCESS_TERMINATION_UNCONFIRMED');
});

if (win) test('W04 预查后会话被换绑及 .workspace 发布失败均回滚，待命 worker 没有接单入口', async t => {
  const { dir, config, input, cwd, create } = fixture(t);
  const createdAt = requireSelfIdentity();
  const { task } = create({ status: 'SUCCESS', finishedAt: Date.now() });
  register(dir, task, 'original');
  publish(path.join(dir, task.taskId) + '.stopped', task.token);
  registerBackend('agy', async () => backend('agy'));
  let changes = true;
  t.mock.method(childProcess, 'execFile', (...args: unknown[]) => {
    if (changes) write(sessionFile(dir, 'agy', 'original'), { backend: 'agy', conversationId: 'original', workspaceDir: path.dirname(cwd) });
    const cb = args.at(-1) as (err: null, value: string) => void;
    cb(null, JSON.stringify({ pid: process.pid, createdAt }));
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const files = fs.readdirSync(dir);
  const mismatch = await submitTask(config, 'agy', 'ask', { ...input, conversation_id: 'original', async_mode: true });
  assert.equal(mismatch.errorCode, 'CONVERSATION_WORKSPACE_MISMATCH');
  assert.deepEqual(fs.readdirSync(dir), files);
  changes = false;
  const link = fs.linkSync;
  t.mock.method(fs, 'linkSync', (a: string, b: string) => {
    if (b.endsWith('.workspace')) throw ioError('EACCES');
    return link(a, b);
  });
  const failed = await submitTask(config, 'agy', 'ask', { ...input, async_mode: true });
  assert.equal(failed.errorCode, 'STATE_UNAVAILABLE');
  assert.deepEqual(fs.readdirSync(dir), files);
});

test('L02 已核实令牌后再次读取 stat 被拒绝时，不能按无关进程跳过', t => {
  const { file, task } = fixture(t).create({ jobToken: randomUUID() });
  const { io } = fakeProc(task);
  const read = io.read;
  let stats = 0;
  io.read = (pid, name) => {
    if (pid === 232301 && name === 'stat' && ++stats % 2 === 0) throw ioError('EPERM');
    return read(pid, name);
  };
  assert.equal(confirmPosixStop(file, task, true, io), false);
  assert.ok(!fs.existsSync(file + '.stopped'));
});

test('worker 保留 registerSession 返回的实际模型和强度，未返回 cliMode 时沿用预检结算值', async t => {
  const { dir, create, cwd } = fixture(t);
  const data = create({ model: 'requested', effort: 'low' });
  await execute(data, async (_c, _m, _p, ctx) => {
    ctx.registerSession('accepted', { model: 'effective', effort: 'high' });
    return { ...success, conversationId: 'accepted', model: undefined, effort: undefined, cliMode: undefined };
  });
  assert.equal(data.task.cliMode, 'plan');
  assert.equal(data.task.model, 'effective');
  assert.equal(data.task.effort, 'high');
  assert.deepEqual(lookup(dir, 'agy', 'accepted', cwd),
    { backend: 'agy', workspaceDir: cwd, conversationId: 'accepted', model: 'effective', effort: 'high' });
});

test('P1-1/P1-2 状态目录拒绝中间符号链接祖先与 POSIX 过宽权限', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-sec-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const target = path.join(root, 'target'), link = path.join(root, 'link');
  fs.mkdirSync(target);
  fs.symlinkSync(target, link, win ? 'junction' : 'dir');
  const nested = path.join(link, 'nested');
  const cfg = (stateDir: string): Config => ({ stateDir, schemaVersion: 1,
    codex: { defaultAutoApprove: false }, agy: { defaultAutoApprove: true } });
  assert.throws(() => directory(cfg(nested)), codeIs('STATE_DIR_UNAVAILABLE'));
  assert.ok(!fs.existsSync(path.join(target, 'nested')));
  fs.mkdirSync(path.join(target, 'existing'));
  assert.throws(() => checkStatePath(path.join(link, 'existing')), codeIs('STATE_DIR_UNAVAILABLE'));
  const looseDir = path.join(root, 'loose');
  fs.mkdirSync(looseDir);
  if (!win) {
    fs.chmodSync(looseDir, 0o755);
    assert.throws(() => directory(cfg(looseDir)), codeIs('STATE_DIR_UNAVAILABLE'));
  } else {
    const orig = fs.lstatSync;
    const mock = t.mock.method(fs, 'lstatSync', (p: fs.PathLike, opts?: fs.StatSyncOptions) => {
      const s = orig(p, opts as fs.StatSyncOptions & { throwIfNoEntry: false });
      if (s && path.resolve(String(p)) === path.resolve(looseDir)) {
        return Object.assign(Object.create(Object.getPrototypeOf(s)), s, { mode: 0o40755 });
      }
      return s;
    });
    assert.throws(() => checkStatePath(looseDir, 'linux'), codeIs('STATE_DIR_UNAVAILABLE'));
    mock.mock.restore();
  }
});

test('P2-2/P2-3 伪造 .collected 不隐藏未领取任务，已有占用时不启动待命 worker', async t => {
  const { cwd, config, input, create } = fixture(t);
  const done = create({ status: 'SUCCESS', finishedAt: Date.now(), response: 'ready' });
  publish(done.file + '.stopped', done.task.token);
  fs.writeFileSync(done.file + '.collected', '');
  assert.equal(isCollected(done.file, done.task.token), false);
  assert.equal(((await taskStatus(config, 'agy', { view: 'tasks', workspace_dir: cwd })).tasks as unknown[]).length, 1);
  write(done.file + '.collected', { token: randomUUID() });
  assert.equal(isCollected(done.file, done.task.token), false);
  assert.equal(((await taskStatus(config, 'agy', { view: 'tasks', workspace_dir: cwd })).tasks as unknown[]).length, 1);
  write(done.file + '.collected', { token: done.task.token });
  assert.equal(isCollected(done.file, done.task.token), true);
  assert.equal(((await taskStatus(config, 'agy', { view: 'tasks', workspace_dir: cwd })).tasks as unknown[]).length, 0);

  const running = create({ status: 'RUNNING' });
  registerBackend('agy', async () => backend('agy'));
  const execMock = t.mock.method(childProcess, 'execFile', () => { throw new Error('should not spawn standby worker'); });
  const spawnMock = t.mock.method(childProcess, 'spawn', () => { throw new Error('should not spawn standby worker'); });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const busy = await submitTask(config, 'agy', 'ask', { ...input, async_mode: true });
  assert.equal(busy.errorCode, 'WORKSPACE_BUSY');
  assert.ok(String(busy.error).includes(running.task.taskId));
  assert.equal(execMock.mock.callCount(), 0);
  assert.equal(spawnMock.mock.callCount(), 0);
});

test('F1/F3 祖先并发替换为链接被拦截、jobs-v1 过宽权限被拒绝、abortWindowsWorker 吞掉异步 spawn 错误', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-f13-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const holder = path.join(root, 'holder'), evil = path.join(root, 'evil'), stateDir = path.join(holder, 'state');
  fs.mkdirSync(holder); fs.mkdirSync(evil);
  const orig = fs.lstatSync;
  let swapped = false;
  const swapMock = t.mock.method(fs, 'lstatSync', (p: fs.PathLike, opts?: fs.StatSyncOptions) => {
    const resolved = path.resolve(String(p));
    if (!swapped && resolved === path.join(stateDir, 'jobs-v1')) {
      swapped = true;
      fs.rmSync(holder, { recursive: true, force: true });
      fs.symlinkSync(evil, holder, win ? 'junction' : 'dir');
    }
    return orig(p, opts as fs.StatSyncOptions & { throwIfNoEntry: false });
  });
  const cfg: Config = { stateDir, schemaVersion: 1, codex: { defaultAutoApprove: false }, agy: { defaultAutoApprove: true } };
  assert.throws(() => directory(cfg), codeIs('STATE_DIR_UNAVAILABLE'));
  assert.ok(!fs.existsSync(path.join(evil, 'state')));
  swapMock.mock.restore();

  const goodState = path.join(root, 'good'), goodJobs = path.join(goodState, 'jobs-v1');
  fs.mkdirSync(goodJobs, { recursive: true });
  if (!win) {
    fs.chmodSync(goodState, 0o700);
    fs.chmodSync(goodJobs, 0o755);
    assert.throws(() => directory({ ...cfg, stateDir: goodState }), codeIs('STATE_DIR_UNAVAILABLE'));
  } else {
    const jobsMock = t.mock.method(fs, 'lstatSync', (p: fs.PathLike, opts?: fs.StatSyncOptions) => {
      const s = orig(p, opts as fs.StatSyncOptions & { throwIfNoEntry: false });
      if (s && path.resolve(String(p)) === path.resolve(goodState)) return Object.assign(Object.create(Object.getPrototypeOf(s)), s, { mode: 0o40700 });
      if (s && path.resolve(String(p)) === path.resolve(goodJobs)) return Object.assign(Object.create(Object.getPrototypeOf(s)), s, { mode: 0o40755 });
      return s;
    });
    assert.throws(() => directory({ ...cfg, stateDir: goodState }, 'linux'), codeIs('STATE_DIR_UNAVAILABLE'));
    jobsMock.mock.restore();
  }

  const fakeChild = Object.assign(new EventEmitter(), { unref() { return this; } });
  const spawnMock = t.mock.method(childProcess, 'spawn', () => fakeChild as unknown as childProcess.ChildProcess);
  syncBuiltinESMExports();
  t.after(() => { spawnMock.mock.restore(); syncBuiltinESMExports(); });
  abortWindowsWorker(process.pid + 1, '12345');
  assert.ok(fakeChild.listenerCount('error') >= 1);
  assert.doesNotThrow(() => fakeChild.emit('error', ioError('EACCES')));
});

test('C1/M4 Supervisor 安全读取 .drain 且 worker 落盘前截断超长 response', async t => {
  assert.ok(!supervisor.includes('File.ReadAllText'));
  assert.ok(supervisor.includes('ReadSmall(file + ".drain", 128)'));
  const data = fixture(t).create();
  const huge = 'BEGIN:' + 'z'.repeat(600_000);
  await execute(data, async () => ({ ...success, response: huge }));
  assert.equal(data.task.status, 'SUCCESS');
  assert.equal(data.task.response?.length, 524_288);
  assert.ok(data.task.response?.startsWith('BEGIN:'));
  assert.ok(data.task.response?.endsWith('\n[响应过长已截断]'));
  const saved = readTask(data.file);
  assert.equal(saved?.response?.length, 524_288);
});
