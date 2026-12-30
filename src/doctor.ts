import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveConfigPath } from './config.js';
import { windowsBaseEnv, windowsPowerShellPath } from './shared/env.js';
import { clean } from './shared/sanitize.js';
import { darwinSnapshot } from './tasks/posix.js';
import { getBackend } from './tasks/registry.js';
import { checkJobsDir, checkStatePath, TaskError } from './tasks/store.js';
import type { BackendDoctorResult, BackendId, Config, DoctorCheckOptions, ToolResult } from './types.js';

export interface DoctorOptions extends DoctorCheckOptions { languageMode?: () => string }

const hardlinkErrors = new Set(['EXDEV', 'ENOTSUP', 'ENOSYS', 'EMLINK']);
const names = ['codex-for-agy', 'agy-for-codex', 'antigravity-mcp'];

function failure(error: unknown): { errorCode: string; error: string } {
  if (error instanceof TaskError) return { errorCode: error.code, error: error.message };
  const value = error as NodeJS.ErrnoException & { syscall?: string };
  if (hardlinkErrors.has(value?.code ?? '') || value?.syscall === 'link') {
    return { errorCode: 'STATE_HARDLINK_UNAVAILABLE', error: '状态目录不支持原子硬链接：' + clean(String(error)) };
  }
  return { errorCode: 'STATE_DIR_UNAVAILABLE', error: '状态目录不可用：' + clean(String(error)) };
}

function stateDirCheck(stateDir: string, platform: NodeJS.Platform): Record<string, unknown> {
  try {
    const testedDirectory = checkStatePath(stateDir, platform);
    checkJobsDir(stateDir, platform);
    const scratch = fs.mkdtempSync(path.join(testedDirectory, '.agy-codex-bridge-doctor-'));
    const source = path.join(scratch, 'probe.tmp'), target = path.join(scratch, 'probe.json');
    try {
      fs.writeFileSync(source, '{"check":true}', { flag: 'wx' });
      fs.linkSync(source, target);
      try { fs.linkSync(source, target); throw new TaskError('STATE_HARDLINK_UNAVAILABLE', '硬链接发布未保持独占。'); }
      catch (error) { if (error instanceof TaskError) throw error; if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      if (fs.readFileSync(target, 'utf8') !== '{"check":true}')
        throw new TaskError('STATE_HARDLINK_UNAVAILABLE', '硬链接探针内容不一致。');
    } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
    return { ok: true, path: stateDir, testedDirectory, atomicHardLinks: true };
  } catch (error) {
    return { ok: false, path: stateDir, atomicHardLinks: false, ...failure(error) };
  }
}

function powerShell(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, languageMode?: () => string): Record<string, unknown> {
  if (platform !== 'win32') return { ok: true, skipped: true, reason: '仅 Windows 任务监护需要 PowerShell FullLanguage' };
  const read = languageMode ?? (() => childProcess.execFileSync(windowsPowerShellPath(env),
    ['-NoProfile', '-NonInteractive', '-Command', '$ExecutionContext.SessionState.LanguageMode'],
    { encoding: 'utf8', timeout: 10_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], env: windowsBaseEnv(env) }));
  try {
    let mode: string;
    try { mode = String(read()).trim(); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ETIMEDOUT') throw error;
      mode = String(read()).trim();
    }
    return mode === 'FullLanguage' ? { ok: true, path: windowsPowerShellPath(env), languageMode: mode }
      : { ok: false, path: windowsPowerShellPath(env), languageMode: mode, errorCode: 'POWERSHELL_CONSTRAINED',
        error: 'PowerShell 处于受限语言模式（' + mode + '）。' };
  } catch (error) {
    return { ok: false, path: windowsPowerShellPath(env), errorCode: 'POWERSHELL_UNAVAILABLE',
      error: '无法检测 PowerShell 语言模式：' + clean(String(error)) };
  }
}

function legacyConflicts(env: NodeJS.ProcessEnv): Record<string, unknown> {
  const home = env.USERPROFILE || env.HOME || os.homedir();
  const explicit = [
    path.join(home, '.gemini', 'config', 'plugins', 'codex-for-agy'),
    path.join(home, '.gemini', 'config', 'plugins', 'antigravity-mcp-readonly'),
    path.join(home, '.codex', 'plugins', 'cache', 'agy-for-codex-local'),
    path.join(home, '.codex', 'plugins', 'cache', 'antigravity-local')
  ];
  const roots = [home, path.join(home, '.config'), path.join(home, '.local', 'share'), path.join(home, '.gemini'),
    path.join(home, '.gemini', 'config'), path.join(home, '.codex'), env.LOCALAPPDATA ?? ''];
  const paths = [...explicit, ...roots.flatMap(root => root ? names.flatMap(name => [path.join(root, name),
    path.join(root, 'plugins', name), path.join(root, 'marketplace', name)]) : [])];
  const found = [...new Set(paths.filter(value => fs.existsSync(value)))];
  return { ok: true, conflicts: found, warnings: found.map(value => '发现旧版插件或市场目录，请确认不会与当前服务重复：' + value) };
}

async function backendCheck(config: Config, id: BackendId, options: DoctorOptions): Promise<BackendDoctorResult> {
  try { return await (await getBackend(id)).doctor(config, options); }
  catch (error) { return { ok: false, errorCode: error instanceof TaskError ? error.code : 'BACKEND_UNAVAILABLE',
    error: clean(error instanceof Error ? error.message : String(error)), detail: {} }; }
}

function platformCheck(platform: NodeJS.Platform) {
  const supervision = platform === 'win32' ? 'job-object' : platform === 'linux' ? 'procfs'
    : platform === 'darwin' ? 'process-group-experimental' : undefined;
  if (!supervision) return { ok: false, platform, errorCode: 'PLATFORM_UNSUPPORTED', error: '仅支持 Windows、Linux 和 macOS（实验性）。' };
  if (platform === 'darwin') {
    try { darwinSnapshot(); }
    catch { return { ok: false, platform, supervision, errorCode: 'JOB_UNAVAILABLE', error: '无法读取完整的 /bin/ps 进程快照。' }; }
  }
  return { ok: true, platform, supervision };
}

export async function runDoctor(config: Config, target: BackendId | 'all' = 'all', options: DoctorOptions = {}): Promise<ToolResult> {
  const env = options.env ?? process.env, platform = options.platform ?? process.platform;
  const configPath = resolveConfigPath(env);
  const data: Record<string, unknown> = {
    platform: platformCheck(platform),
    config: { ok: true, path: configPath, exists: fs.existsSync(configPath),
      codex: { defaultModel: config.codex.defaultModel ?? null, defaultEffort: config.codex.defaultEffort ?? null,
        defaultAutoApprove: config.codex.defaultAutoApprove },
      agy: { defaultModel: config.agy.defaultModel ?? null, defaultEffort: config.agy.defaultEffort ?? null,
        defaultAutoApprove: config.agy.defaultAutoApprove } },
    stateDir: config.stateDir,
    stateDirCheck: stateDirCheck(config.stateDir, platform),
    powershell: powerShell(platform, env, options.languageMode),
    legacyConflicts: legacyConflicts(env),
    backends: {}
  };
  const ids: BackendId[] = target === 'all' ? ['codex', 'agy'] : [target];
  const reports = data.backends as Record<string, unknown>;
  for (const id of ids) reports[id] = await backendCheck(config, id, options);
  const shared = [data.platform, data.stateDirCheck, data.powershell].map(value => value as Record<string, unknown>);
  const failed = shared.find(value => value.ok === false)
    ?? ids.map(id => reports[id] as Record<string, unknown>).find(value => value.ok === false);
  if (failed) return { kind: 'doctor', status: 'FAILED', errorCode: String(failed.errorCode ?? 'DOCTOR_FAILED'),
    error: String(failed.error ?? '自检未通过。'), data };
  return { kind: 'doctor', status: 'SUCCESS', data };
}
