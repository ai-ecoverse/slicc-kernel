import { readFile } from 'node:fs/promises';
import { createNodeKernel } from '../../../../dist/node.js';
import { setTestSyscallHook } from '../../../../dist/testing.js';

const kernel = await createNodeKernel();
for (const file of ['package.json', 'bin/rlimit-em', 'bin/rlimit-em.wasm', 'bin/rlimit-wasix.wasm'])
  await kernel.writeFile(
    `/node_modules/rlimit/${file}`,
    await readFile(new URL(file, import.meta.url))
  );
const now = performance.now.bind(performance);
setTestSyscallHook(({ op }) => {
  if (op !== 'proc-prlimit') return;
  setTestSyscallHook(undefined);
  setTimeout(() => {
    performance.now = () => now() + 5000;
  });
});
const argv = ['set', '0', '1', 'inf', 'spinfor', '300', 'exec', 'rlimit-em', 'spin'];
const { signal } = await kernel.run(['rlimit-wasix', ...argv], { cwd: '/tmp' });
await kernel.terminate();
console.log(`${signal}, terminated`);
