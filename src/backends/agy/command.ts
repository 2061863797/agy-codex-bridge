import fs from 'node:fs';
import path from 'node:path';
import { envValue } from '../../shared/env.js';
import { TaskError } from '../../tasks/store.js';
import type { Config, PreparedTask } from '../../types.js';

export function findAgy(config: Config, env = process.env) {
  const win = process.platform === 'win32', explicit = config.agy.agyPath;
  const paths = (envValue(env, 'PATH') ?? '').split(path.delimiter).map(p => p.replace(/^"|"$/g, ''))
    .filter(path.isAbsolute).map(dir => path.join(dir, win ? 'agy.exe' : 'agy'));
  const local = envValue(env, 'LOCALAPPDATA');
  if (win && local) paths.push(path.join(local, 'agy', 'bin', 'agy.exe'));
  for (const file of explicit ? [explicit] : paths) {
    if (!path.isAbsolute(file)) continue;
    try { if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) continue; } catch { continue; }
    return /\.[cm]?js$/i.test(file) ? { executable: process.execPath, cliArgsPrefix: [file] }
      : { executable: file, cliArgsPrefix: [] };
  }
  throw new TaskError('AGY_NOT_FOUND', '未找到 agy，请检查 agyPath 和 PATH。');
}

export function validateCommandLine(executable: string, args: string[], platform = process.platform) {
  const parts = [executable, ...args];
  if (parts.some(arg => arg.includes('\0'))) throw new TaskError('INVALID_ARGUMENT', '命令参数不能含 NUL。');
  if (platform !== 'win32') return;
  // 计入分隔符、外层双引号、引号前及末尾反斜线的转义。
  let size = args.length;
  for (const arg of parts) {
    size += arg.length;
    if (arg && !/[\s"]/.test(arg)) continue;
    let slashes = 0;
    for (const c of arg) {
      if (c === '"') size += slashes + 1;
      slashes = c === '\\' ? slashes + 1 : 0;
    }
    size += 2 + slashes;
  }
  if (size > 30000) throw new TaskError('INPUT_TOO_LARGE', '转义后 Windows 命令行超过 30,000 字符。');
}

export function buildCliArguments(task: PreparedTask) {
  const { input, workspaceDir, cliMode = 'accept-edits', model, effort } = task;
  const goal = cliMode === 'plan' ? '仅给出计划，不实施修改。'
    : task.mode === 'ask' ? '仅分析并回答问题，请勿修改文件。' : '仅实施已授权的修改并验证。';
  const prompt = [input.prompt, input.context, '执行目录 ' + workspaceDir + '。' + goal + '禁止递归委派或调用其他代理。',
    task.readOnly && '仅允许原生读取与搜索工具，禁止终端命令、编辑和其他工具。'].filter(Boolean).join('\n\n');
  const args = [...task.cliArgsPrefix ?? [], '-p', prompt, '--output-format', 'stream-json', '--print-timeout', '0',
    '--add-dir', workspaceDir, '--mode', cliMode, '--sandbox'];
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  if (task.autoApprove) args.push('--dangerously-skip-permissions');
  if (cliMode !== 'plan') args.push('--disable-slash-commands');
  if (input.conversation_id) args.push('--conversation', input.conversation_id);
  if (!task.executable) throw new TaskError('AGY_NOT_FOUND', '缺少预检后的可执行文件。');
  validateCommandLine(task.executable, args);
  return args;
}
