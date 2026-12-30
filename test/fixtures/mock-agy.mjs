import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const scenario = process.env.MOCK_AGY_SCENARIO ?? '';
const has = name => scenario.split(',').includes(name);
if (process.argv.includes('--version')) { process.stdout.write('agy 1.5.0\n'); process.exit(0); }
if (process.argv[2] === 'plugin' && process.argv[3] === 'list') {
  if (has('plugin-list-fail')) process.exit(1);
  if (has('plugin-list-bad-json')) { process.stdout.write('{invalid'); process.exit(0); }
  const home = process.platform === 'win32' ? (process.env.USERPROFILE || os.homedir()) : (process.env.HOME || os.homedir());
  const dir = path.join(home, '.gemini', 'config', 'plugins', 'agy-codex-bridge-readonly');
  const plugin = {
    name: 'agy-codex-bridge-readonly', path: dir,
    enabled: has('plugin-disabled') ? false : has('plugin-bad-enabled') ? 'yes' : true,
    hooks: ['agy-codex-bridge-readonly']
  };
  process.stdout.write(JSON.stringify(has('plugin-not-listed') ? [] : [plugin]));
  process.exit(0);
}
const promptIndex = process.argv.indexOf('-p');
const prompt = promptIndex >= 0 ? process.argv[promptIndex + 1] ?? '' : '';
const cwd = process.cwd();
const conversationId = 'mock-agy-' + (process.env.MOCK_AGY_SESSION ?? 'session');
const emit = value => process.stdout.write(JSON.stringify(value) + '\n');

function runGuard(payload) {
  const home = process.platform === 'win32' ? (process.env.USERPROFILE || os.homedir()) : (process.env.HOME || os.homedir());
  const script = path.join(home, '.gemini', 'config', 'plugins', 'agy-codex-bridge-readonly', 'guard.mjs');
  return execFileSync(process.execPath, [script], { input: JSON.stringify(payload), encoding: 'utf8', env: process.env, windowsHide: true });
}

if (prompt === '/usage') {
  if (has('quota-bad-stream')) {
    process.stdout.write('{"event":"result","result":{"status":"SUCCESS","response":"' + 'x'.repeat(5 * 1024 * 1024 + 64) + '"}}\n');
    process.exit(0);
  }
  emit({ event: 'result', result: { status: 'SUCCESS', response: '', conversation_id: '', command: { name: 'usage', data: {
    groups: [{ name: 'Mock quota', buckets: [{ id: 'primary', name: 'Primary', window: '60m', remaining_fraction: 0.9, remaining_amount: null, reset_time: null }] }]
  } } } });
  process.exit(0);
}
emit({ event: 'init', conversation_id: conversationId, init: { permission_mode: 'acceptEdits' } });
if (has('run-guard')) {
  const allowOut = runGuard({ conversationId, stepIdx: 0, toolCall: { id: 'call-read-1', name: 'read_file' } });
  if (allowOut.trim() !== '') throw new Error('expected empty allow stdout: ' + allowOut);
  emit({ event: 'step_update', step_update: { step_index: 0, step_type: 'tool', state: 'DONE', tool_name: 'read_file', tool_info: { parameters: { path: 'README.md' }, success: true } } });
  if (has('denied-write')) {
    const denyOut = JSON.parse(runGuard({ conversationId, stepIdx: 1, toolCall: { id: 'call-write-1', name: 'write_file' } }));
    if (denyOut.decision !== 'deny') throw new Error('expected deny decision');
    emit({ event: 'step_update', step_update: { step_index: 1, step_type: 'tool', state: 'DONE', tool_name: 'write_file', tool_info: { parameters: { path: 'blocked.txt' }, success: false } } });
  }
}
if (has('read-tool')) {
  emit({ event: 'step_update', step_update: { step_index: 0, step_type: 'tool', state: 'DONE', tool_name: 'read_file', tool_info: { parameters: { path: 'README.md' }, success: true } } });
}
if (has('write-tool')) {
  fs.writeFileSync(path.join(cwd, 'mock-agy-change.txt'), 'changed');
  emit({ event: 'step_update', step_update: { step_index: 1, step_type: 'tool', state: 'DONE', tool_name: 'write_file', tool_info: { parameters: { path: 'mock-agy-change.txt' }, success: true } } });
}
if (has('command')) emit({ event: 'step_update', step_update: { step_index: 2, step_type: 'tool', state: 'DONE', tool_name: 'run_command', tool_info: { parameters: { command: 'echo mock' }, success: true } } });
const response = has('filter') ? "This request was blocked by Gemini's filters. They can occasionally trigger by mistake on safe coding, security, or biology-related queries. Please try rephrasing your prompt. You can [send feedback](https://ai.google.dev/gemini-api/docs/troubleshooting#file-bug) or read more about [our policies here](https://policies.google.com/terms/generative-ai/use-policy)."
  : has('quota') ? 'quota exhausted' : 'mock agy response';
const status = has('fail') || has('quota') ? 'ERROR' : 'SUCCESS';
setTimeout(() => emit({ event: 'result', result: { status, response, conversation_id: conversationId,
  error: has('quota') ? 'NON_RETRYABLE_QUOTA_EXCEEDED' : has('fail') ? 'mock failure' : undefined,
  usage: { input_tokens: 1, output_tokens: 1 }, duration_seconds: 0.01 } }), has('slow') ? 300 : 10);
