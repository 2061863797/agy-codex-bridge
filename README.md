<p align="center">
  <a href="https://huiyan.space/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="assets/huiyan-card-dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset="assets/huiyan-card-light.svg" />
      <img alt="AI 订阅与商城（huiyan.space）" src="assets/huiyan-card-light.svg" width="100%" />
    </picture>
  </a>
</p>

# agy ↔ Codex Bridge

将 [agy-for-codex](https://github.com/2061863797/agy-for-codex) 与 [codex-for-agy](https://github.com/2061863797/codex-for-agy) 融合为一套**单一精炼内核、显式双角色 MCP 与双宿主原生插件**，实现 **Codex CLI** 与 **Antigravity (`agy` CLI / 桌面应用)** 之间的安全双向委派。

**1.0.0 · 单二进制显式 `--target` · 结果协议 `schemaVersion: 3` · 跨端工作区互斥 + 双向防递归**

[快速开始](#快速开始) · [下载插件包](https://github.com/2061863797/agy-codex-bridge/releases) · [插件安装说明](plugins-src/README.md) · [配置与环境变量](#配置与环境变量) · [安全与平台保障边界](#安全与平台保障边界)

## 核心特性

- **单运行时双角色隔离**：同一份 `dist/index.js` 按显式参数 `--target codex`（给 Antigravity 宿主，只注册 `codex_*` 5 工具）或 `--target agy`（给 Codex 宿主，只注册 `antigravity_*` 4 工具）运行，缺省即快失败，零跨端工具污染。
- **单一平铺状态目录与跨端工作区互斥**：所有任务统一落盘于 `%LOCALAPPDATA%\agy-codex-bridge\state\jobs-v1\`（POSIX `~/.local/state/agy-codex-bridge/jobs-v1/`），跨 Codex/agy 自动拦截同一目录及父子目录并发写入（且跨端冲突不泄露对端 `taskId`）；查询、等待、取消、断线找回（`view=tasks`）与最近 100 条历史清理均按后端严格隔离。
- **双向递归零工具拦截**：两端启动真实 CLI（含 `execute`、`query`、`doctor`、`/usage`）均注入 `AGY_CODEX_BRIDGE_CHILD=1` 与 `CODEX_FOR_AGY_CHILD=1`；受托子进程内加载 MCP 时正常完成 stdio 握手但暴露 **0 个工具**，强行调用返回 JSON-RPC `-32602` + `RECURSION_BLOCKED`，后端入口再做二次拦截。
- **统一进程树安全与两阶段 `.outcome` 持久恢复**：
  - **Windows**：Worker 与独立 Supervisor 均经 CIM (`CREATE_BREAKAWAY_FROM_JOB`) 脱离宿主进程树；单 `WorkerJob`（`KILL_ON_JOB_CLOSE`）配合 `JobObjectBasicProcessIdList` + `IsProcessInJob` 实现一次性 `.drain/.drained` 执行子树排空与 `.stopped` 退出凭据，确保只读审计与 Git 快照严格发生在后代清空之后。
  - **Linux**：独立 CLI 子进程组 + 独立 `jobToken`（不注入 worker）+ 连续两次 `/proc` 扫描 + `SIGKILL` 前身份复核 + 固化 `.stopped`。
  - **`.outcome` 持久恢复**：`ReadonlyAudit` 捕获违规立即独占写入 `violation-observed`，执行结束后保留违规优先级并补齐完整最终结果，避免 `.json` 写失败时退化为 `WORKER_INTERRUPTED`。
- **双宿主并列原生插件**：同一打包器产出含自包含 `runtime/` 的双并列插件根（Codex 市场格式 + Antigravity 原生格式），支持统一 `install.ps1 -Target Both|Codex|Agy [-Upgrade] [-DryRun]`。

## 提供的工具

| 运行角色 | 工具清单 | 特点 |
| --- | --- | --- |
| `--target codex`（Antigravity 侧） | `codex_ask`、`codex_code`、`codex_status`、`codex_wait`、`codex_cancel_task` | `codex_ask` 硬只读沙箱；`codex_status` 支持 `{}` 额度、`view=models`、`view=tasks`、`task_id`；`codex_wait` 配置 `background: "always"` 后台主动唤醒 |
| `--target agy`（Codex 侧） | `antigravity_ask`、`antigravity_code`、`antigravity_status`、`antigravity_cancel_task` | `antigravity_ask` 支持可选 `read_only`（专属守卫插件 `agy-codex-bridge-readonly` + 双审计）与 `cli_mode=plan`；`antigravity_status` 支持 `{}` 原生 `/usage` 额度、`view=tasks` 断线找回与 `task_id` |

## 快速开始

提供三种接入方式（同一宿主仅保留一种，避免重复注册工具）：

### 方式一：下载双宿主插件包一键安装（推荐，自带全部 Skill 与规则）

直接从 [GitHub Releases](https://github.com/2061863797/agy-codex-bridge/releases) 下载最新 `agy-codex-bridge-plugin-1.0.0.zip`，完整解压到**长期保留**的本地目录（例如 `%LOCALAPPDATA%\agy-codex-bridge\agy-codex-bridge-plugin-1.0.0`），在解压目录内执行：

```powershell
# 先预演检查，再同时安装到 Codex 与 Antigravity
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Target Both -DryRun
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Target Both

# 仅安装单端或升级已有版本
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Target Agy -Upgrade
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Target Codex -Upgrade
```

插件包自带独立运行时、全部生产依赖、`/codex` 与 `/codex-完美协作`（Antigravity 侧）以及 `antigravity-delegation`（Codex 侧）技能；详细说明见 [plugins-src/README.md](plugins-src/README.md)。

### 方式二：通过 `npx` 免下载直接使用（纯 MCP 轻量接入）

无需克隆源码仓库或下载 ZIP，直接通过 `npx` 启动对应角色的 MCP 服务或双端自检：

```powershell
# 运行双端环境自检
npx -y agy-codex-bridge --doctor
```

- **在 Codex 中手动接入（`~/.codex/config.toml`）**：

```toml
[mcp_servers.agy-codex-bridge-agy]
command = "npx"
args = ["-y", "agy-codex-bridge", "--target", "agy"]
```

- **在 Antigravity 中手动接入（MCP 配置）**：

```json
{
  "mcpServers": {
    "codex": {
      "command": "npx",
      "args": ["-y", "agy-codex-bridge", "--target", "codex"],
      "timeoutSeconds": -1,
      "tools": {
        "codex_wait": { "background": "always" }
      }
    }
  }
}
```

> 提示：`npx` 方式仅提供 MCP 工具；如需自动装入配套 Skill 与常驻防误触发规则，请使用方式一。

### 方式三：从源码克隆构建与本地打包

```powershell
git clone https://github.com/2061863797/agy-codex-bridge.git
cd agy-codex-bridge
npm ci
npm run check
node dist/index.js --doctor
npm run package:plugin
```

`--doctor` 支持 `--target codex|agy|all`（默认 `all`），检查统一配置、本机状态目录原子硬链接与路径安全、Windows PowerShell `FullLanguage`、旧版并存插件冲突提示，以及两端 CLI 版本/认证/守卫状态。`npm run package:plugin` 会在 `release/` 下生成自包含插件目录与 UTF-8 ZIP 压缩包。

## 配置与环境变量

默认配置路径（无需配置即可开箱跟随两端本机默认模型与强度）：
- Windows：`%LOCALAPPDATA%\agy-codex-bridge\config.json`
- macOS / Linux：`~/.config/agy-codex-bridge/config.json`

示例见 [config.example.json](config.example.json)：

```json
{
  "schemaVersion": 1,
  "stateDir": "C:/Users/<User>/AppData/Local/agy-codex-bridge/state",
  "codex": {
    "codexPath": "C:/path/to/codex.exe",
    "defaultModel": "gpt-5-codex",
    "defaultEffort": "high",
    "defaultAutoApprove": true
  },
  "agy": {
    "agyPath": "C:/Users/<User>/AppData/Local/agy/bin/agy.exe",
    "defaultModel": "gemini-4-neon-high",
    "defaultEffort": "high",
    "defaultAutoApprove": true
  }
}
```

| 环境变量 | 作用 |
| --- | --- |
| `AGY_CODEX_BRIDGE_CONFIG` | 指定配置文件绝对路径 |
| `AGY_CODEX_BRIDGE_STATE_DIR` | 覆盖 `stateDir`（本机支持原子硬链接的绝对目录） |
| `AGY_CODEX_BRIDGE_CODEX_PATH` | 覆盖 `codex.codexPath` |
| `AGY_CODEX_BRIDGE_AGY_PATH` / `AGY_PATH` | 覆盖 `agy.agyPath` |
| `AGY_CODEX_BRIDGE_SKIP_AGY_VERSION_CHECK` | 设为 `1` 时跳过 `agy >= 1.1.15` 版本预检 |

## 安全与平台保障边界

- **单用户私有状态目录**：POSIX 下强制校验 `stateDir` 与 `jobs-v1` 为当前用户私有权限（`0700`）并拒绝符号链接；Windows 下默认 `%LOCALAPPDATA%\agy-codex-bridge\state` 具备单用户隔离，若通过 `stateDir` 或 `AGY_CODEX_BRIDGE_STATE_DIR` 指定自定义本地目录，请确保该目录为当前用户私有（不支持 UNC、符号链接/junction 或多用户共享可写目录）。
- **Windows 唯一 Supervisor**：Worker 与 Supervisor 均脱离宿主进程树；若 Supervisor 在极端情况下被外部手动强杀，`KILL_ON_JOB_CLOSE` 会终止受控进程树，且因缺失 `.stopped` 凭据按 **fail-closed** 持续保留目录占用，不按 PID 消失或超时自动解锁。
- **Linux 轻量停止保障**：采用独立 CLI 子进程组 + 独立 `jobToken` + 两次 `/proc` 空扫描 + 信号前身份复核，不强制依赖 cgroup v2。覆盖进程组与保留环境变量标记的逃逸后代；若需内核级阻止任意清空环境变量的进程，应配合容器或 cgroup v2 使用。
- **agy 只读守卫**：`antigravity_ask(read_only: true)` 在 `~/.gemini/config/plugins/agy-codex-bridge-readonly/` 维护专属 `PreToolUse` 守卫并在任务结束后逐步骤核对守卫日志，但不等同于操作系统级只读挂载。
- **成果验收**：`SUCCESS` 仅代表 CLI 正常返回，差异核查与测试验收始终由发起方与用户负责；失败、取消与超时均保留已有文件修改与部分输出。

## 许可证

[MIT](LICENSE)，第三方声明见 [NOTICE](NOTICE)。
