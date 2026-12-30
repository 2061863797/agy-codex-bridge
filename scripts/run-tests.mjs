import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const testDir = path.join(root, 'test');
const files = fs.existsSync(testDir)
  ? fs.readdirSync(testDir).filter(name => name.endsWith('.test.ts')).sort().map(name => path.join('test', name))
  : [];
if (!files.length) throw new Error('未找到测试文件');

// 隔离临时主目录与本地配置目录，确保单元测试（含只读守卫与独立 worker）绝不污染宿主用户环境。
const darwin = process.platform === 'darwin';
const home = fs.mkdtempSync(path.join(darwin ? '/private/tmp' : os.tmpdir(), 'acb-test-home-'));
try {
  const localAppData = path.join(home, 'AppData', 'Local');
  if (process.platform === 'win32') fs.mkdirSync(localAppData, { recursive: true });
  else fs.chmodSync(home, 0o700);
  if (darwin) fs.mkdirSync(path.join(home, 'tmp'), { mode: 0o700 });
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    ...(darwin ? { TMPDIR: path.join(home, 'tmp') } : {}),
    ...(process.platform === 'win32' ? { LOCALAPPDATA: localAppData } : {}),
    AGY_CODEX_BRIDGE_CONFIG: undefined,
    AGY_CODEX_BRIDGE_STATE_DIR: undefined,
    AGY_CODEX_BRIDGE_CODEX_PATH: undefined,
    AGY_CODEX_BRIDGE_AGY_PATH: undefined,
    AGY_CODEX_BRIDGE_SKIP_AGY_VERSION_CHECK: undefined,
    AGY_CODEX_BRIDGE_CHILD: undefined,
    AGY_CODEX_BRIDGE_READONLY: undefined,
    CODEX_FOR_AGY_CHILD: undefined,
    AGY_PATH: undefined,
    ANTIGRAVITY_MCP_READONLY: undefined
  };
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', '--test', '--test-concurrency=1', ...process.argv.slice(2), ...files],
    { stdio: 'inherit', cwd: root, windowsHide: true, env }
  );
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
}
