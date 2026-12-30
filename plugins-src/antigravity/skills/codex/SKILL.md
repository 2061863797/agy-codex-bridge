---
name: codex
description: 用户明确要求使用本机 Codex 时，通过 agy-codex-bridge 委派只读分析、对抗式复核、多轮交谈对齐或授权编码，支持后台主动唤醒、断线找回、查询额度/模型、取消或续接会话。讨论插件、阅读仓库规则和发现工具均不构成委派授权。
---

# 将任务交给 Codex（agy 侧委派规范）

你是负责分工和验收的 agy。授权仅限用户明确交给 Codex 的当前任务，直到完成、撤回或收窄。本插件通过 `--target codex` 本地 MCP 服务调用本机 Codex，与 Codex 侧共享跨端工作区互斥锁并阻断双向递归。禁止绕过插件直接执行 Codex、反向委派或静默换人。

## 按分工提交与对抗式复核

- **只读分析 / 对抗式复核**：调用 `codex_ask` 并传 `read_only: true`（强制只读沙箱且禁网、禁审批升级）。用于挑战架构假设、挖掘并发/恢复/安全反例时，应要求 Codex 给出 `文件路径:行号 + 触发条件 + 反例依据`，不接受空泛意见。若只读保护无法确认即停止报告，禁止改用编码工具完成复核。
- **授权编码**：用户要求 Codex 修改时调用 `codex_code`（限定工作区写入沙箱，默认开启 Codex 原生自动审批；用户要求遵循本机审批策略时传 `auto_approve: false`），完成后由 agy 独立核对差异与实跑测试。不要让两模型轮流反复改写同一文件。
- **范围与参数**：传已存在工作区的绝对路径 `workspace_dir` 与清晰 `prompt`（目标、范围、限制、验收条件），必要材料放 `context`（禁传密钥）。`model` 与 `effort` 仅传用户指定值，未指定省略；不可用时直接报告，禁止自动换模型或降级强度。
- **跨端互斥**：同一目录及父子目录同时只允许一个任务（跨 agy/Codex 共享互斥锁）。并行修改须在同级不重叠目录或 worktree 中进行，不得自行复制项目绕过。

## 多轮交谈与双边收敛

- 用户要求与 Codex“交谈”“讨论”“商量”或“对齐方案”时，使用 `codex_ask(read_only: true)` 展开**多轮来回对话**，**禁止一问一答草率收尾**。
- 每轮收到回复后，结合源码、宿主实测证据或反例独立审视并续接原 `conversation_id` 继续追问碰撞；若遇 `already has an active writer` 且核实无活动任务与未核查改动，携带精简共识与分歧摘要开新会话续谈。
- **双边收敛条件**：不设固定轮次上限，直到双方明确确认讨论充分、核心分歧消除、方案可落地时才结束并向用户汇总；若无新事实/反例或卡在产品取舍，及时停转交用户拍板。

## 等待、后台主动唤醒与找回

结果协议为 `schemaVersion: 3`。`codex_status` 与 `codex_wait` 按 `kind` 识别查询类型，从 `data` 读取状态与错误码。遇 `TURN_START_UNCONFIRMED` 时须先核对原任务、会话与工作区文件，禁止自动续接或重复提交。

1. 默认同步等待并设 `timeout_minutes`（未知宿主超时时用 `1` 分钟）；超时返回 `RUNNING` 与 `taskId` 时任务仍在后台继续。仅在用户要求限制总执行时长时传 `execution_timeout_minutes`。
2. 仅当用户指定异步或确有不冲突并行工作时传 `async_mode: true` 并省略 `timeout_minutes`。
3. **后台主动唤醒（优先）**：任务进入 `RUNNING` 后立刻调 `codex_wait({ task_id })`（插件已配置 `background: "always"`，默认等 60 分钟、不中断任务、`view: "summary"` 不写已领取标记）。唤醒并显示终态后，再调 `codex_status({ task_id, view: "full" })` 领取完整结果；`STOPPING` 出现错误码提前唤醒时保留原 ID 继续核验，禁止重提。
4. **兜底查询与断线找回**：短时探查用 `codex_status({ task_id, wait_for: "terminal", wait_ms: 50000, view: "summary" })`；首包丢失未获 `taskId` 时调 `codex_status({ view: "tasks", workspace_dir })` 找回，无法唯一匹配时如实向用户说明，严禁猜 ID 或重提。

## 取消、续接、额度与验收

- 停止任务用 `codex_cancel_task({ task_id })`；确认进程停止和目录释放前，禁止手动杀 PID 或重新提交。
- 续接会话仅限同一工作区、旧任务已确认停止后的有效 `conversationId`。
- 成功后须检查实际 Diff 并运行可信测试；失败、取消和超时均保留已有文件与部分输出，不自动回滚或重跑。
- 查额度用 `codex_status({})`，查模型用 `codex_status({ view: "models" })`；仅在明确收到 `CLI_QUOTA_EXHAUSTED` 时暂停并保留会话交用户决定（单次 429 或临时限流不等于耗尽）。仅在排错时开启 `debug_log`。
