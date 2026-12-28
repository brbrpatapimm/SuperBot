import { readdirSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
for (const root of ['src','tests','scripts']) {
  for (const file of readdirSync(root, {recursive:true})) {
    if (!file.endsWith('.js')) continue;
    const path = join(root,file);
    const count = readFileSync(path,'utf8').trimEnd().split('\n').length;
    if (count > 500) console.warn(path, count, 'lines');
    if (count > 1000) process.exitCode = 1;
    execFileSync(process.execPath,['--check',path],{stdio:'inherit'});
  }
}
