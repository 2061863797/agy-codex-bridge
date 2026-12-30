import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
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
