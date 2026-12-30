import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

interface PackageModule {
  packagePlugins(outputDir?: string): { directory: string; zip: string; zipBytes: number; bundledPackages: number };
  verifyExistingBundle(output: string, name: string, expectedVersion: string): boolean;
}
interface ZipModule {
  parseZipEntries(zipPath: string): { buf: Buffer; entries: Array<{ name: string; crc: number; size: number }> };
}

const root = fileURLToPath(new URL('../', import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { name: string; version: string };

test('安装器离线检查参数、旧市场和插件冲突、显式路径及升级失败恢复', t => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "acb-安装 ' ")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const bin = path.join(dir, 'bin'), previous = path.join(dir, '旧市场 dir'), log = path.join(dir, 'calls');
  fs.mkdirSync(bin);
  fs.mkdirSync(previous);
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const agy = path.join(bin, "手动 ' agy" + suffix);
  for (const file of [agy, path.join(bin, 'codex' + suffix)]) fs.writeFileSync(file, 'stub', { mode: 0o755 });
  for (const side of ['plugins', 'antigravity-plugin']) {
    const plugin = path.join(dir, side, pkg.name);
    fs.mkdirSync(path.join(plugin, 'runtime/dist'), { recursive: true });
    fs.writeFileSync(path.join(plugin, 'runtime/dist/index.js'), '');
    fs.writeFileSync(path.join(plugin, 'plugin.json'), '{}');
  }
  fs.copyFileSync(path.join(root, 'plugins-src/install.mjs'), path.join(dir, 'install.mjs'));
  const run = (scenario: string, ...options: string[]) => {
    fs.writeFileSync(log, '');
    const result = spawnSync(process.execPath, ['--import', new URL('./fixtures/mock-install.mjs', import.meta.url).href,
      'install.mjs', '--agy-path', agy, ...options], { cwd: dir, windowsHide: true, encoding: 'utf8', timeout: 10_000,
      env: { PATH: bin, HOME: dir, USERPROFILE: dir, SystemRoot: process.env.SystemRoot,
        AGY_CODEX_BRIDGE_AGY_PATH: path.join(dir, 'absent'), MOCK_INSTALL: scenario } });
    const calls = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as string[]);
    return { ...result, calls };
  };
  const preview = run('', '--dry-run', '--upgrade');
  assert.equal(preview.status, 0, preview.stderr);
  assert.deepEqual(preview.calls, []);
  assert.match(preview.stdout, /plugin marketplace remove/);
  assert.match(preview.stdout, /plugin uninstall/);
  const fresh = run('new');
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.ok(fresh.calls.every(call => !call.includes('remove') && !call.includes('uninstall')));
  assert.deepEqual(fresh.calls.slice(-2).map(call => call[2]), ['install', 'list']);
  assert.equal(run('', '--target', 'unknown').status, 1);
  assert.match(run('', '--target', 'codex').stderr, /--upgrade/);
  assert.match(run('', '--target', 'agy').stderr, /--upgrade/);
  for (const scenario of ['agy-for-codex-local', 'antigravity-local', 'legacy', 'invalid', 'validate']) {
    const result = run(scenario, '--upgrade');
    assert.equal(result.status, 1, scenario);
    assert.ok(result.calls.length > 0 && result.calls.every(call => ['list', 'validate'].includes(call[2] === 'marketplace' ? call[3] : call[2])));
    if (scenario.endsWith('-local')) assert.ok(result.stderr.includes(scenario));
    if (scenario === 'legacy') assert.match(result.stderr, /codex-for-agy/);
  }
  const codex = run('add', '--target', 'codex', '--upgrade');
  assert.equal(codex.status, 1);
  assert.match(codex.stderr, /已重新注册/);
  assert.deepEqual(codex.calls.slice(-3).map(call => call.slice(2)), [
    ['marketplace', 'remove', pkg.name + '-local'], ['marketplace', 'add', previous], ['add', pkg.name + '@' + pkg.name + '-local']
  ]);
  const failed = run('install', '--target', 'agy', '--upgrade');
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /手工重装/);
  assert.ok(failed.calls.every(call => call[0] === path.basename(agy)));
  const both = run('', '--upgrade');
  assert.equal(both.status, 0, both.stderr);
  assert.deepEqual(both.calls[1].slice(1, 5), ['plugin', 'validate', '--strict', '--json']);
  assert.deepEqual(both.calls.slice(-3).map(call => call[2]), ['uninstall', 'install', 'list']);
});

test('M05 package:plugin 双宿主独立运行时、UTF-8 ZIP 与跨平台离线 DryRun', async t => {
  const { packagePlugins, verifyExistingBundle } = await import(new URL('../scripts/package-plugin.mjs', import.meta.url).href) as PackageModule;
  const { parseZipEntries } = await import(new URL('../scripts/zip.mjs', import.meta.url).href) as ZipModule;
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-pkg-'));
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));

  const first = packagePlugins(outDir);
  assert.ok(fs.existsSync(first.directory));
  assert.ok(fs.existsSync(first.zip));
  assert.ok(first.zipBytes > 0);
  assert.ok(first.bundledPackages >= 2);

  // 1. 验证双并列插件根各自自包含 runtime 及精确 --target 隔离
  const codexRoot = path.join(first.directory, 'plugins', pkg.name);
  const agyRoot = path.join(first.directory, 'antigravity-plugin', pkg.name);
  assert.ok(fs.existsSync(path.join(first.directory, '.agents', 'plugins', 'marketplace.json')));
  assert.ok(fs.existsSync(path.join(codexRoot, 'runtime', 'dist', 'index.js')));
  assert.ok(fs.existsSync(path.join(codexRoot, 'runtime', 'node_modules', '@modelcontextprotocol', 'sdk')));
  assert.ok(fs.existsSync(path.join(agyRoot, 'runtime', 'dist', 'index.js')));
  assert.ok(fs.existsSync(path.join(agyRoot, 'runtime', 'node_modules', 'zod')));

  const codexMcp = JSON.parse(fs.readFileSync(path.join(codexRoot, 'mcp.json'), 'utf8')) as {
    mcpServers: Record<string, { args: string[] }>;
  };
  assert.deepEqual(codexMcp.mcpServers['agy-codex-bridge-agy'].args, ['${PLUGIN_ROOT}/runtime/dist/index.js', '--target', 'agy']);

  const agyMcp = JSON.parse(fs.readFileSync(path.join(agyRoot, 'mcp_config.json'), 'utf8')) as {
    mcpServers: Record<string, { args: string[]; timeoutSeconds: number; tools: Record<string, { background: string }> }>;
  };
  assert.deepEqual(agyMcp.mcpServers.codex.args, ['${PLUGIN_ROOT}/runtime/dist/index.js', '--target', 'codex']);
  assert.equal(agyMcp.mcpServers.codex.timeoutSeconds, -1);
  assert.equal(agyMcp.mcpServers.codex.tools.codex_wait.background, 'always');

  // 2. 验证 UTF-8 中文技能路径正确打入 ZIP 且双向校验通过
  const entries = parseZipEntries(first.zip).entries.map(e => e.name);
  assert.ok(entries.some(name => name.includes('codex-完美协作/SKILL.md')));
  for (const name of ['install.ps1', 'install.mjs', 'install.sh']) {
    assert.ok(entries.includes(path.basename(first.directory) + '/' + name), name);
  }
  const wrapper = fs.readFileSync(path.join(first.directory, 'install.sh'), 'utf8');
  assert.match(wrapper, /^#!\/bin\/sh\n/);
  assert.ok(!wrapper.includes('\r'));
  assert.equal(verifyExistingBundle(outDir, path.basename(first.directory), pkg.version), true);

  // 3. 重复打包可安全原子替换，篡改文件后拒绝覆盖，残留锁文件给出明确提示
  const second = packagePlugins(outDir);
  assert.equal(second.directory, first.directory);
  const lockFile = path.join(outDir, `.${path.basename(first.directory)}.lock`);
  fs.writeFileSync(lockFile, '');
  assert.throws(() => packagePlugins(outDir), new RegExp('发布锁.*' + path.basename(lockFile).replace('.', '\\.')));
  fs.rmSync(lockFile);
  fs.writeFileSync(path.join(first.directory, 'stray.txt'), 'tampered');
  assert.throws(() => verifyExistingBundle(outDir, path.basename(first.directory), pkg.version), /不在 ZIP 中/);
  fs.rmSync(path.join(first.directory, 'stray.txt'));

  // 4. 只预览宿主命令，测试不探测或使用用户登录态。
  const preview = (file: string, args: string[]) => {
    const result = spawnSync(file, args, { cwd: first.directory, encoding: 'utf8', windowsHide: true, timeout: 15_000 });
    assert.equal(result.status, 0, `${file}: ${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /--target agy/);
    assert.match(result.stdout, /--target codex/);
    assert.match(result.stdout, /plugin validate --strict --json/);
    assert.match(result.stdout, /plugin marketplace add/);
    assert.match(result.stdout, /DryRun/);
  };
  const args = ['--target', 'both', '--dry-run'];
  if (process.platform === 'win32') {
    const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    preview(ps, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'install.ps1', '-Target', 'Both', '-DryRun']);
    preview(process.execPath, ['install.mjs', ...args]);
  } else {
    preview('/bin/sh', ['./install.sh', ...args]);
  }
});
