import { MAX_LATEST_TEXT_CHARS, MAX_RECENT_TOOLS, MAX_TRACKED_ITEMS, redact } from '../../shared/sanitize.js';
import type { Progress, RecentTool } from '../../types.js';
import type { CliProgressEvent } from './cli-events.js';

const reads = new Set(['read_file', 'view_file', 'view_file_outline', 'view_code_item']);
const edits = new Set(['write_file', 'edit_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content', 'notebook_edit']);
const limited = (value: string | undefined, max: number) => value && redact(value).slice(0, max);
function track(set: Set<string>, item: string, count: number): number {
  if (set.has(item)) return count;
  if (set.size >= MAX_TRACKED_ITEMS) set.delete(set.values().next().value!);
  set.add(item);
  return count + 1;
}

export class TaskProgress {
  readonly filesRead = new Set<string>();
  readonly commands = new Map<string, string>();
  private readonly steps = new Set<string>();
  private readonly counted = new Set<string>();
  private readonly changed = new Set<string>();
  private readonly counts = { filesRead: 0, changed: 0, commands: 0, steps: 0 };
  private responseStep?: string;
  private text = '';
  private readonly value: Progress = { phase: 'PREPARING', files: 0, commands: 0, recentTools: [] };

  observe(event: CliProgressEvent): Progress {
    const p = this.value;
    p.lastOutputAt = p.lastProgressAt = Date.now();
    p.progressRevision = (p.progressRevision ?? 0) + 1;
    if (event.conversationId) p.conversationId = event.conversationId;
    if (event.permissionMode) p.cliPermissionMode = limited(event.permissionMode, 128);
    if (p.phase === 'PREPARING' && event.kind !== 'upstream') p.phase = 'ANALYZING';
    if (event.kind === 'response') {
      if (event.stepId !== this.responseStep) this.text = '';
      this.responseStep = event.stepId;
      const delta = event.textDelta ?? '';
      this.text = (this.text + delta).slice(-MAX_LATEST_TEXT_CHARS).replace(/^[\uDC00-\uDFFF]/, '');
      p.latestText = redact(this.text).slice(-MAX_LATEST_TEXT_CHARS);
      p.responseChars = (p.responseChars ?? 0) + delta.length;
    } else if (event.stepId && event.kind.startsWith('tool_')) {
      const { stepId, stepIndex, success } = event;
      const tool = limited(event.tool, 128), file = limited(event.file, 2048), command = limited(event.command, 512);
      this.counts.steps = track(this.steps, stepId, this.counts.steps);
      if (tool && file && reads.has(tool)) this.counts.filesRead = track(this.filesRead, file, this.counts.filesRead);
      if (tool && edits.has(tool)) {
        p.phase = 'CODING';
        if (success) this.counts.changed = track(this.changed, file ?? stepId, this.counts.changed);
      }
      if (tool === 'run_command' && command) {
        this.counts.commands = track(this.counted, stepId, this.counts.commands);
        this.commands.set(stepId, command);
        if (this.commands.size > 20) this.commands.delete(this.commands.keys().next().value!);
      }
      p.filesRead = this.counts.filesRead;
      p.files = p.filesChanged = this.counts.changed;
      p.commands = p.commandsRun = this.counts.commands;
      p.toolCalls = this.counts.steps;
      p.lastActivity = { tool, file, command };
      const id = redact(stepId).slice(-256);
      const item: RecentTool = { ...p.lastActivity, stepId: id, stepIndex, state: event.kind === 'tool_end' ? 'DONE' : 'ACTIVE', success };
      const recent = p.recentTools!.filter(entry => entry.stepId !== id);
      recent.push(item);
      if (recent.length > MAX_RECENT_TOOLS) recent.splice(Math.max(0, recent.findIndex(entry => entry.state === 'DONE')), 1);
      p.recentTools = recent;
    }
    return { ...p };
  }
}
