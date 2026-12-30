import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { buildChildEnv } from '../../shared/env.js';
import { TaskError } from '../../tasks/store.js';
import type { DoctorCheckOptions } from '../../types.js';

export const MIN_AGY_VERSION = '1.1.15';
export function parseAgyVersion(output: string): string | undefined {
  const text = output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  const pattern = /(?<![\w.])v?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)(?![\w.+-])/g;
  const versions = [...new Set([...text.matchAll(pattern)].map(match => match[1]))];
  if (versions.length !== 1) return undefined;
  const version = versions[0];
  const [core, prerelease] = version.split('+')[0].split(/-(.*)/s);
  if (!core.split('.').every(value => Number.isSafeInteger(Number(value)))) return undefined;
  if (prerelease?.split('.').some(value => /^\d+$/.test(value) && value.length > 1 && value.startsWith('0'))) return undefined;
  return version;
}

function supportsMinimum(version: string): boolean {
  const core = version.split(/[+-]/)[0].split('.').map(Number), minimum = MIN_AGY_VERSION.split('.').map(Number);
  for (let index = 0; index < 3; index++) if (core[index] !== minimum[index]) return core[index] > minimum[index];
  return !version.split('+')[0].includes('-');
}

export async function ensureAgyVersion(executable: string, prefix: string[] = [],
  options: DoctorCheckOptions & { cwd?: string; force?: boolean } = {}): Promise<string | undefined> {
  const { signal, env = process.env } = options;
  if (signal?.aborted) throw new TaskError('CANCELLED', '预检已取消。');
  if (!options.force && env.AGY_CODEX_BRIDGE_SKIP_AGY_VERSION_CHECK === '1') return;
  try {
    const { stdout, stderr } = await promisify(execFile)(executable, [...prefix, '--version'], {
      cwd: options.cwd, signal, timeout: 10000, maxBuffer: 8192, windowsHide: true, killSignal: 'SIGKILL',
      env: buildChildEnv('agy', env, { executable })
    });
    const version = parseAgyVersion(stdout + '\n' + stderr);
    if (!version) throw new TaskError('AGY_VERSION_UNREADABLE', '无法解析 agy --version 输出。');
    if (!supportsMinimum(version))
      throw new TaskError('AGY_VERSION_UNSUPPORTED', '当前 agy ' + version + '，最低要求 ' + MIN_AGY_VERSION + '。');
    return version;
  } catch (cause) {
    if (signal?.aborted) throw new TaskError('CANCELLED', '预检已取消。');
    if (cause instanceof TaskError) throw cause;
    throw new TaskError('AGY_VERSION_UNREADABLE', '无法取得 agy 版本，请核对可执行文件。', { cause });
  }
}
