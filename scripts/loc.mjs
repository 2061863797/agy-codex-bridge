import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const srcDir = path.join(root, 'src');
const MAX_LOC = 4800;

function collect(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collect(full));
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full);
  }
  return out.sort();
}

const files = collect(srcDir);
let total = 0;
for (const file of files) {
  const nonEmpty = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(line => line.trim().length > 0).length;
  total += nonEmpty;
  console.log(`${String(nonEmpty).padStart(5)}  ${path.relative(root, file)}`);
}
console.log(`TOTAL: ${total} non-empty lines across ${files.length} src files`);
if (total > MAX_LOC) {
  console.error(`源码非空行数 ${total} 超出上限 ${MAX_LOC}。`);
  process.exitCode = 1;
}
