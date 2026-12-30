import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';

// 只模拟两个宿主 CLI 的进程边界。安装器本身在独立 Node 进程内执行。
const scenario = process.env.MOCK_INSTALL;
const root = path.dirname(process.argv[1]);
let failed = false;
childProcess.spawnSync = (file, args) => {
  if (path.dirname(file) !== path.join(root, 'bin') || args[0] !== 'plugin') throw new Error('意外的外部命令');
  fs.appendFileSync(path.join(root, 'calls'), JSON.stringify([path.basename(file), ...args]) + '\n');
  let stdout = '', status = 0;
  if (args[1] === 'marketplace' && args[2] === 'list') {
    const market = scenario.endsWith('-local') ? scenario : 'agy-codex-bridge-local';
    stdout = scenario === 'new' ? 'MARKETPLACE SOURCE\n' : `MARKETPLACE SOURCE\n${market}  ${path.join(root, '旧市场 dir')}\n`;
  } else if (args[1] === 'list') {
    stdout = scenario === 'invalid' ? '{}' : scenario === 'new' ? '[]'
      : JSON.stringify([{ name: scenario === 'legacy' ? 'codex-for-agy' : 'agy-codex-bridge' }]);
  } else if (!failed && args[1] === scenario) {
    failed = true;
    status = 9;
  }
  return { stdout, status };
};
syncBuiltinESMExports();
