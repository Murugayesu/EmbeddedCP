// Spawns a grandchild and waits, so timeout tests can prove the whole tree dies.
import { spawn } from 'node:child_process';
const grandchild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
  stdio: 'ignore',
});
process.stdout.write(`grandchild ${grandchild.pid}\n`);
setTimeout(() => {}, 60000);
