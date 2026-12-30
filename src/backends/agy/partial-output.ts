import fs from 'node:fs';
import { MAX_DEBUG_LOG_BYTES, MAX_PARTIAL_RESPONSE_CHARS, redact } from '../../shared/sanitize.js';
import type { TaskProgress } from './progress.js';

export class PartialOutput {
  private bytes = 0;
  private step?: string;
  private full = false;
  constructor(readonly file: string) {}

  private append(text: string) {
    fs.writeFileSync(this.file, text, { flag: this.bytes ? 'a' : 'wx', mode: 0o600 });
    this.bytes += Buffer.byteLength(text);
  }
  text(step: string | undefined, delta: string | undefined) {
    if (!delta || this.full) return;
    const text = (this.bytes && step !== this.step ? '\n\n' : '') + redact(delta);
    this.step = step;
    if (this.bytes + Buffer.byteLength(text) > 1024 * 1024) {
      this.append('\n\n[部分结论记录已达 1 MiB 上限]\n');
      this.full = true;
    } else this.append(text);
  }
  failure(progress: TaskProgress, count: number) {
    const files = [...progress.filesRead], commands = [...progress.commands.values()];
    const list = (items: string[]) => items.map(item => '- ' + item.slice(0, 512)).join('\n');
    if (files.length || count) {
      this.append(['\n\n---\n[执行中断时的进度]',
        files.length && '已读文件（' + files.length + '）\n' + list(files.slice(-40)),
        count && '已运行命令（' + count + '）\n' + list(commands)].filter(Boolean).join('\n') + '\n');
    }
    if (!this.bytes) return;
    const safe = redact(fs.readFileSync(this.file, 'utf8'));
    if (fs.lstatSync(this.file).isFile()) fs.writeFileSync(this.file, safe, { mode: 0o600 });
    return { partialOutputPath: this.file, partialResponse: safe.slice(-MAX_PARTIAL_RESPONSE_CHARS) };
  }
}

// 在完整 NDJSON 行上脱敏，避免跨 stdout 分块拆开凭据。日志截断后仍继续解析。
export function openRawLog(file: string) {
  const maxBytes = MAX_DEBUG_LOG_BYTES;
  const marker = Buffer.from('\nRAW_STDOUT_LOG_TRUNCATED\n');
  const fd = fs.openSync(file, 'wx', 0o600);
  const info = { path: file, maxBytes, writtenBytes: 0, truncated: false };
  function write(line: string) {
    if (info.truncated) return;
    const bytes = Buffer.from(redact(line) + '\n');
    const remaining = maxBytes - marker.length - info.writtenBytes;
    if (remaining > 0) info.writtenBytes += fs.writeSync(fd, bytes.subarray(0, remaining));
    if (bytes.length > remaining) { info.writtenBytes += fs.writeSync(fd, marker); info.truncated = true; }
  }
  return { info, write, close: () => fs.closeSync(fd) };
}
