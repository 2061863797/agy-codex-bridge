import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';
import { runDoctor } from '../src/doctor.js';
import { BRIDGE_CHILD_ENV, BRIDGE_READONLY_ENV, buildChildEnv, isRecursiveChildEnv, LEGACY_CODEX_CHILD_ENV } from '../src/shared/env.js';
import { clean, redact } from '../src/shared/sanitize.js';

test('config loads defaults and honors explicit overrides cleanly', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-cfg-'));
  try {
    const cfgFile = path.join(dir, 'config.json');
    const stateDir = path.join(dir, 'state');
    const agyExe = path.join(dir, 'agy.exe');
    fs.writeFileSync(cfgFile, JSON.stringify({
      schemaVersion: 1,
      stateDir,
      codex: { defaultModel: 'gpt-5-codex', defaultAutoApprove: false },
      agy: { defaultEffort: 'high', defaultAutoApprove: true }
    }));
    const cfg = loadConfig({ AGY_CODEX_BRIDGE_CONFIG: cfgFile, AGY_PATH: agyExe });
    assert.equal(cfg.stateDir, stateDir);
    assert.equal(cfg.codex.defaultModel, 'gpt-5-codex');
    assert.equal(cfg.codex.defaultAutoApprove, false);
    assert.equal(cfg.agy.defaultEffort, 'high');
    assert.equal(cfg.agy.defaultAutoApprove, true);
    assert.equal(cfg.agy.agyPath, agyExe);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('config rejects unknown fields and relative paths', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-cfg-bad-'));
  try {
    const cfgFile = path.join(dir, 'config.json');
    fs.writeFileSync(cfgFile, JSON.stringify({ unknownKey: 1 }));
    assert.throws(() => loadConfig({ AGY_CODEX_BRIDGE_CONFIG: cfgFile }), /INVALID_CONFIG/);
    assert.throws(() => loadConfig({ AGY_CODEX_BRIDGE_CONFIG: 'relative/config.json' }), /INVALID_CONFIG/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildChildEnv injects dual recursion flags and strips inherited control keys', () => {
  const env = buildChildEnv('agy', {
    PATH: 'C:\\Windows\\System32',
    ACB_LAUNCH_TOKEN: 'secret-launch',
    ANTIGRAVITY_MCP_READONLY: 'C:\\old-guard.log',
    AGY_CODEX_BRIDGE_READONLY: 'C:\\stale-guard.log'
  }, { extra: { [BRIDGE_READONLY_ENV]: 'C:\\new-guard.log' }, platform: 'win32' });
  assert.equal(env[BRIDGE_CHILD_ENV], '1');
  assert.equal(env[LEGACY_CODEX_CHILD_ENV], '1');
  assert.equal(env.ACB_LAUNCH_TOKEN, undefined);
  assert.equal(env.ANTIGRAVITY_MCP_READONLY, undefined);
  assert.equal(env[BRIDGE_READONLY_ENV], 'C:\\new-guard.log');
  assert.equal(isRecursiveChildEnv(env), true);
  assert.equal(isRecursiveChildEnv({ CODEX_FOR_AGY_CHILD: '1' }), true);
  assert.equal(isRecursiveChildEnv({}), false);
});

test('sanitize redacts credentials idempotently', () => {
  const raw = 'Authorization: Bearer sk-abcdefghijklmnop api_key="secret value"';
  const once = redact(raw);
  assert.ok(!once.includes('sk-abcdefghijklmnop'));
  assert.ok(!once.includes('secret value'));
  assert.equal(redact(once), once);
  assert.equal(clean(raw), once);
});

test('loadConfig honors passed USERPROFILE/HOME instead of global os.homedir', () => {
  const fakeHome = process.platform === 'win32' ? 'C:\\FakeBridgeUser' : '/tmp/fake-bridge-user';
  const cfg = loadConfig({ USERPROFILE: fakeHome, HOME: fakeHome });
  assert.ok(cfg.stateDir.startsWith(fakeHome), cfg.stateDir);
});

function doctorConfig(dir: string) {
  return loadConfig({ HOME: dir, USERPROFILE: dir, AGY_CODEX_BRIDGE_STATE_DIR: path.join(dir, 'state'),
    AGY_CODEX_BRIDGE_CODEX_PATH: fileURLToPath(new URL('./fixtures/mock-codex.mjs', import.meta.url)),
    AGY_CODEX_BRIDGE_AGY_PATH: fileURLToPath(new URL('./fixtures/mock-agy.mjs', import.meta.url)) });
}

test('runDoctor rejects unsupported platforms such as FreeBSD explicitly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-doc-'));
  try {
    const report = await runDoctor(doctorConfig(dir), 'all', { platform: 'freebsd', env: { HOME: dir, USERPROFILE: dir } });
    assert.equal(report.status, 'FAILED');
    assert.equal(report.errorCode, 'PLATFORM_UNSUPPORTED');
    const data = report.data as { platform: { ok: boolean; platform: string; errorCode: string } };
    assert.equal(data.platform.ok, false);
    assert.equal(data.platform.platform, 'freebsd');
    assert.equal(data.platform.errorCode, 'PLATFORM_UNSUPPORTED');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Darwin doctor 检查受限 ps 快照，探针失败时拒绝通过，三个平台均报告监护模式', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-doc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cfg = doctorConfig(dir), env = { ...process.env, HOME: dir, USERPROFILE: dir };
  const options = { env, platform: 'darwin' as const, languageMode: () => { throw new Error('不应探测 PowerShell'); } };
  const probe = process.pid + 1;
  if (process.platform !== 'darwin') {
    t.mock.method(childProcess, 'spawnSync', (file: string, args: string[], opts: childProcess.SpawnSyncOptions) => {
      assert.equal(file, '/bin/ps');
      assert.deepEqual(args, ['-A', '-o', 'pid=', '-o', 'pgid=', '-o', 'lstart=']);
      assert.deepEqual(opts.env, { LC_ALL: 'C', TZ: 'UTC0' });
      assert.ok(opts.timeout && opts.timeout <= 5000 && opts.maxBuffer && opts.maxBuffer <= 8 * 1024 * 1024);
      const stdout = [1, process.pid, probe].map(pid => `  ${pid} 1 Thu Jan  1 00:00:00 1970\n`).join('');
      return { pid: probe, stdout, stderr: '', status: 0 };
    });
  }
  for (const [platform, supervision] of [['darwin', 'process-group-experimental'], ['linux', 'procfs'], ['win32', 'job-object']] as const) {
    const report = await runDoctor(cfg, 'codex', { ...options, platform, ...(platform === 'win32' && { languageMode: () => 'FullLanguage' }) });
    assert.equal(report.status, 'SUCCESS', String(report.error));
    const data = report.data as { platform: { supervision: string }; powershell: { skipped?: boolean } };
    assert.equal(data.platform.supervision, supervision);
    if (platform !== 'win32') assert.equal(data.powershell.skipped, true);
  }
  t.mock.restoreAll();
  t.mock.method(childProcess, 'spawnSync', () => ({ error: new Error('timeout'), status: null }));
  const failed = await runDoctor(cfg, 'codex', options);
  assert.equal(failed.status, 'FAILED');
  assert.equal(failed.errorCode, 'JOB_UNAVAILABLE');
  assert.match(String(failed.error), /\/bin\/ps/);
});
