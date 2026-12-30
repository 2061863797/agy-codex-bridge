import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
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

function findHostAgy(): string | undefined {
  if (process.platform !== 'win32') return undefined;
  try {
    const out = execFileSync('where.exe', ['agy'], { encoding: 'utf8', windowsHide: true, timeout: 5000 }).trim();
    const first = out.split(/\r?\n/)[0]?.trim();
    if (first && fs.existsSync(first)) return first;
  } catch { /* ignore */ }
  const local = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe') : '';
  return local && fs.existsSync(local) ? local : undefined;
}

test('M05 package:plugin builds dual self-contained roots, valid UTF-8 ZIP, agy strict validate, and install -DryRun', {
  skip: process.platform !== 'win32'
}, async t => {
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

  // 4. 若本机已安装 agy CLI，真实运行 agy plugin validate --strict --json
  const agyExe = findHostAgy();
  if (agyExe) {
    const validate = spawnSync(agyExe, ['plugin', 'validate', '--strict', '--json', agyRoot], {
      encoding: 'utf8', windowsHide: true, timeout: 15_000
    });
    assert.equal(validate.status, 0, `agy plugin validate failed: ${validate.stdout}\n${validate.stderr}`);
  }

  // 5. 真实执行 install.ps1 -Target Both -DryRun
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const dryRun = spawnSync(ps, [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(first.directory, 'install.ps1'),
    '-Target', 'Both', '-DryRun'
  ], { encoding: 'utf8', windowsHide: true, timeout: 15_000 });
  assert.equal(dryRun.status, 0, `install.ps1 -DryRun failed: ${dryRun.stdout}\n${dryRun.stderr}`);
  assert.match(dryRun.stdout, /--target agy/);
  assert.match(dryRun.stdout, /--target codex/);
});
