<#
.SYNOPSIS
  安装或升级 agy-codex-bridge 双宿主原生插件（支持 Codex、Antigravity 或同时安装两端）。
.PARAMETER Target
  安装目标：Both（默认）、Codex 或 Agy。
.PARAMETER Upgrade
  若本机已安装同名 agy-codex-bridge 插件/市场，先卸载旧版本再重装当前目录。
.PARAMETER DryRun
  只打印将要执行的命令与检查结果，不做任何实际修改。
.PARAMETER AgyPath
  可选，手动指定 agy.exe 可执行文件路径。
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install.ps1 -Target Both
#>
param(
  [ValidateSet('Both', 'Codex', 'Agy')]
  [string]$Target = 'Both',
  [switch]$Upgrade,
  [switch]$DryRun,
  [string]$AgyPath
)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$pluginName = 'agy-codex-bridge'
$codexMarketplace = 'agy-codex-bridge-local'
$legacyCodexMarketplaces = @('agy-for-codex-local', 'antigravity-local')

$codexPluginDir = Join-Path $root 'plugins\agy-codex-bridge'
$codexRuntime = Join-Path $codexPluginDir 'runtime\dist\index.js'
$agyPluginDir = Join-Path $root 'antigravity-plugin\agy-codex-bridge'
$agyRuntime = Join-Path $agyPluginDir 'runtime\dist\index.js'

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { throw '未找到 Node.js。请先安装 Node.js 20 或更高版本。' }
$nodeVersion = (& node --version).Trim()
$nodeMajor = [int](($nodeVersion -replace '^v', '') -split '\.')[0]
if ($nodeMajor -lt 20) { throw "Node.js 版本过低（当前 $nodeVersion），需要 20 或更高版本。" }

function Resolve-Agy([string]$Explicit) {
  if ($Explicit) {
    if (-not (Test-Path -LiteralPath $Explicit -PathType Leaf)) { throw "指定的 -AgyPath 不存在：$Explicit" }
    return (Resolve-Path -LiteralPath $Explicit).Path
  }
  if ($env:AGY_CODEX_BRIDGE_AGY_PATH) {
    if (-not (Test-Path -LiteralPath $env:AGY_CODEX_BRIDGE_AGY_PATH -PathType Leaf)) { throw "AGY_CODEX_BRIDGE_AGY_PATH 指向的文件不存在：$($env:AGY_CODEX_BRIDGE_AGY_PATH)" }
    return (Resolve-Path -LiteralPath $env:AGY_CODEX_BRIDGE_AGY_PATH).Path
  }
  if ($env:AGY_PATH) {
    if (-not (Test-Path -LiteralPath $env:AGY_PATH -PathType Leaf)) { throw "AGY_PATH 指向的文件不存在：$($env:AGY_PATH)" }
    return (Resolve-Path -LiteralPath $env:AGY_PATH).Path
  }
  $cmd = Get-Command agy -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  if ($env:LOCALAPPDATA) {
    $fallback = Join-Path $env:LOCALAPPDATA 'agy\bin\agy.exe'
    if (Test-Path -LiteralPath $fallback -PathType Leaf) { return $fallback }
  }
  return $null
}

function Invoke-Step([string]$Executable, [string[]]$Arguments) {
  $line = ($Arguments | ForEach-Object { if ($_ -match '\s') { '"' + $_ + '"' } else { $_ } }) -join ' '
  Write-Host ("> $Executable $line")
  if ($DryRun) { return '' }
  $output = & $Executable @Arguments
  if ($LASTEXITCODE -ne 0) { throw "$Executable 执行失败（退出码 $LASTEXITCODE）。" }
  return $output
}

function Install-CodexSide {
  Write-Host "`n== Codex 宿主插件（--target agy，注册 antigravity_*） =="
  if (-not (Test-Path -LiteralPath $codexRuntime -PathType Leaf)) {
    throw '安装包不完整：缺少 plugins\agy-codex-bridge\runtime\dist\index.js。请完整解压 ZIP 后运行。'
  }
  if (-not (Get-Command codex -ErrorAction SilentlyContinue)) {
    if ($DryRun) { Write-Warning '未找到 codex 命令。正式安装前请先安装 Codex CLI。' }
    else { throw '未找到 codex 命令。请先安装 Codex CLI。' }
  }
  if (-not (Resolve-Agy $AgyPath)) {
    Write-Warning '未找到 agy CLI。Codex 插件可以安装，但委派任务前需安装并登录 agy 或配置 agyPath。'
  }
  $registered = @()
  $marketplaceRoots = @{}
  if (-not $DryRun) {
    $lines = & codex plugin marketplace list
    if ($LASTEXITCODE -ne 0) { throw "codex plugin marketplace list 执行失败（退出码 $LASTEXITCODE）。" }
    foreach ($line in $lines) {
      if ($line -match '^\s*(\S+)\s+(.+?)\s*$' -and $Matches[1] -ne 'MARKETPLACE') {
        $registered += $Matches[1]
        $marketplaceRoots[$Matches[1]] = $Matches[2]
      }
    }
  }
  foreach ($legacy in $legacyCodexMarketplaces) {
    if ($registered -contains $legacy) {
      throw @"
Codex 已注册旧插件市场 $legacy。为避免重复注册 antigravity_* 工具，请先结束活动任务并手动卸载旧插件（不会删除旧状态目录）：
  codex plugin remove <旧插件名>@$legacy
  codex plugin marketplace remove $legacy
完成后重新运行本脚本。
"@
    }
  }
  $previousRoot = $marketplaceRoots[$codexMarketplace]
  $removedOld = $false
  if ($DryRun) {
    if ($Upgrade) {
      [void](Invoke-Step 'codex' @('plugin', 'remove', "$pluginName@$codexMarketplace"))
      [void](Invoke-Step 'codex' @('plugin', 'marketplace', 'remove', $codexMarketplace))
    }
  } elseif ($registered -contains $codexMarketplace) {
    if (-not $Upgrade) {
      throw "Codex 已注册市场 $codexMarketplace。如需升级请先结束活动任务并附加 -Upgrade 参数。"
    }
    [void](Invoke-Step 'codex' @('plugin', 'remove', "$pluginName@$codexMarketplace"))
    [void](Invoke-Step 'codex' @('plugin', 'marketplace', 'remove', $codexMarketplace))
    $removedOld = $true
  }
  try {
    [void](Invoke-Step 'codex' @('plugin', 'marketplace', 'add', $root))
    [void](Invoke-Step 'codex' @('plugin', 'add', "$pluginName@$codexMarketplace"))
  } catch {
    if ($removedOld -and $previousRoot) {
      Write-Warning "新版本安装失败，正在尝试恢复旧市场目录：$previousRoot"
      if (Test-Path -LiteralPath $previousRoot -PathType Container) {
        & codex plugin marketplace add $previousRoot *> $null
        if ($LASTEXITCODE -eq 0) { & codex plugin add "$pluginName@$codexMarketplace" *> $null }
      }
      Write-Warning "如未自动恢复，请手工执行：`n  codex plugin marketplace add `"$previousRoot`"`n  codex plugin add $pluginName@$codexMarketplace"
    }
    throw
  }
  Write-Host "Codex 注册路径：$codexPluginDir（MCP 参数：--target agy）"
}

function Install-AgySide {
  Write-Host "`n== Antigravity 宿主插件（--target codex，注册 codex_*） =="
  if (-not (Test-Path -LiteralPath (Join-Path $agyPluginDir 'plugin.json') -PathType Leaf) -or
      -not (Test-Path -LiteralPath $agyRuntime -PathType Leaf)) {
    throw '安装包不完整：缺少 antigravity-plugin\agy-codex-bridge\plugin.json 或 runtime\dist\index.js。'
  }
  $agy = Resolve-Agy $AgyPath
  if (-not $agy) {
    if ($DryRun) {
      Write-Warning '未找到 agy CLI。DryRun 将使用占位命令名 agy。'
      $agy = 'agy'
    } else {
      throw '未找到 agy CLI。请先安装 Antigravity CLI，或通过 -AgyPath / AGY_PATH 指定路径。'
    }
  }
  if (-not (Get-Command codex -ErrorAction SilentlyContinue)) {
    Write-Warning '未在 PATH 中找到 codex。Antigravity 插件可以安装，但委派任务前需安装并登录 Codex CLI 或配置 codexPath。'
  }
  [void](Invoke-Step $agy @('plugin', 'validate', '--strict', '--json', $agyPluginDir))
  $uninstalledAgy = $false
  if ($DryRun) {
    if ($Upgrade) { [void](Invoke-Step $agy @('plugin', 'uninstall', $pluginName)) }
  } else {
    $listJson = (& $agy plugin list --json) -join "`n"
    if ($LASTEXITCODE -ne 0) { throw "agy plugin list --json 执行失败（退出码 $LASTEXITCODE）。" }
    $plugins = @(if ($listJson -and $listJson.Trim()) { $listJson | ConvertFrom-Json } else { @() })
    if ($plugins | Where-Object { $_.name -eq 'codex-for-agy' }) {
      throw '检测到旧版 Antigravity 插件 codex-for-agy。为避免重复注册 codex_* 工具，请先结束活动任务并运行：agy plugin uninstall codex-for-agy（旧状态目录不会被删除），再重新运行本脚本。'
    }
    if ($plugins | Where-Object { $_.name -eq $pluginName }) {
      if (-not $Upgrade) {
        throw "已安装 $pluginName。如需覆盖升级请先结束活动任务并附加 -Upgrade 参数。"
      }
      [void](Invoke-Step $agy @('plugin', 'uninstall', $pluginName))
      $uninstalledAgy = $true
    }
  }
  try {
    [void](Invoke-Step $agy @('plugin', 'install', $agyPluginDir))
  } catch {
    if ($uninstalledAgy) {
      Write-Warning "Antigravity 插件升级安装失败，旧版已卸载。排查磁盘或权限后可手工重装：`n  `"$agy`" plugin install `"$agyPluginDir`""
    }
    throw
  }
  [void](Invoke-Step $agy @('plugin', 'list', '--json'))
  Write-Host "Antigravity 源目录：$agyPluginDir（MCP 参数：--target codex）"
}

if ($Target -eq 'Both' -or $Target -eq 'Codex') { Install-CodexSide }
if ($Target -eq 'Both' -or $Target -eq 'Agy') { Install-AgySide }

if ($DryRun) {
  Write-Host "`n（DryRun：以上命令未实际执行）"
} else {
  Write-Host "`n安装完成（升级与卸载均不会删除旧状态目录或配置）。"
  Write-Host "建议运行双端自检：node `"$agyRuntime`" --doctor"
  Write-Host '提示：Codex 市场引用了本解压目录，请保留在长期位置勿删除。'
}
