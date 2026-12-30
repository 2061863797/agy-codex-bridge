import fs from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path, { win32 as winPath } from 'node:path';
import type { BackendId } from '../types.js';

export const BRIDGE_CHILD_ENV = 'AGY_CODEX_BRIDGE_CHILD';
export const LEGACY_CODEX_CHILD_ENV = 'CODEX_FOR_AGY_CHILD';
export const BRIDGE_JOB_TOKEN_ENV = 'AGY_CODEX_BRIDGE_JOB_TOKEN';
export const BRIDGE_READONLY_ENV = 'AGY_CODEX_BRIDGE_READONLY';
export const BRIDGE_LAUNCH_TOKEN_ENV = 'ACB_LAUNCH_TOKEN';

const INTERNAL_CONTROL_KEYS = [
  BRIDGE_LAUNCH_TOKEN_ENV,
  BRIDGE_JOB_TOKEN_ENV,
  BRIDGE_READONLY_ENV,
  'ANTIGRAVITY_MCP_READONLY',
  'AGY_MCP_JOB_TOKEN',
  BRIDGE_CHILD_ENV,
  LEGACY_CODEX_CHILD_ENV
] as const;

const CODEX_PARENT_KEYS = [
  'CODEX_THREAD_ID',
  'CODEX_SESSION_ID',
  'CODEX_MCP_PARENT_PID',
  'CODEX_MCP_PARENT_BINDING',
  'CODEX_APP_TOOLS_PIPE_PATH',
  'CODEX_INTERNAL_ORIGINATOR_OVERRIDE'
] as const;

const CODEX_DESKTOP_PROXY_KEYS = [
  'CODEX_WINDOWS_REGISTERED_CORE',
  'CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY',
  'CODEX_APP_RUNTIME_CLI_PATH'
] as const;

export function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const exact = env[name];
  if (exact?.trim()) return exact;
  const lower = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower && env[key]?.trim()) return env[key];
  }
  return undefined;
}

export function cliSearchDirs(env: NodeJS.ProcessEnv): string[] {
  const search = process.platform === 'win32' ? envValue(env, 'PATH') : env.PATH;
  const dirs = (search ?? '').split(path.delimiter).map(p => p.replace(/^"|"$/g, '')).filter(path.isAbsolute);
  if (process.platform === 'linux' || process.platform === 'darwin') {
    dirs.push(path.join(env.HOME || homedir(), '.local', 'bin'), '/usr/local/bin');
    if (process.platform === 'darwin') dirs.push('/opt/homebrew/bin');
  }
  return dirs;
}

export function executable(file: string): string | undefined {
  if (!path.isAbsolute(file)) return;
  try {
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return;
    if (process.platform !== 'win32' && !/\.[cm]?js$/i.test(file)) fs.accessSync(file, fs.constants.X_OK);
    return file;
  } catch { return undefined; }
}

export function deleteEnvKeys(env: NodeJS.ProcessEnv, names: readonly string[], caseInsensitive = true): void {
  if (!caseInsensitive) {
    for (const name of names) delete env[name];
    return;
  }
  const keys = new Set(names.map(key => key.toLowerCase()));
  for (const key of Object.keys(env)) {
    if (keys.has(key.toLowerCase())) delete env[key];
  }
}

export function windowsSystemRoot(env: NodeJS.ProcessEnv): string {
  return envValue(env, 'SystemRoot') ?? envValue(env, 'WINDIR') ?? 'C:\\Windows';
}

export function windowsPowerShellPath(env: NodeJS.ProcessEnv): string {
  return winPath.join(windowsSystemRoot(env), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

export function windowsBaseEnv(input: NodeJS.ProcessEnv, options: { systemPowerShellModules?: boolean } = {}): NodeJS.ProcessEnv {
  const root = windowsSystemRoot(input);
  const temp = envValue(input, 'TEMP') ?? envValue(input, 'TMP') ?? tmpdir();
  const base: NodeJS.ProcessEnv = {
    SystemRoot: root,
    WINDIR: envValue(input, 'WINDIR') ?? root,
    ComSpec: envValue(input, 'ComSpec') ?? winPath.join(root, 'System32', 'cmd.exe'),
    PATHEXT: envValue(input, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD',
    TEMP: temp,
    TMP: envValue(input, 'TMP') ?? temp
  };
  for (const name of ['PATH', 'APPDATA', 'LOCALAPPDATA']) {
    const value = envValue(input, name);
    if (value) base[name] = value;
  }
  if (options.systemPowerShellModules) {
    base.PSModulePath = winPath.join(winPath.dirname(windowsPowerShellPath(input)), 'Modules');
  }
  // Windows 子进程只会收到同名键中的一个，先移除不同大小写的旧值。
  const env = { ...input };
  deleteEnvKeys(env, Object.keys(base), true);
  return { ...env, ...base };
}

export function isRecursiveChildEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return envValue(env, BRIDGE_CHILD_ENV) === '1' || envValue(env, LEGACY_CODEX_CHILD_ENV) === '1';
}

export function buildChildEnv(
  backend: BackendId,
  baseEnv: NodeJS.ProcessEnv = process.env,
  options: { executable?: string; extra?: Record<string, string | undefined>; platform?: NodeJS.Platform } = {}
): NodeJS.ProcessEnv {
  const platform = options.platform ?? process.platform;
  const win = platform === 'win32';
  const env = win ? windowsBaseEnv(baseEnv) : { ...baseEnv };
  deleteEnvKeys(env, INTERNAL_CONTROL_KEYS, win);
  if (backend === 'codex') {
    deleteEnvKeys(env, CODEX_PARENT_KEYS, win);
    if (win && !options.executable?.toLowerCase().includes('\\windowsapps\\')) {
      deleteEnvKeys(env, CODEX_DESKTOP_PROXY_KEYS, true);
    }
  }
  // 两端真实 CLI 均同时注入新旧递归标记，兼容阻断新旧桥混装反向委派。
  env[BRIDGE_CHILD_ENV] = '1';
  env[LEGACY_CODEX_CHILD_ENV] = '1';
  if (options.extra) {
    const defined = Object.entries(options.extra).filter((entry): entry is [string, string] => entry[1] !== undefined);
    deleteEnvKeys(env, defined.map(([k]) => k), win);
    for (const [k, v] of defined) env[k] = v;
  }
  return env;
}
