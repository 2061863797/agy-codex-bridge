import type { Backend, BackendId } from '../types.js';

type Factory = () => Promise<Backend>;
const factories = new Map<BackendId, Factory>();

export function registerBackend(id: BackendId, factory: Factory): void {
  factories.set(id, factory);
}

export async function getBackend(id: BackendId): Promise<Backend> {
  const factory = factories.get(id);
  // worker 有独立模块空间。只允许两个固定入口，便于后端分步落地。
  const entry = id === 'codex' ? '../backends/codex/index.js' : '../backends/agy/index.js';
  const backend = factory ? await factory() : await import(entry).then(
    (module: { default?: Backend; backend?: Backend }) => module.default ?? module.backend);
  if (!backend || backend.id !== id) throw new Error('WORKER_BINDING_INVALID: 后端标识不匹配。');
  return backend;
}
