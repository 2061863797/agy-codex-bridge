import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { envValue } from './shared/env.js';
import type { Config } from './types.js';

// Windows 上的单个根分隔符仍依赖当前盘符，不能作为跨进程路径。
export const absolutePath = z.string().min(1).max(32767).refine(
  value => !value.includes('\0') && path.isAbsolute(value)
    && (process.platform !== 'win32' || /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(value)),
  '必须提供绝对路径'
);
export const modelName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,127}$/);
export const effortName = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
// 兼容 agy 最长 256 字符与 Codex 线程 ID。
export const conversationIdPattern = /^[a-zA-Z0-9_-]{1,256}$/;

const codexSectionSchema = z.object({
  codexPath: absolutePath.optional(),
  defaultModel: modelName.optional(),
  defaultEffort: effortName.optional(),
  defaultAutoApprove: z.boolean().default(true)
}).strict();

const agySectionSchema = z.object({
  agyPath: absolutePath.optional(),
  defaultModel: modelName.optional(),
  defaultEffort: effortName.optional(),
  defaultAutoApprove: z.boolean().default(true)
}).strict();

const configSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  stateDir: absolutePath.optional(),
  codex: codexSectionSchema.default({}),
  agy: agySectionSchema.default({})
}).strict();

function defaultBaseDir(env: NodeJS.ProcessEnv): { configBase: string; stateBase: string } {
  const home = (process.platform === 'win32' ? envValue(env, 'USERPROFILE') : envValue(env, 'HOME')) || homedir();
  if (process.platform === 'win32') {
    const local = envValue(env, 'LOCALAPPDATA') || path.join(home, 'AppData', 'Local');
    const root = path.join(local, 'agy-codex-bridge');
    return { configBase: root, stateBase: path.join(root, 'state') };
  }
  return {
    configBase: path.join(home, '.config', 'agy-codex-bridge'),
    stateBase: path.join(home, '.local', 'state', 'agy-codex-bridge')
  };
}

export function resolveConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.AGY_CODEX_BRIDGE_CONFIG;
  if (explicit !== undefined) return explicit;
  return path.join(defaultBaseDir(env).configBase, 'config.json');
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const { stateBase } = defaultBaseDir(env);
  const explicit = env.AGY_CODEX_BRIDGE_CONFIG;
  const file = resolveConfigPath(env);
  if (!absolutePath.safeParse(file).success) {
    throw new Error('INVALID_CONFIG: 配置文件必须使用绝对路径');
  }

  let raw = '{}';
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    if (explicit !== undefined || (error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error('INVALID_CONFIG: 无法读取配置文件 ' + file);
    }
  }

  let values: unknown;
  try {
    values = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('INVALID_CONFIG: 配置文件不是有效的 JSON ' + file);
  }

  const parsed = configSchema.safeParse(values);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error('INVALID_CONFIG: 检查配置项 ' + (issue.path.join('.') || '或未知字段'));
  }

  const data = parsed.data;
  const envAgyPath = env.AGY_CODEX_BRIDGE_AGY_PATH ?? (env.AGY_PATH?.trim() ? env.AGY_PATH : undefined);
  const resolved = {
    schemaVersion: 1 as const,
    stateDir: env.AGY_CODEX_BRIDGE_STATE_DIR ?? data.stateDir ?? stateBase,
    codex: {
      ...data.codex,
      codexPath: env.AGY_CODEX_BRIDGE_CODEX_PATH ?? data.codex.codexPath
    },
    agy: {
      ...data.agy,
      agyPath: envAgyPath ?? data.agy.agyPath
    }
  };

  if (!configSchema.safeParse(resolved).success) {
    throw new Error('INVALID_CONFIG: stateDir、codexPath 与 agyPath 必须是绝对路径');
  }
  return resolved;
}
