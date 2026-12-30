# 架构设计与安全保障边界

本文档说明 `agy-codex-bridge` 的内部架构、进程树监护、原子状态机、只读双审计与三平台保障边界。日常安装与使用请直接查看 [README.md](README.md)。

---

## 1. 单运行时双角色架构

同一份构建产物 `dist/index.js` 按显式参数 `--target codex` 或 `--target agy` 运行，缺省即快失败，禁止在单个 MCP 进程内混装双端工具：

| 模块 | 职责与边界 |
| :--- | :--- |
| `src/index.ts` | CLI 入口（`--target codex\|agy`、`--doctor`、`--version`）与 MCP stdio 挂载 |
| `src/tools/` | MCP 工具定义与入参信任边界校验（严格按 `--target` 注册 5 个 Codex 工具或 4 个 Antigravity 工具） |
| `src/protocol/` | `schemaVersion: 3` 结果结构、错误码规则表、续接建议与输出脱敏归一化 |
| `src/tasks/` | 独立 worker、工作区互斥锁、Windows Job Supervisor、Linux `/proc` 与 macOS 进程组排空及原子状态恢复 |
| `src/backends/codex/` | Codex App-Server RPC、轮次控制、工具/消息收集、配额与模型查询（与 agy 后端解耦） |
| `src/backends/agy/` | Antigravity CLI `stream-json` 解析、部分输出落盘、只读守卫插件审计与 `/usage` 配额查询 |
| `src/shared/` | 子进程环境变量清洗与防递归构造、跨平台 CLI 发现与可执行权限校验、文本脱敏与有界截断 |
| `plugins-src/` | 双宿主并列原生插件源（Codex 市场格式 + Antigravity 原生格式）与跨平台安装脚本（`install.ps1`、`install.sh` + `install.mjs`） |

---

## 2. 双向防递归机制

为避免 Antigravity 与 Codex 相互套娃调用：

1. 两端启动真实 CLI（包括任务执行、`query`、`/usage`、`doctor`）时，统一由 `buildChildEnv` 同时注入 `AGY_CODEX_BRIDGE_CHILD=1` 与兼容标志 `CODEX_FOR_AGY_CHILD=1`，并清理内部控制环境变量。
2. 受托子进程内若宿主再次拉起本 MCP 服务，服务正常完成 stdio 握手，但 `tools/list` 固定暴露 **0 个工具**；若被强行 `tools/call`，直接返回 JSON-RPC `-32602` 与 `RECURSION_BLOCKED`。
3. 后端任务准备阶段再执行二次防递归检查，形成双保险。

---

## 3. 单一平铺状态目录与跨端工作区互斥

所有任务记录统一落在单一私有目录：

- **Windows**：`%LOCALAPPDATA%\agy-codex-bridge\state\jobs-v1\`
- **Linux / macOS**：`~/.local/state/agy-codex-bridge/jobs-v1/`

关键机制：

- **跨端工作区互斥**：通过目录内独占硬链接锁与 `.workspace` 唯一准入交接，自动拦截跨 Codex / Antigravity 对同一目录及父子重叠目录的并发写入；跨端冲突提示不泄露对端 `taskId`。
- **按后端严格隔离**：任务查询（`task_id`）、主动等待、取消、断线找回（`view=tasks`）与最近 100 条已完成记录清理均按 `backend` 隔离，会话索引按 `SHA-256(backend + "\0" + conversationId)` 分端落盘。
- **私有目录校验**：
  - **Linux**：强制校验 `stateDir` 与 `jobs-v1` 为当前用户私有权限（`0700`）并拦截所有中间符号链接祖先。
  - **macOS**：保持 `0700` 与符号链接祖先拦截，仅对首级系统别名 `/tmp` 与 `/var`（经 `lstat` + `readlink` 核验指向 `private/tmp` / `private/var`）做精确规范化，后续任何用户软链依然拒绝。
  - **Windows**：拒绝 UNC 网络路径与符号链接/junction。
- **APFS 大小写兼容**：保持 `key()` 与会话 `lookup()` 严格路径绑定（防止删除旧目录并替换为软链劫持原会话，同时避免误合并大小写敏感 APFS 卷）；仅在 macOS `overlaps()` 准入互斥中补充 `bigint` 类型的 `dev + ino` 根-祖先包含校验。
- **系统目录保护**：POSIX 拦截 `/etc`、`/usr`、`/bin`、`/sbin`、`/lib`、`/var`、`/System`、`/Library`、`/private`、`/Applications`（macOS 另保护 `/opt/homebrew`，但精确放行当前用户所有且非全局可写的 `/private/tmp/<subdir>`）。

---

## 4. 三平台进程树监护与排空机制

| 维度 | Windows（正式，`job-object`） | Linux（正式，`procfs`） | macOS（实验性，`process-group-experimental`） |
| :--- | :--- | :--- | :--- |
| 隔离单位 | 独立 Supervisor + 单 `WorkerJob` | 独立 CLI 进程组 + `jobToken` | 复用独立 `detached` worker 作为专属进程组组长 |
| 跨进程组追踪后代 | 支持（Job 内核级追踪） | 支持（追踪保留 `jobToken` 的后代） | **不承诺**（不追踪主动 `setsid` 脱组后代） |
| 排空核验方式 | `JobObjectBasicProcessIdList` + `IsProcessInJob` | `/proc/<pid>/{stat,environ}` 两次空扫描 | `/bin/ps`（`LC_ALL=C TZ=UTC0`）逐 PID 复核 + 两次空扫描 |
| 无法确认排空 | fail-closed，持续保留目录占用 | fail-closed，持续保留目录占用 | fail-closed，持续保留目录占用 |

### Windows：独立 Supervisor 与单 `WorkerJob`

- Worker 与独立 PowerShell Supervisor 均经 CIM（`CREATE_BREAKAWAY_FROM_JOB`）脱离宿主进程树，确保宿主超时或断连不会误杀仍在后台执行的任务。
- Supervisor 为任务创建单 `WorkerJob`（开启 `KILL_ON_JOB_CLOSE`），就绪后写入 `.armed` 凭据。
- 需要停止或任务收尾时，Worker 通过 `.drain` / `.drained` 一次性排空协议通知 Supervisor，后者逐一清空执行子树后签发 `.stopped` 退出凭据。
- **Fail-closed 约束**：只读审计与 Git 工作区快照严格发生在后代排空之后；若 Supervisor 在极端情况下被外部强杀，`KILL_ON_JOB_CLOSE` 会终止受控进程树，且因缺失 `.stopped` 凭据持续保留目录占用，不按 PID 消失或超时自动解锁。

### Linux：独立进程组 + `/proc` 二次核验

- CLI 启动在独立进程组（`detached: true`），并注入仅属于 CLI 子树的独立 `jobToken`（不注入 worker 进程，且 `jobToken !== token`）。
- 排空阶段通过 `/proc/<pid>/stat` 与 `/proc/<pid>/environ` 枚举进程组与保留令牌的逃逸后代；在 `SIGTERM` 宽限期后升级 `SIGKILL` 前会重新核对 PID、`starttime` 与 `jobToken`，杜绝 PID/PGID 复用误杀。
- 仅在原 worker 退出且连续两次 `/proc` 空扫描 + `kill(-cliPid, 0)` 返回 `ESRCH` 后固化 `.stopped` 凭据。该机制不强制依赖 cgroup v2；若需内核级阻止任意主动清空环境变量的逃逸进程，请配合容器或 cgroup v2 使用。

### macOS（实验性）：复用 `detached` Worker 进程组 + `/bin/ps` 复核

- macOS 不提供 `/proc` 文件系统，且 `ps eww` 会将环境变量 NUL 分隔压扁为空格并引入权限与敏感信息暴露风险，因此**明确不采用 `ps eww`**。
- 独立 `detached` worker 在启动 CLI 前通过 `/bin/ps` 自检确认 `PID === PGID`（独立进程组组长）；CLI 继承 worker 所在进程组（不再二次 `detached`），确保即便 CLI 派生后代后瞬间退出，worker 仍持续锚定进程组身份。
- Worker 存活排空时通过 `LC_ALL=C TZ=UTC0 /bin/ps -A -o pid= -o pgid= -o lstart=`（超时 2s、输出上限 4 MiB、严格校验 PID 1 / 自身 / 探针完整）枚举目标 PGID 成员，将 `lstart` 规范为 UTC 秒级数字串，逐 PID 复核后再发 `SIGTERM`/`SIGKILL`；若已登记 CLI 脱组或身份变化则立即中止并 fail-closed。
- Worker 异常退出后，冷启动观察者**禁止接管旧 PGID 杀进程**，仅在两次完整空扫描与中间 `kill(-workerPid, 0)` 返回 `ESRCH` 后签发 `.stopped`。
- 已知能力边界：`lstart` 为秒级精度，不承诺追踪主动 `setsid`/`setpgid` 脱离进程组的后代；CI 首版在 GitHub Actions Apple Silicon（`macos-latest`）验证，Intel Mac 暂未独立实测。

---

## 5. 两阶段 `.outcome` 持久恢复与只读双审计

- **违规即时独占**：执行 `antigravity_ask(read_only: true)` 时，若 `ReadonlyAudit` 或只读守卫插件检测到违规写入，会立刻独占写入 `.outcome`（`kind: "violation-observed"`）。
- **终态补齐与防退化**：任务结束后将完整 CLI 数据写入最终 `.outcome`（`kind: "final"`）并保留违规最高优先级；即便后续 `.json` 主记录落盘失败（如磁盘满），观察者仍可从 `.outcome` 恢复真实终态，不会退化为 `WORKER_INTERRUPTED` 或误报成功。
- **专属只读守卫插件**：`antigravity_ask(read_only: true)` 会在 `~/.gemini/config/plugins/agy-codex-bridge-readonly/` 维护专属 `PreToolUse` 钩子（POSIX 下使用绝对 `/bin/sh`、`/bin/cat` 与 `guard.mjs` 绝对路径，无 `PATH` 依赖），并在任务结束后逐步骤核对守卫日志（缺失日志、日志超限、硬链接日志或未识别工具类事件均按 fail-closed 拒绝放行成功）。注意应用层钩子不等同于操作系统级只读挂载。

---

## 6. 协议与安全边界

- **结果协议 `schemaVersion: 3`**：统一返回状态、阶段、进度、脱敏后的错误与 `stderrTail`、受限体积的 `usage`（≤ 4 KiB）、有界响应正文（≤ 512 KiB，保留开头且不误伤代码正文）及安全的续接建议（对敏感失败自动禁止续接）。
- **凭据脱敏与有界内存**：所有流式缓冲、单行 RPC（≤ 5 MiB）、未知事件、工具/消息集合、日志与 `.partial.md` 落盘（含跨分块边界）均有严格上限与凭据脱敏。
- **CLI 发现**：POSIX（Linux / macOS）在显式配置路径与 `PATH` 之后自动补查 `~/.local/bin`、`/usr/local/bin`（macOS 另补 `/opt/homebrew/bin`），并对非 JS 原生二进制执行 `X_OK` 权限校验。
- **成果验收责任**：`SUCCESS` 仅代表 CLI 正常返回，差异核查与测试验收始终由发起方与用户负责；失败、取消与超时均保留已有文件修改与部分输出。
