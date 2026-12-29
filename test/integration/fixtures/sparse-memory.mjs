import { createNodeKernel } from '../../../dist/node.js';
import { install } from './install-package.mjs';

const MB = 2 ** 20;
const [script, emscripten] = process.argv.slice(2);
const watch = setInterval(() => {
  if (process.memoryUsage.rss() < 900 * MB) return;
  console.log('used more than 900 MB');
  process.exit(9);
}, 5);
const kernel = await createNodeKernel(emscripten ? { emscripten } : {});
await install(kernel, 'wasm-bash', 'wasm-coreutils');
const run = (command) => kernel.run(['bash', '-c', command], { cwd: '/' });
await run('mkdir -p /tmp; truncate -s 1M /tmp/warm; stat -c %s /tmp/warm');
globalThis.gc();
const before = process.memoryUsage.rss();
const { stdout, stderr } = await run(script);
globalThis.gc();
const grown = Math.round((process.memoryUsage.rss() - before) / MB);
console.log(JSON.stringify({ stdout, stderr, grown }));
clearInterval(watch);
await kernel.terminate();
