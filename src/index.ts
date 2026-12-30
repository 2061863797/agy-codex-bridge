#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { isRecursiveChildEnv } from './shared/env.js';
import { loadConfig } from './config.js';
import { runDoctor } from './doctor.js';
import { createServer } from './tools/index.js';
import type { BackendId } from './types.js';

const version = String((JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: string }).version ?? '0.0.0');

function usage(): string {
  return ['agy-codex-bridge ' + version, 'agy-codex-bridge --target codex|agy',
    'agy-codex-bridge --doctor [--target codex|agy|all]', '不带 --doctor 时通过标准输入和输出提供 MCP 服务。',
    '--version 显示版本。', '--help 显示帮助。'].join('\n') + '\n';
}
function parse(args: string[]): { doctor: boolean; target?: BackendId | 'all' } {
  let doctor = false, targetValue: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--doctor') { if (doctor) throw new Error('参数 --doctor 不能重复。'); doctor = true; continue; }
    if (arg === '--target') {
      const value = args[++i];
      if (targetValue !== undefined) throw new Error('参数 --target 不能重复。');
      targetValue = value; continue;
    }
    throw new Error('不支持该启动参数，请运行 --help。');
  }
  if (doctor) {
    if (targetValue !== undefined && targetValue !== 'codex' && targetValue !== 'agy' && targetValue !== 'all')
      throw new Error('doctor 的 --target 只能是 codex、agy 或 all。');
    return { doctor, target: (targetValue as BackendId | 'all' | undefined) ?? 'all' };
  }
  if (targetValue !== 'codex' && targetValue !== 'agy') throw new Error('服务模式必须明确指定 --target codex 或 --target agy。');
  return { doctor, target: targetValue };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--version') { process.stdout.write(version + '\n'); return; }
  if (args.length === 1 && args[0] === '--help') { process.stdout.write(usage()); return; }
  const parsed = parse(args);
  if (parsed.doctor) {
    const report = await runDoctor(loadConfig(), parsed.target);
    process.stdout.write(JSON.stringify({ ...report, schemaVersion: 3, version }) + '\n');
    process.exitCode = report.status === 'SUCCESS' ? 0 : 1;
    return;
  }
  const recursive = isRecursiveChildEnv();
  if (recursive) process.stderr.write('已检测到受托子进程环境，MCP 工具已禁用以阻止递归委派。\n');
  const server = createServer(loadConfig(), parsed.target as BackendId, version, { disabledForRecursion: recursive });
  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    void server.close().then(() => { process.exitCode = 0; }, () => { process.exitCode = 1; });
  };
  process.once('SIGINT', shutdown); process.once('SIGTERM', shutdown); process.stdin.once('end', shutdown);
  process.stdin.once('close', shutdown); process.stdout.once('error', shutdown);
  await server.connect(new StdioServerTransport());
}

main().catch(error => {
  const message = error instanceof Error ? error.message : '服务启动失败。';
  if (process.argv.includes('--doctor')) process.stdout.write(JSON.stringify({ schemaVersion: 3, kind: 'doctor', status: 'FAILED', errorCode: message.startsWith('INVALID_CONFIG') ? 'INVALID_CONFIG' : 'DOCTOR_FAILED', error: message, version }) + '\n');
  else process.stderr.write(message + '\n');
  process.exitCode = 1;
});
