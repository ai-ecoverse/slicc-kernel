import { createNodeKernel } from '../../dist/node.js';

const [dir, command, manifest, wasm] = process.argv.slice(2);
const kernel = await createNodeKernel({});
await kernel.writeFile(`${dir}/package.json`, manifest);
await kernel.writeFile(`${dir}/count.wasm`, Buffer.from(wasm, 'base64'));
const started = performance.now();
const outcome = await kernel.run([command]).then(
  (r) => ({ status: r.status, stdout: r.stdout, stderr: r.stderr }),
  (err) => ({ error: String(err) })
);
const ms = performance.now() - started;
const polluted = [...Object.keys(Object.prototype), ...Object.keys(Object)];
console.log(JSON.stringify({ ...outcome, ms, polluted }));
await kernel.terminate();
process.exit(0);
