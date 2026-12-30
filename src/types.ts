import type { ChildProcess } from 'node:child_process';

export type BackendId = 'codex' | 'agy';
export type Mode = 'ask' | 'code';
export type CliMode = 'accept-edits' | 'plan';
export type FailureStage = 'INPUT' | 'PREPARING' | 'CLI' | 'RESULT' | 'STOPPING' | 'QUERY';
export type ManagedProcessState = 'NOT_STARTED' | 'ALIVE' | 'EXITED' | 'UNKNOWN';

export interface CodexBackendConfig {
  codexPath?: string;
  defaultModel?: string;
  defaultEffort?: string;
  defaultAutoApprove: boolean;
}

export interface AgyBackendConfig {
  agyPath?: string;
  defaultModel?: string;
  defaultEffort?: string;
  defaultAutoApprove: boolean;
}

export interface Config {
  schemaVersion: 1;
  stateDir: string;
  codex: CodexBackendConfig;
  agy: AgyBackendConfig;
}

export interface TaskInput {
  prompt: string;
  workspace_dir: string;
  context?: string;
  model?: string;
  effort?: string;
  conversation_id?: string;
  auto_approve?: boolean;
  async_mode?: boolean;
  read_only?: boolean;
  cli_mode?: CliMode;
  timeout_minutes?: number;
  execution_timeout_minutes?: number;
  debug_log?: boolean;
}

export interface StatusInput {
  task_id?: string;
  workspace_dir?: string;
  view?: 'summary' | 'full' | 'models' | 'tasks';
  wait_for?: 'terminal' | 'progress' | 'revision';
  wait_ms?: number;
  after_revision?: number;
}

export interface WaitInput {
  task_id: string;
  timeout_minutes?: number;
  view?: 'summary' | 'full';
}

export type ToolResult = Record<string, unknown>;

export interface RecentTool {
  stepId: string;
  stepIndex?: number;
  tool?: string;
  file?: string;
  command?: string;
  state: 'ACTIVE' | 'DONE';
  success?: boolean;
}

export interface Progress {
  phase: string;
  startPending?: boolean;
  commands: number;
  files: number;
  conversationId?: string;
  partialResponse?: string;
  executionStatus?: string;
  cliPermissionMode?: string;
  filesRead?: number;
  filesChanged?: number;
  commandsRun?: number;
  toolCalls?: number;
  responseChars?: number;
  latestText?: string;
  progressRevision?: number;
  lastOutputAt?: number;
  lastProgressAt?: number;
  lastActivity?: {
    tool?: string;
    file?: string;
    command?: string;
  };
  recentTools?: RecentTool[];
}

export interface RawLogInfo {
  path: string;
  maxBytes: number;
  writtenBytes: number;
  truncated: boolean;
}

export interface Execution {
  status: 'SUCCESS' | 'FAILED' | 'CANCELLED' | 'TIMEOUT';
  executionStarted: boolean;
  response?: string;
  conversationId?: string;
  model?: string;
  effort?: string;
  cliMode?: string;
  cliStatus?: string;
  cliPermissionMode?: string;
  cliError?: string;
  stderrTail?: string;
  error?: string;
  errorCode?: string;
  failureStage?: FailureStage;
  partialResponse?: string;
  partialOutputPath?: string;
  executionStatus?: string;
  processExitCode?: number | null;
  usage?: Record<string, unknown>;
  usageScope?: 'session' | 'unknown';
  upstreamDurationSeconds?: number;
  exitReason?: string;
  rawLog?: RawLogInfo;
  resetUnconfirmedProgress?: boolean;
}

export interface SessionRecord {
  backend: BackendId;
  conversationId: string;
  workspaceDir: string;
  model?: string;
  effort?: string;
}

export interface PreparedTask {
  backend: BackendId;
  mode: Mode;
  workspaceDir: string;
  input: TaskInput;
  readOnly: boolean;
  autoApprove: boolean;
  cliMode?: string;
  model?: string;
  effort?: string;
  executable?: string;
  cliArgsPrefix?: string[];
}

export interface PrepareContext {
  workspaceDir: string;
  session?: SessionRecord;
  signal?: AbortSignal;
}

export type ProgressEvent =
  | { kind: 'progress'; progress: Progress }
  | { kind: 'violation'; errorCode: 'READONLY_VIOLATION'; errorMessage: string; observedAt?: number };

export interface ChildExitReport {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  drained: boolean;
  streamComplete: boolean;
  error?: string;
}

export interface WatchedChild {
  readonly pid?: number;
  waitFinished(): Promise<ChildExitReport>;
  requestDrain(): Promise<boolean>;
}

export interface ExecutionContext {
  readonly backend: BackendId;
  readonly taskId: string;
  readonly taskBase: string;
  readonly token: string;
  readonly jobToken?: string;
  readonly signal: AbortSignal;
  readonly deadlineAt?: number;
  readonly report: (event: ProgressEvent) => void;
  readonly watchChild: (
    child: ChildProcess,
    options?: { streams?: readonly NodeJS.ReadableStream[]; naturalCloseGraceMs?: number }
  ) => WatchedChild;
  readonly registerSession: (conversationId: string, meta?: { model?: string; effort?: string }) => void;
}

export interface DoctorCheckOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  signal?: AbortSignal;
}

export interface BackendDoctorResult {
  ok: boolean;
  errorCode?: string;
  error?: string;
  detail: Record<string, unknown>;
}

export interface Backend {
  readonly id: BackendId;
  prepare(config: Config, mode: Mode, input: TaskInput, ctx: PrepareContext): Promise<PreparedTask>;
  execute(config: Config, mode: Mode, prepared: PreparedTask, ctx: ExecutionContext): Promise<Execution>;
  query(config: Config, kind: 'quota' | 'models', signal?: AbortSignal): Promise<ToolResult>;
  doctor(config: Config, options?: DoctorCheckOptions): Promise<BackendDoctorResult>;
}
