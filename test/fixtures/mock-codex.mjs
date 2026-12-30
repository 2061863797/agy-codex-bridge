import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';

const scenario = process.env.MOCK_CODEX_SCENARIO ?? '';
let initialized = false, threadId = '', turnId = '', cwd = process.cwd(), timer;
const has = name => scenario.split(',').includes(name);
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const result = (id, value) => send({ id, result: value });
const error = (id, message) => send({ id, error: { code: -32600, message } });
const models = [{ id: 'mock-model', model: 'mock-model', displayName: 'Mock', isDefault: true,
  supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }, { reasoningEffort: 'high' }], defaultReasoningEffort: 'medium' }];
if (process.argv.includes('--version')) { process.stdout.write('mock-codex 0.1.0\n'); process.exit(0); }

function complete() {
  const status = has('fail') ? 'failed' : has('interrupt') ? 'interrupted' : 'completed';
  const text = has('empty') ? '' : 'mock codex response';
  const item = { type: 'agentMessage', id: 'answer', phase: 'final_answer', text };
  send({ method: 'item/completed', params: { threadId, turnId, item } });
  send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status, items: [item], error: status === 'failed' ? { message: 'mock failure' } : null } } });
}
function startTurn(id, params) {
  turnId = randomUUID();
  if (has('no-ack')) {
    send({ method: 'turn/started', params: { threadId: randomUUID(), turn: { id: randomUUID() } } });
    setTimeout(() => process.exit(0), 20);
    return;
  }
  if (has('conflict')) send({ method: 'turn/started', params: { threadId, turn: { id: randomUUID() } } });
  result(id, { turn: { id: turnId, status: 'inProgress', items: [] } });
  send({ method: 'turn/started', params: { threadId, turn: { id: turnId, status: 'inProgress' } } });
  if (has('blocked')) send({ id: 'approval-1', method: 'item/commandExecution/requestApproval', params: { threadId, turnId, itemId: 'command', command: 'echo mock', cwd } });
  if (has('write')) fs.writeFileSync(path.join(cwd, 'mock-codex-change.txt'), 'changed');
  send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'answer', delta: 'mock ' } });
  timer = setTimeout(complete, has('slow') ? 300 : 10);
}

const input = createInterface({ input: process.stdin });
input.on('close', () => clearTimeout(timer));
input.on('line', line => {
  let request;
  try { request = JSON.parse(line); } catch { return; }
  const { method, params = {}, id } = request;
  if (method === 'initialize') return result(id, { userAgent: 'mock-codex/0.1.0', codexHome: process.cwd() });
  if (method === 'initialized') { initialized = true; return; }
  if (!initialized) return error(id, 'initialized missing');
  if (method === '--version') return;
  switch (method) {
    case 'account/read': return result(id, { account: { type: 'chatgpt' }, requiresOpenaiAuth: true });
    case 'getAuthStatus': return result(id, { authMethod: 'chatgpt', requiresOpenaiAuth: true });
    case 'config/read': return result(id, { config: { features: {},
      mcp_servers: has('configured-mcp-invalid-shape') ? ['foreign']
        : has('configured-mcp-missing') || has('configured-mcp-bad-tools') || has('configured-mcp-ok')
          ? { foreign: { command: 'node' } } : {},
      approval_policy: 'on-request' } });
    case 'account/rateLimits/read':
      if (has('oversized-line')) { process.stdout.write(JSON.stringify({ id, result: { pad: 'x'.repeat(5 * 1024 * 1024 + 64) } }) + '\n'); return; }
      return result(id, { ordinaryUsageAllowed: true,
        rateLimits: { limitId: 'mock', limitName: 'Mock', primary: { usedPercent: 10, windowDurationMins: 60, resetsAt: 1924992000 }, secondary: null }, rateLimitsByLimitId: {} });
    case 'model/list': return result(id, { data: models, nextCursor: null });
    case 'thread/start':
      threadId = randomUUID(); cwd = params.cwd; return result(id, { thread: { id: threadId, cwd }, model: params.model ?? 'mock-model',
        reasoningEffort: params.config?.model_reasoning_effort ?? 'medium', cwd,
        sandbox: params.sandbox === 'read-only' ? { type: 'readOnly', networkAccess: false } :
          { type: 'workspaceWrite', writableRoots: [cwd], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true },
        approvalPolicy: params.approvalPolicy ?? 'on-request', approvalsReviewer: params.approvalsReviewer ?? 'user' });
    case 'thread/resume':
      threadId = params.threadId; cwd = params.cwd; return result(id, { thread: { id: threadId, cwd }, model: params.model ?? 'mock-model',
        reasoningEffort: params.config?.model_reasoning_effort ?? 'medium', cwd, sandbox: { type: 'readOnly', networkAccess: false },
        approvalPolicy: 'never', approvalsReviewer: 'user' });
    case 'mcpServerStatus/list': return result(id, { data: has('external-tool')
      ? [{ name: 'foreign', runtimeStatus: 'ready', tools: { call: {} } }]
      : has('configured-mcp-bad-tools') ? [{ name: 'foreign', runtimeStatus: 'disabled', tools: ['sneaky'] }]
      : has('configured-mcp-ok') ? [{ name: 'foreign', runtimeStatus: 'disabled', tools: {} }] : [], nextCursor: null });
    case 'turn/start': return startTurn(id, params);
    case 'turn/interrupt': clearTimeout(timer); result(id, {}); complete(); return;
    default: return error(id, 'unsupported method ' + method);
  }
});

