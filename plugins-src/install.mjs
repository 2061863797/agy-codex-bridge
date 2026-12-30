import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import util from 'node:util';

const root = path.dirname(fileURLToPath(import.meta.url));
const name = 'agy-codex-bridge', market = name + '-local', plugin = name + '@' + market;
const codexDir = path.join(root, 'plugins', name), agyDir = path.join(root, 'antigravity-plugin', name);
const runtime = dir => path.join(dir, 'runtime', 'dist', 'index.js');
const win = process.platform === 'win32';
const command = args => args.map(arg => /^[\w@./:=+-]+$/.test(arg) ? arg : "'" + arg.replace(/'/g, "'\\''") + "'").join(' ');

function executable(file) {
  try {
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return false;
    if (!win) fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch { return false; }
}

function findCli(cli) {
  const dirs = (process.env.PATH ?? '').split(path.delimiter).map(dir => dir.replace(/^"|"$/g, ''));
  if (!win) {
    dirs.push(path.join(os.homedir(), '.local', 'bin'), '/usr/local/bin');
    if (process.platform === 'darwin') dirs.push('/opt/homebrew/bin');
  } else if (cli === 'agy' && process.env.LOCALAPPDATA) {
    dirs.push(path.join(process.env.LOCALAPPDATA, 'agy', 'bin'));
  }
  return dirs.filter(path.isAbsolute).map(dir => path.join(dir, win ? cli + '.exe' : cli)).find(executable);
}

function requireFile(file) {
  if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile())
    throw new Error(`安装包不完整，缺少 ${path.relative(root, file)}。请完整解压 ZIP 后运行。`);
}

function marketplaces(output) {
  let previous;
  for (const line of output.split(/\r?\n/)) {
    const match = /^(\S+)(?:\s+(.+))?$/.exec(line.trim());
    const id = match?.[1].toLowerCase();
    if (id === 'agy-for-codex-local' || id === 'antigravity-local')
      throw new Error(`已注册旧市场 ${id}。请先结束活动任务并手工卸载旧插件及市场，保留旧状态目录。\n`
        + `  codex plugin remove <旧插件名>@${id}\n  codex plugin marketplace remove ${id}`);
    if (id !== market) continue;
    if (!match[2] || previous) throw new Error(`无法确定 ${market} 原市场目录，请检查 codex plugin marketplace list。`);
    previous = match[2];
  }
  return previous;
}

function checkPlugins(output) {
  let plugins;
  try { plugins = JSON.parse(output.trim() || '[]'); }
  catch { throw new Error('agy plugin list --json 未返回有效 JSON。'); }
  if (!Array.isArray(plugins) || plugins.some(p => typeof p?.name !== 'string')) throw new Error('无法识别 agy plugin list --json 的输出。');
  const names = plugins.map(p => p.name.toLowerCase());
  if (names.includes('codex-for-agy'))
    throw new Error('检测到旧插件 codex-for-agy。请先结束活动任务并运行 agy plugin uninstall codex-for-agy，旧状态目录将保留。');
  return names.includes(name);
}

function installCodex(run, codex, replace, previous) {
  console.log('\n== Codex 宿主插件（--target agy，注册 antigravity_*）==');
  let removed = false, removedMarket = false, addedMarket = false;
  try {
    if (replace) {
      run(codex, 'remove', plugin);
      removed = true;
      run(codex, 'marketplace', 'remove', market);
      removedMarket = true;
    }
    run(codex, 'marketplace', 'add', root);
    addedMarket = true;
    run(codex, 'add', plugin);
  } catch (error) {
    if (removed && previous) {
      console.warn('升级失败，尝试恢复原 Codex 插件市场。');
      try {
        if (removedMarket) {
          if (!path.isAbsolute(previous) || !fs.statSync(previous, { throwIfNoEntry: false })?.isDirectory())
            throw new Error('原市场目录不可用。');
          if (addedMarket) run(codex, 'marketplace', 'remove', market);
          run(codex, 'marketplace', 'add', previous);
        }
        run(codex, 'add', plugin);
        console.warn('已重新注册原市场和插件。');
      } catch (restoreError) {
        console.warn(`自动恢复失败（${restoreError.message}），请核对市场后手工恢复。\n`
          + `  ${command([codex, 'plugin', 'marketplace', 'add', previous])}\n  ${command([codex, 'plugin', 'add', plugin])}`);
      }
    }
    throw error;
  }
  console.log('Codex 注册路径为 ' + codexDir + '。请保留此解压目录。');
}

function installAgy(run, agy, replace) {
  console.log('\n== Antigravity 宿主插件（--target codex，注册 codex_*）==');
  if (replace) run(agy, 'uninstall', name);
  try { run(agy, 'install', agyDir); }
  catch (error) {
    if (replace) console.warn('Antigravity 升级失败，旧插件已卸载。排查磁盘或权限后可手工重装。\n  '
      + command([agy, 'plugin', 'install', agyDir]));
    throw error;
  }
  run(agy, 'list', '--json');
  console.log('Antigravity 源目录为 ' + agyDir);
}

function main() {
  if (Number(process.versions.node.split('.')[0]) < 20) throw new Error(`当前为 ${process.version}，需要 Node.js 20 或更高版本。`);
  const { values } = util.parseArgs({ options: {
    target: { type: 'string', default: 'both' }, upgrade: { type: 'boolean' },
    'dry-run': { type: 'boolean' }, 'agy-path': { type: 'string' }
  } });
  const { target, upgrade, 'dry-run': dry } = values;
  if (!['both', 'agy', 'codex'].includes(target)) throw new Error('--target 必须为 both、codex 或 agy。');
  const wantCodex = target !== 'agy', wantAgy = target !== 'codex';
  if (wantCodex) requireFile(runtime(codexDir));
  if (wantAgy) { requireFile(path.join(agyDir, 'plugin.json')); requireFile(runtime(agyDir)); }
  const explicit = values['agy-path'] ?? (process.env.AGY_CODEX_BRIDGE_AGY_PATH || process.env.AGY_PATH || undefined);
  if (explicit !== undefined && !executable(path.resolve(explicit))) throw new Error('指定的 agy 路径不存在或不可执行。');
  const agy = explicit ? path.resolve(explicit) : findCli('agy'), codex = findCli('codex');
  if (!codex && wantCodex && !dry) throw new Error('未找到 codex，请先安装 Codex CLI。');
  if (!agy && wantAgy && !dry) throw new Error('未找到 agy，请安装 Antigravity CLI 或使用 --agy-path 指定路径。');
  if (!codex) console.warn('未找到 codex，正式使用前请安装并登录 Codex CLI 或配置 codexPath。');
  if (!agy) console.warn('未找到 agy，正式使用前请安装并登录 Antigravity CLI 或配置 agyPath。');

  const run = (file, ...args) => {
    console.log('> ' + command([file, 'plugin', ...args]));
    if (dry) return '';
    const result = spawnSync(file, ['plugin', ...args], { encoding: 'utf8', windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
    if (result.error || result.status !== 0)
      throw new Error(`${path.basename(file)} 执行失败（${result.error?.code ?? result.signal ?? '退出码 ' + result.status}）。`);
    return result.stdout;
  };

  // 双端先完成检查，避免第二端冲突时第一端已经被替换。
  const previous = wantCodex && !dry ? marketplaces(run(codex, 'marketplace', 'list')) : undefined;
  if (previous && !upgrade) throw new Error(`已注册市场 ${market}，请先结束活动任务并附加 --upgrade。`);
  if (wantAgy) run(agy ?? 'agy', 'validate', '--strict', '--json', agyDir);
  const installed = wantAgy && !dry && checkPlugins(run(agy, 'list', '--json'));
  if (installed && !upgrade) throw new Error(`已安装 ${name}，请先结束活动任务并附加 --upgrade。`);
  if (wantCodex) installCodex(run, codex ?? 'codex', upgrade && (dry || !!previous), previous);
  if (wantAgy) installAgy(run, agy ?? 'agy', upgrade && (dry || installed));
  if (dry) console.log('\nDryRun 仅预览命令，未调用宿主 CLI 或修改配置。');
  else {
    console.log('\n安装完成。升级与卸载均保留旧状态目录和配置。');
    console.log('建议运行双端自检\n  ' + command(['node', runtime(wantAgy ? agyDir : codexDir), '--doctor']));
  }
}

try { main(); }
catch (error) { console.error(error.message); process.exitCode = 1; }
