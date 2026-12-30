import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { createServer } from '../src/tools/index.js';
import type { Config } from '../src/types.js';

function config(t: TestContext): Config {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-mcp-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { schemaVersion: 1, stateDir: path.join(root, 'state'), codex: { defaultAutoApprove: true }, agy: { defaultAutoApprove: true } };
}
async function connected(t: TestContext, target: 'codex' | 'agy', disabledForRecursion = false) {
  const server = createServer(config(t), target, 'test', { disabledForRecursion });
  const client = new Client({ name: 'test-client', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { server, client };
}

test('MCP exposes exactly the selected backend tools and standard v3 structured errors', async t => {
  for (const [target, expected] of [['codex', ['codex_ask', 'codex_cancel_task', 'codex_code', 'codex_status', 'codex_wait']],
    ['agy', ['antigravity_ask', 'antigravity_cancel_task', 'antigravity_code', 'antigravity_status']]] as const) {
    const value = await connected(t, target); t.after(() => { void value.client.close(); void value.server.close(); });
    const names = (await value.client.listTools()).tools.map(tool => tool.name).sort();
    assert.deepEqual(names, [...expected].sort());
    const invalid = await value.client.callTool({ name: expected[0], arguments: {} });
    assert.equal(invalid.isError, true);
    const body = invalid.structuredContent as { schemaVersion?: number; backend?: string | null };
    assert.equal(body.schemaVersion, 3);
    assert.equal(body.backend, target);
  }
});

test('recursion mode advertises zero tools and rejects forced tools/call', async t => {
  const value = await connected(t, 'codex', true); t.after(() => { void value.client.close(); void value.server.close(); });
  assert.deepEqual((await value.client.listTools()).tools, []);
  await assert.rejects(() => value.client.callTool({ name: 'codex_code', arguments: {} }), (error: unknown) => {
    return error instanceof Error && error.message.includes('RECURSION_BLOCKED') && (error as Error & { code?: number }).code === ErrorCode.InvalidParams;
  });
});

test('agy status rejects models in both schema and call, and supports view=tasks + 256-char conversation_id', async t => {
  const value = await connected(t, 'agy'); t.after(() => { void value.client.close(); void value.server.close(); });
  const tools = (await value.client.listTools()).tools;
  const statusTool = tools.find(tool => tool.name === 'antigravity_status');
  const askTool = tools.find(tool => tool.name === 'antigravity_ask');
  const viewEnum = (statusTool?.inputSchema as { properties?: { view?: { enum?: string[] } } })?.properties?.view?.enum;
  assert.deepEqual(viewEnum, ['full', 'summary', 'tasks']);
  const convPattern = (askTool?.inputSchema as { properties?: { conversation_id?: { pattern?: string } } })?.properties?.conversation_id?.pattern;
  assert.ok(convPattern?.includes('256'));
  const result = await value.client.callTool({ name: 'antigravity_status', arguments: { view: 'models' } });
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result.structuredContent), /INVALID_ARGUMENT|models/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acb-mcp-ws-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tasks = await value.client.callTool({ name: 'antigravity_status', arguments: { view: 'tasks', workspace_dir: dir } });
  assert.equal(tasks.isError, false);
  assert.equal((tasks.structuredContent as { kind?: string }).kind, 'tasks');
});
