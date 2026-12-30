export type Obj = Record<string, unknown>;

export const MAX_ERROR_CHARS = 1500;
export const MAX_PARTIAL_RESPONSE_CHARS = 8000;
export const MAX_DELTA_BUFFER_CHARS = 12000;
export const MAX_LATEST_TEXT_CHARS = 4000;
export const MAX_DEBUG_LOG_BYTES = 5 * 1024 * 1024;
export const DEBUG_LOG_SOFT_LIMIT = MAX_DEBUG_LOG_BYTES - 1024;
export const MAX_DEBUG_LOG_PATH_CHARS = 4096;
export const MAX_RESPONSE_CHARS = 524_288;
export const MAX_TRACKED_ITEMS = 4096;
export const MAX_STDOUT_BYTES = 128 * 1024 * 1024;
export const HEARTBEAT_INTERVAL_MS = 60_000;
export const MAX_RECENT_TOOLS = 5;
export const MAX_QUOTA_GROUPS = 16;
export const MAX_QUOTA_WARNINGS = 256;

export function obj(value: unknown): Obj {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Obj : {};
}

export const str = (v: unknown): string => typeof v === 'string' ? v : '';

export function redact(message: string): string {
  const credential = /(authorization["']?\s*[:=]\s*(?:(?:Bearer|Basic|\[已隐藏\])[ \t]+)?|Bearer\s+|(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret)["']?\s*[:=]\s*)("(?:[^"\\\r\n]|\\[^\r\n])*["\\]?|'(?:[^'\\\r\n]|\\[^\r\n])*['\\]?|[^\s"',}]+)/gi;
  return message
    .replace(credential, (_, prefix: string, value: string) => {
      const quote = value[0];
      if (quote !== '"' && quote !== "'") {
        return prefix + (/^authorization["']?\s*[:=]\s*$/i.test(prefix) ? '"[已隐藏]"' : '[已隐藏]');
      }
      const scheme = /^authorization/i.test(prefix)
        ? value.slice(1).match(/^(?:Bearer|Basic|\[已隐藏\])[ \t]+/i)?.[0]
        : '';
      return prefix + quote + (scheme ?? '') + '[已隐藏]' + quote;
    })
    .replace(/\bsk-[a-zA-Z0-9_-]{12,}/g, '[已隐藏]');
}

export function clean(message: string): string {
  const safe = redact(message);
  if (safe.length <= MAX_ERROR_CHARS) return safe;
  return redact(safe.slice(0, MAX_ERROR_CHARS)).slice(0, MAX_ERROR_CHARS);
}

const TRUNCATED_SUFFIX = '\n[响应过长已截断]';
export function capResponse(text: string): string {
  return text.length <= MAX_RESPONSE_CHARS ? text : text.slice(0, MAX_RESPONSE_CHARS - TRUNCATED_SUFFIX.length) + TRUNCATED_SUFFIX;
}

const SENSITIVE_KEY = /^(?:token)$|(?:authorization|api[_-]?key|(?:access|refresh|id|auth|session)[_-]?token|password|secret|cookie|private[_-]?key)/i;
export const MAX_USAGE_BYTES = 4096;

function scrub(value: unknown, depth: number): unknown {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string') return redact(value).slice(0, 512);
  if (depth >= 3 || typeof value !== 'object') return undefined;
  if (Array.isArray(value)) return value.slice(0, 32).map(item => scrub(item, depth + 1)).filter(item => item !== undefined);
  const out: Obj = {};
  for (const [key, item] of Object.entries(value).slice(0, 32)) {
    const next = SENSITIVE_KEY.test(key) ? '[已隐藏]' : scrub(item, depth + 1);
    if (next !== undefined) out[key] = next;
  }
  return out;
}

export function sanitizeUsage(value: unknown): Obj | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const cleaned = scrub(value, 0) as Obj;
  if (Buffer.byteLength(JSON.stringify(cleaned), 'utf8') <= MAX_USAGE_BYTES) return cleaned;
  const fallback = { ...Object.fromEntries(Object.entries(cleaned).filter(([, item]) => typeof item === 'number')), truncated: true };
  return Object.keys(fallback).length > 1 && Buffer.byteLength(JSON.stringify(fallback), 'utf8') <= MAX_USAGE_BYTES
    ? fallback : { truncated: true };
}
