# agy ↔ Codex Bridge 双宿主插件安装包

本安装包包含同一份全平台构建出的运行时与两套并列宿主插件目录，支持在 **Windows、Linux 与 macOS（实验性）** 一键安装至 Codex、Antigravity（CLI 与桌面应用）或同时安装两端：

- `plugins/agy-codex-bridge/` + `.agents/plugins/marketplace.json`：供 **Codex** 安装，MCP 启动参数 `--target agy`（仅暴露 `antigravity_*` 4 个工具与 `antigravity-delegation` 技能）。
- `antigravity-plugin/agy-codex-bridge/`：供 **Antigravity** 安装，MCP 启动参数 `--target codex`（仅暴露 `codex_*` 5 个工具，配置 `codex_wait` 后台主动唤醒，附带 `/codex`、`/codex-完美协作` 技能与 `codex-delegation` 规则）。

## 快速安装

请将 ZIP 完整解压到**长期保留**的目录后，在解压根目录运行对应平台脚本（需要 Node.js ≥ 20）：

### Windows（PowerShell）

```powershell
# 同时安装到 Codex 与 Antigravity（推荐先用 -DryRun 预演）
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Target Both -DryRun
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Target Both

# 仅安装单端或覆盖升级
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Target Agy -Upgrade
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Target Codex -Upgrade
```

### Linux / macOS（POSIX Shell）

```sh
# 同时安装到 Codex 与 Antigravity（推荐先用 --dry-run 预演）
sh ./install.sh --target both --dry-run
sh ./install.sh --target both

# 仅安装单端、覆盖升级或指定 agy 路径
sh ./install.sh --target agy --upgrade
sh ./install.sh --target codex --upgrade
sh ./install.sh --target both --agy-path /path/to/agy
```

> `install.sh` 为极薄 `/bin/sh` 包装，调用同目录零依赖的 `install.mjs`，无需安装 `jq` 或 GNU `sed`。

## 升级与旧插件迁移说明

- 升级或卸载**不会删除**既有状态目录与个人配置。
- 若本机已安装旧版 `agy-for-codex`（市场 `agy-for-codex-local` / `antigravity-local`）或 `codex-for-agy`，安装脚本会提示先确认无活动任务后手动卸载旧插件，避免工具重名冲突。
- 安装后建议运行双端自检：

```sh
node ./antigravity-plugin/agy-codex-bridge/runtime/dist/index.js --doctor
```
