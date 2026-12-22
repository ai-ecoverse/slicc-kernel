const { createNodeKernel, memoryRoot } = await import(process.argv[2] + '/dist/node.js');

import { install } from '../cut-guests.mjs';

const gate = { armed: false, reading: undefined, go: undefined };
function slowFile(h) {
  return new Proxy(h, {
    get(t, k) {
      if (k === 'getFile')
        return async () => {
          const f = await t.getFile();
          const slice = f.slice.bind(f);
          f.slice = (...a) => {
            const b = slice(...a);
            const real = b.arrayBuffer.bind(b);
            b.arrayBuffer = async () => {
              await new Promise((r) => setTimeout(r, 1));
              return real();
            };
            return b;
          };
          return f;
        };
      const v = Reflect.get(t, k);
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
}
const files = new Map();
function slowRoot(dir) {
  const wrap = (h) =>
    h.kind === 'directory'
      ? slowRoot(h)
      : h.name !== 'log'
        ? h
        : (files.has(h) || files.set(h, slowFile(h)), files.get(h));
  return new Proxy(dir, {
    get(t, k) {
      if (k === 'getDirectoryHandle' || k === 'getFileHandle')
        return async (...a) => wrap(await t[k](...a));
      if (k === 'values')
        return async function* () {
          for await (const h of t.values()) yield wrap(h);
        };
      const v = Reflect.get(t, k);
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
}
const kernel = await createNodeKernel({ root: slowRoot(memoryRoot()) });
for (const n of ['wasm-bash', 'wasm-coreutils']) await install(kernel, n);
await kernel.writeFile(
  '/node_modules/w/package.json',
  JSON.stringify({
    name: 'w',
    slicc: { commands: { w: { abi: 'js', module: 'w.mjs' }, r: { abi: 'js', module: 'r.mjs' } } },
  })
);

await kernel.writeFile(
  '/node_modules/w/w.mjs',
  `export default async function (ctx) {
  const f = await ctx.open(ctx.argv[1], { read: true, write: true });
  let bad = 0;
  for (let i = 0; i < 400; i++) { if ((await f.write(i * 65536 + 7, new TextEncoder().encode('LATE'))) !== 4) bad++; await f.sync(); }
  await f.close();
  await ctx.write(1, 'bad=' + bad);
}`
);
await kernel.writeFile(
  '/node_modules/w/r.mjs',
  `export default async function (ctx) {
  let n = 0;
  for (; n < 200; n++) { const f = await ctx.open(ctx.argv[1], { read: true }); await f.close(); }
  await ctx.write(1, 'opens=' + n);
}`
);
const seconds = {
  nobody: null,
  'js opens': () => kernel.run(['r', '/tmp/log'], { cwd: '/tmp' }),
  'cat < log': () =>
    kernel.run(['bash', '-c', 'for i in $(seq 60); do head -c 1 < /tmp/log; done'], {
      cwd: '/tmp',
    }),
  'cat log': () =>
    kernel.run(['bash', '-c', 'for i in $(seq 60); do head -c 1 /tmp/log; done'], { cwd: '/tmp' }),
};
for (const [what, second] of Object.entries(seconds)) {
  await kernel.writeFile('/tmp/log', new Uint8Array(400 * 65536));
  const [w, o] = await Promise.all([kernel.run(['w', '/tmp/log'], { cwd: '/tmp' }), second?.()]);
  const b = await kernel.readFile('/tmp/log');
  let lost = 0;
  for (let i = 0; i < 400; i++) if (b[i * 65536 + 7] !== 76) lost++;
  console.log(
    what.padEnd(12),
    'writer',
    w.status,
    w.stdout,
    w.stderr,
    '| other',
    o?.status,
    o?.stdout.length,
    o?.stderr,
    '| writes lost:',
    lost,
    'of 400'
  );
}
await kernel.terminate();
process.exit(0);
