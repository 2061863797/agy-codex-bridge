import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, createUtf8Zip, extractUtf8Zip, parseZipEntries } from './zip.mjs';

const PLUGIN_NAME = 'agy-codex-bridge';
const root = fileURLToPath(new URL('../', import.meta.url));
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));

function existingStat(target) {
  return fs.lstatSync(target, { throwIfNoEntry: false });
}

function rejectLink(target, label = target) {
  const stat = existingStat(target);
  if (stat?.isSymbolicLink()) throw new Error(`拒绝处理符号链接：${label}`);
  return stat;
}

function copyTree(source, target, runtimeOnly = false) {
  const stat = rejectLink(source, source);
  if (!stat) throw new Error(`缺少源路径：${source}`);
  if (stat.isDirectory()) {
    fs.mkdirSync(target, { recursive: true });
    for (const entry of fs.readdirSync(source)) {
      copyTree(path.join(source, entry), path.join(target, entry), runtimeOnly);
    }
  } else if (stat.isFile()) {
    if (!runtimeOnly || !/\.(?:[cm]?ts|map)$/.test(source)) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(source, target);
    }
  } else {
    throw new Error(`拒绝复制特殊文件：${source}`);
  }
}

function verifyDirectoryEntries(directory, output, entries) {
  const rootName = path.basename(directory);
  const map = new Map(entries.map(entry => [entry.name, entry]));
  const seen = new Set();
  const walk = target => {
    const stat = rejectLink(target, target);
    if (!stat) throw new Error(`缺少目录项：${target}`);
    const zipName = path.relative(output, target).split(path.sep).join('/') + (stat.isDirectory() ? '/' : '');
    const expected = map.get(zipName);
    if (!expected) throw new Error(`已有目录项不在 ZIP 中：${zipName}`);
    seen.add(zipName);
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(target)) walk(path.join(target, entry));
    } else if (stat.isFile()) {
      const content = fs.readFileSync(target);
      if (content.length !== expected.size || crc32(content) !== expected.crc) {
        throw new Error(`已有文件内容与 ZIP 不一致：${zipName}`);
      }
    } else {
      throw new Error(`已有目录含特殊文件：${target}`);
    }
  };
  if (!map.has(rootName + '/')) throw new Error(`已有 ZIP 缺少顶层目录：${rootName}`);
  walk(directory);
  for (const zipName of map.keys()) {
    if (!seen.has(zipName)) throw new Error(`已有目录缺少 ZIP 条目：${zipName}`);
  }
}

export function verifyExistingBundle(output, name, expectedVersion) {
  const directory = path.join(output, name);
  const archive = directory + '.zip';
  const dirStat = existingStat(directory);
  const zipStat = existingStat(archive);
  if (!dirStat && !zipStat) return false;
  if (!dirStat || !zipStat || !dirStat.isDirectory() || !zipStat.isFile() || dirStat.isSymbolicLink() || zipStat.isSymbolicLink()) {
    throw new Error(`已有产物不成对或含非普通条目，拒绝覆盖：${directory}`);
  }
  const codexManifest = readJson(path.join(directory, 'plugins', PLUGIN_NAME, 'plugin.json'));
  const agyManifest = readJson(path.join(directory, 'antigravity-plugin', PLUGIN_NAME, 'plugin.json'));
  if (codexManifest.name !== PLUGIN_NAME || codexManifest.version !== expectedVersion
      || agyManifest.name !== PLUGIN_NAME || agyManifest.version !== expectedVersion) {
    throw new Error(`已有目录不是本版本发布产物：${directory}`);
  }
  verifyDirectoryEntries(directory, output, parseZipEntries(archive).entries);
  return true;
}

export function replaceBundle(sourceZip, directory, expectedVersion) {
  const output = path.dirname(directory);
  const name = path.basename(directory);
  const archive = directory + '.zip';
  const temp = fs.mkdtempSync(path.join(output, '.unpack-'));
  const extracted = path.join(temp, name);
  const backup = temp + '.backup';
  const lock = path.join(output, `.${name}.lock`);
  let lockIdentity;
  let primaryError;
  try {
    extractUtf8Zip(sourceZip, temp);
    const top = fs.readdirSync(temp);
    if (top.length !== 1 || top[0] !== name || !existingStat(extracted)?.isDirectory()) {
      throw new Error('源 ZIP 顶层目录与发布目标不符。');
    }
    let fd;
    try { fd = fs.openSync(lock, 'wx', 0o600); }
    catch (error) {
      if (error?.code === 'EEXIST') {
        throw new Error(`存在并发或异常残留的发布锁：${lock}。请先确认没有其他打包进程正在运行，再手动删除该锁文件并重试。`, { cause: error });
      }
      throw error;
    }
    try { lockIdentity = fs.fstatSync(fd, { bigint: true }); }
    finally { fs.closeSync(fd); }

    const existed = verifyExistingBundle(output, name, expectedVersion);
    if (existed) fs.renameSync(directory, backup);
    let placedDir = false;
    try {
      fs.renameSync(extracted, directory);
      placedDir = true;
      fs.renameSync(sourceZip, archive);
    } catch (error) {
      try {
        if (placedDir) fs.renameSync(directory, extracted);
        if (existed) fs.renameSync(backup, directory);
      } catch (restoreError) {
        throw new AggregateError([error, restoreError], `替换失败且回滚失败，请检查：${existed ? backup : directory}`);
      }
      throw error;
    }
    if (existed) {
      try { fs.rmSync(backup, { recursive: true, force: true, maxRetries: 2 }); }
      catch (error) { console.error(`发布已完成，清理旧备份失败：${backup}`, error); }
    }
    return { directory, zip: archive };
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    const cleanupErrors = [];
    try { fs.rmSync(temp, { recursive: true, force: true, maxRetries: 2 }); }
    catch (error) { cleanupErrors.push(error); }
    if (lockIdentity) {
      try {
        const current = fs.lstatSync(lock, { bigint: true });
        if (current.dev !== lockIdentity.dev || current.ino !== lockIdentity.ino) throw new Error('发布锁身份已变化');
        fs.unlinkSync(lock);
      } catch (error) { cleanupErrors.push(error); }
    }
    if (cleanupErrors.length) {
      if (primaryError) cleanupErrors.unshift(primaryError);
      throw new AggregateError(cleanupErrors, '发布清理失败');
    }
  }
}

function resolveNpmCli() {
  const candidates = [
    process.env.npm_execpath,
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
  ];
  const found = candidates.find(item => item && fs.existsSync(item));
  if (found) return found;
  throw new Error('未找到 npm-cli.js，请通过 npm run package:plugin 运行。');
}

function copyRuntime(npmPackageDir, targetRuntimeDir, runtimePackageJson) {
  fs.mkdirSync(targetRuntimeDir, { recursive: true });
  for (const item of ['dist', 'node_modules', 'config.example.json', 'LICENSE', 'NOTICE']) {
    copyTree(path.join(npmPackageDir, item), path.join(targetRuntimeDir, item), true);
  }
  fs.writeFileSync(path.join(targetRuntimeDir, 'package.json'), JSON.stringify(runtimePackageJson, null, 2) + '\n');
}

function resolveTar() {
  if (process.platform === 'win32') return path.join(process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows', 'System32', 'tar.exe');
  for (const candidate of ['/usr/bin/tar', '/bin/tar', 'tar']) {
    const result = spawnSync(candidate, ['--version'], { stdio: 'ignore', timeout: 5000 });
    if (!result.error && result.status === 0) return candidate;
  }
  throw new Error('找不到可用的系统 tar，请安装 tar 后重试。');
}

export function packagePlugins(outputDir = path.join(root, 'release')) {
  const pkg = readJson(path.join(root, 'package.json'));
  const codexManifest = readJson(path.join(root, 'plugins-src/codex/plugin.json'));
  const agyManifest = readJson(path.join(root, 'plugins-src/antigravity/plugin.json'));
  if (pkg.name !== PLUGIN_NAME || codexManifest.name !== PLUGIN_NAME || agyManifest.name !== PLUGIN_NAME
      || pkg.version !== codexManifest.version || pkg.version !== agyManifest.version) {
    throw new Error('package.json 与双端 plugin.json 的名称或版本不一致。');
  }
  const required = [
    'dist/index.js', 'dist/tasks/worker.js', 'dist/backends/codex/index.js', 'dist/backends/agy/index.js',
    'LICENSE', 'NOTICE', 'README.md', 'config.example.json',
    'plugins-src/install.ps1', 'plugins-src/install.sh', 'plugins-src/install.mjs', 'plugins-src/README.md',
    'plugins-src/codex/marketplace.json', 'plugins-src/codex/plugin.json', 'plugins-src/codex/mcp.json',
    'plugins-src/antigravity/plugin.json', 'plugins-src/antigravity/mcp_config.json'
  ];
  for (const file of required) {
    if (!fs.existsSync(path.join(root, file))) throw new Error(`缺少必需文件：${file}（请先运行 npm run build）`);
  }

  const tar = resolveTar();
  const npmCli = resolveNpmCli();
  const run = (exe, argv, cwd = root) => execFileSync(exe, argv, {
    cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024
  });

  fs.mkdirSync(outputDir, { recursive: true });
  const output = fs.realpathSync(outputDir);
  const bundleName = `${PLUGIN_NAME}-plugin-${pkg.version}`;
  verifyExistingBundle(output, bundleName, pkg.version);

  const stage = fs.mkdtempSync(path.join(output, '.package-'));
  try {
    const [packed] = JSON.parse(run(process.execPath, [
      npmCli, 'pack', '--offline', '--ignore-scripts', '--json', '--no-update-notifier',
      '--cache', path.join(stage, 'npm-cache'), '--pack-destination', stage
    ]));
    for (const dep of Object.keys(pkg.dependencies)) {
      if (!packed.bundled?.includes(dep)) throw new Error(`生产依赖未打入 bundle：${dep}`);
    }
    const entries = run(tar, ['-tf', packed.filename], stage).trim().split(/\r?\n/);
    if (entries.some(entry => !entry.startsWith('package/') || entry.split('/').includes('..'))) {
      throw new Error('npm pack 归档包含非法路径。');
    }
    const unpackDir = path.join(stage, 'unpack');
    fs.mkdirSync(unpackDir);
    run(tar, ['-xf', packed.filename, '-C', 'unpack'], stage);
    const npmPkgDir = path.join(unpackDir, 'package');

    const { name, version, description, type, main, bin, engines, license, dependencies } = pkg;
    const runtimePkg = { name, version, description, type, main, bin, engines, license, dependencies };

    const bundleRoot = path.join(stage, bundleName);
    const codexPlugin = path.join(bundleRoot, 'plugins', PLUGIN_NAME);
    const agyPlugin = path.join(bundleRoot, 'antigravity-plugin', PLUGIN_NAME);
    fs.mkdirSync(path.join(bundleRoot, '.agents', 'plugins'), { recursive: true });

    // 1. Codex 并列插件根（--target agy，自包含 runtime）
    for (const item of ['plugin.json', 'mcp.json', 'skills']) {
      copyTree(path.join(root, 'plugins-src/codex', item), path.join(codexPlugin, item));
    }
    copyTree(path.join(root, 'LICENSE'), path.join(codexPlugin, 'LICENSE'));
    copyTree(path.join(root, 'NOTICE'), path.join(codexPlugin, 'NOTICE'));
    copyRuntime(npmPkgDir, path.join(codexPlugin, 'runtime'), runtimePkg);
    fs.copyFileSync(
      path.join(root, 'plugins-src/codex/marketplace.json'),
      path.join(bundleRoot, '.agents/plugins/marketplace.json')
    );

    // 2. Antigravity 并列插件根（--target codex，自包含 runtime）
    for (const item of ['plugin.json', 'mcp_config.json', 'assets', 'rules', 'skills']) {
      copyTree(path.join(root, 'plugins-src/antigravity', item), path.join(agyPlugin, item));
    }
    copyTree(path.join(root, 'LICENSE'), path.join(agyPlugin, 'LICENSE'));
    copyTree(path.join(root, 'NOTICE'), path.join(agyPlugin, 'NOTICE'));
    copyTree(path.join(root, 'README.md'), path.join(agyPlugin, 'README.md'));
    copyRuntime(npmPkgDir, path.join(agyPlugin, 'runtime'), runtimePkg);

    // 3. 统一安装入口与顶层文档
    fs.copyFileSync(path.join(root, 'plugins-src/install.ps1'), path.join(bundleRoot, 'install.ps1'));
    copyTree(path.join(root, 'plugins-src/install.mjs'), path.join(bundleRoot, 'install.mjs'));
    const wrapper = path.join(root, 'plugins-src/install.sh');
    rejectLink(wrapper);
    fs.writeFileSync(path.join(bundleRoot, 'install.sh'), fs.readFileSync(wrapper, 'utf8').replace(/\r\n?/g, '\n'), { mode: 0o755 });
    fs.copyFileSync(path.join(root, 'plugins-src/README.md'), path.join(bundleRoot, 'README.md'));
    fs.copyFileSync(path.join(root, 'README.md'), path.join(bundleRoot, 'USAGE.md'));
    fs.copyFileSync(path.join(root, 'LICENSE'), path.join(bundleRoot, 'LICENSE'));
    fs.copyFileSync(path.join(root, 'NOTICE'), path.join(bundleRoot, 'NOTICE'));

    const stageZip = path.join(stage, `${bundleName}.zip`);
    createUtf8Zip(stage, bundleName, stageZip);
    const result = replaceBundle(stageZip, path.join(output, bundleName), pkg.version);
    return { ...result, zipBytes: fs.statSync(result.zip).size, bundledPackages: packed.bundled.length };
  } finally {
    if (path.dirname(stage) === output) fs.rmSync(stage, { recursive: true, force: true, maxRetries: 2 });
  }
}

function entryPath(file) {
  let resolved = path.resolve(file);
  try { resolved = fs.realpathSync.native(resolved); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

if (process.argv[1] && entryPath(process.argv[1]) === entryPath(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== '--output-dir' || !args[1])) {
    throw new Error('用法：node scripts/package-plugin.mjs [--output-dir 目录]');
  }
  console.log(JSON.stringify(packagePlugins(args[1] ? path.resolve(args[1]) : undefined), null, 2));
}
