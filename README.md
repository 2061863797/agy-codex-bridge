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

**让 Antigravity (`agy`) 与 Codex 互相委派任务的双向 MCP 与双宿主原生插件。**

**v1.1.0 · Windows 10/11 & Linux 正式支持 · macOS 实验性支持（Node.js ≥ 20）**

[解决什么问题](#解决什么问题) · [快速安装](#快速安装) · [实际使用例子](#实际使用例子) · [工具一览](#工具一览) · [可选配置](#可选配置) · [架构与安全说明](ARCHITECTURE.md)

---

## 解决什么问题

当你同时使用 **Antigravity (`agy`)** 和 **Codex** 开发时，经常需要让两者配合——例如在 Antigravity 里写方案时叫 Codex 只读审查或独立改代码，或者在 Codex 里把调研/模块实现委派给 Antigravity 并行处理。

`agy-codex-bridge` 将原来的 [agy-for-codex](https://github.com/2061863797/agy-for-codex) 与 [codex-for-agy](https://github.com/2061863797/codex-for-agy) 合并为**一套工具、一份配置**：

- **两端互相委派**：Antigravity 可直接调用本机 Codex，Codex 也可直接调用本机 Antigravity，各自复用你本机已登录的 CLI 账号。
- **不撞目录**：两端共享工作区锁，同一个项目目录（含父子目录）不会出现两个智能体同时改花文件。
- **不无限套娃**：自动双向防递归，被委派的一方不会反过来再回调发起方。
- **不丢长任务**：支持异步后台运行、任务完成后主动唤醒、中途取消，以及断线后按目录找回结果。
- **随时查额度**：可直接查询 Codex 或 Antigravity 当前额度与可用模型。

> **平台支持说明**：
> - **Windows 10/11 / Linux**：正式支持。
> - **macOS（实验性支持）**：采用进程组级排空，CI 在 Apple Silicon（`macos-latest`）自动验证，Intel Mac 暂未独立实测；详见 [ARCHITECTURE.md](ARCHITECTURE.md)。

---

## 快速安装

任选下面一种方式接入即可（同一个宿主内不要重复安装多种方式，避免工具重名）：

### 方式一：下载双宿主插件包一键安装（推荐，自带全部 Skill 与规则）

1. 前往 [GitHub Releases](https://github.com/2061863797/agy-codex-bridge/releases) 下载最新 `agy-codex-bridge-plugin-1.1.0.zip`。
2. 完整解压到一个**长期保留**的本地目录（例如 Windows 的 `%LOCALAPPDATA%\agy-codex-bridge\agy-codex-bridge-plugin-1.1.0` 或 Linux / macOS 的 `~/.local/share/agy-codex-bridge/agy-codex-bridge-plugin-1.1.0`）。
3. 在解压根目录执行对应平台安装命令：

**Windows（PowerShell）**：

```powershell
# 先预演检查，再同时安装到 Codex 与 Antigravity
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Target Both -DryRun
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Target Both

# 仅安装单端或升级已有版本
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Target Agy -Upgrade
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Target Codex -Upgrade
```

**Linux / macOS（POSIX Shell）**：

```sh
# 先预演检查，再同时安装到 Codex 与 Antigravity
sh ./install.sh --target both --dry-run
sh ./install.sh --target both

# 仅安装单端或升级已有版本
sh ./install.sh --target agy --upgrade
sh ./install.sh --target codex --upgrade
```

插件包自带独立运行时、Antigravity 侧 `/codex` 与 `/codex-完美协作` 技能与防误触发规则，以及 Codex 侧 `antigravity-delegation` 技能；更多参数见 [plugins-src/README.md](plugins-src/README.md)。

### 方式二：通过 `npx` 免下载接入（Windows / Linux / macOS 通用，纯 MCP）

先跑一次双端环境自检，确认本机 `codex` 与 `agy` 可用：

```bash
npx -y agy-codex-bridge --doctor
```

- **在 Codex 中接入**（写入 `~/.codex/config.toml`）：

```toml
[mcp_servers.agy-codex-bridge-agy]
command = "npx"
args = ["-y", "agy-codex-bridge", "--target", "agy"]
```

- **在 Antigravity 中接入**（写入 MCP 配置）：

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

> `npx` 方式只提供 MCP 工具；如需自动安装配套 Skill 和防误触发规则，优先使用方式一。

### 方式三：从源码构建

```bash
git clone https://github.com/2061863797/agy-codex-bridge.git
cd agy-codex-bridge
npm ci
npm run check
node dist/index.js --doctor
npm run package:plugin   # 在 release/ 生成全平台通用插件包与 ZIP
```

---

## 实际使用例子

### 例子 1：在 Antigravity 里让 Codex 只读审查代码

直接在 Antigravity 对话框输入：

> 让 Codex 审查一下 `src/auth/` 的鉴权逻辑，只列风险清单，不要改代码。

实际流程：
1. Antigravity 调用 `codex_ask`（只读沙箱），把目标目录与问题交给本机 Codex。
2. 如果耗时超过同步窗口，任务自动转入后台，Antigravity 通过 `codex_wait` 挂起等待并在完成后自动唤醒（无需手动轮询）。
3. 拿到 Codex 返回的问题清单与 `conversation_id` 后，你可以直接追问继续讨论，或在确认方案后让 Codex 用 `codex_code` 实施修复。

安装了方式一插件包后，还可以直接输入 `/codex-完美协作` 走「先多轮只读对齐 → 授权编码 → 新会话对抗式冷眼复核」完整流程。

### 例子 2：在 Codex 里委派 Antigravity 只读排查再改代码

直接在 Codex 对话框输入：

> 用 Antigravity 只读模式帮我梳理 `src/payments/` 的回调状态机，看看有没有重复扣款风险。

实际流程：
1. Codex 调用 `antigravity_ask(read_only: true)`，在只读守卫保护下让本机 `agy` 分析代码。
2. 若确认有 Bug，可直接复用返回的 `conversation_id` 调用 `antigravity_code` 在同一上下文里动手修复并跑测试。

---

## 工具一览

| 宿主侧 | 启动角色 | 暴露工具 | 用途 |
| :--- | :--- | :--- | :--- |
| **Antigravity 侧** | `--target codex` | `codex_ask`、`codex_code`、`codex_status`、`codex_wait`、`codex_cancel_task` | 只读分析、授权编码、查额度/模型/任务列表、后台主动等待、取消任务 |
| **Codex 侧** | `--target agy` | `antigravity_ask`、`antigravity_code`、`antigravity_status`、`antigravity_cancel_task` | 只读/计划/常规分析、授权编码、查原生 `/usage` 额度与任务找回、取消任务 |

---

## 可选配置

默认**零配置开箱即用**（跟随本机 Codex 与 Antigravity 的默认模型）。如需固定默认模型、推理强度或 CLI 路径，可创建配置文件：

- **Windows**：`%LOCALAPPDATA%\agy-codex-bridge\config.json`
- **Linux / macOS**：`~/.config/agy-codex-bridge/config.json`

完整示例见 [config.example.json](config.example.json)：

```json
{
  "schemaVersion": 1,
  "codex": {
    "defaultModel": "gpt-5-codex",
    "defaultEffort": "high",
    "defaultAutoApprove": true
  },
  "agy": {
    "defaultModel": "gemini-4-neon-high",
    "defaultEffort": "high",
    "defaultAutoApprove": true
  }
}
```

常用环境变量覆盖：

| 环境变量 | 说明 |
| :--- | :--- |
| `AGY_CODEX_BRIDGE_CONFIG` | 指定配置文件绝对路径 |
| `AGY_CODEX_BRIDGE_STATE_DIR` | 指定任务状态目录（需本机私有目录且支持硬链接） |
| `AGY_CODEX_BRIDGE_CODEX_PATH` | 指定 `codex` 可执行文件绝对路径 |
| `AGY_CODEX_BRIDGE_AGY_PATH` / `AGY_PATH` | 指定 `agy` 可执行文件绝对路径 |
| `AGY_CODEX_BRIDGE_SKIP_AGY_VERSION_CHECK` | 设为 `1` 时跳过 `agy >= 1.1.15` 版本预检 |

---

## 更多文档与许可证

- **内部架构与安全边界**（进程树监护、原子状态恢复、只读双审计与三平台保障差异）：[ARCHITECTURE.md](ARCHITECTURE.md)
- **插件打包、升级与旧版迁移说明**：[plugins-src/README.md](plugins-src/README.md)
- **许可证**：[MIT](LICENSE)，第三方声明见 [NOTICE](NOTICE)
