import { install } from '../cut-guests.mjs';

const { createNodeKernel, memoryRoot } = await import(process.argv[2] + '/dist/node.js');
let reads = 0,
  stats = 0,
  writes = 0;
const files = new Map();
const px = (h, own) =>
  new Proxy(h, {
    get(t, k) {
      if (k in own) return own[k];
      const v = Reflect.get(t, k);
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
const blob = (b) => {
  const s = b.slice.bind(b),
    r = b.arrayBuffer.bind(b);
  b.slice = (...a) => blob(s(...a));
  b.arrayBuffer = () => (reads++, r());
  return b;
};
const file = (h) =>
  px(h, {
    getFile: async () => (stats++, blob(await h.getFile())),
    createWritable: async (o) => (writes++, h.createWritable(o)),
  });
const wrap = (h) =>
  h.kind === 'directory'
    ? dir(h)
    : h.name !== 'log'
      ? h
      : (files.has(h) || files.set(h, file(h)), files.get(h));
const dir = (d) =>
  px(d, {
    directoryIdAt: undefined,
    getDirectoryHandle: async (...a) => wrap(await d.getDirectoryHandle(...a)),
    getFileHandle: async (...a) => wrap(await d.getFileHandle(...a)),
    values: async function* () {
      for await (const h of d.values()) yield wrap(h);
    },
  });
const kernel = await createNodeKernel({ root: dir(memoryRoot()) });
await install(kernel, 'wasm-bash');
await install(kernel, 'wasm-coreutils');
await kernel.writeFile(
  '/node_modules/s/package.json',
  JSON.stringify({ name: 's', slicc: { commands: { s: { abi: 'js', module: 's.mjs' } } } })
);
await kernel.writeFile(
  '/node_modules/s/s.mjs',
  `export default async function (ctx) {
  const [, n, size, sync] = ctx.argv.map(Number);
  const f = await ctx.open('/tmp/log', { read: true, write: true, create: true });
  const b = new Uint8Array(size).fill(7);
  const t = performance.now();
  for (let i = 0; i < n; i++) { await f.write(i * size, b); if (sync && i % sync === 0) await f.sync(); }
  await f.close();
  await ctx.write(1, String(performance.now() - t));
}`
);
const out = {};
for (const [name, ...args] of [
  ['20000 x 100 B', 20000, 100, 0],
  ['4000 x 64 KiB', 4000, 65536, 0],
  ['2000 x 100 B, sync every 10', 2000, 100, 10],
]) {
  await kernel.run(['rm', '-f', '/tmp/log'], { cwd: '/tmp' });
  reads = stats = writes = 0;
  const r = await kernel.run(['s', ...args.map(String)], { cwd: '/tmp' });
  out[name] = {
    ms: Math.round(Number(r.stdout)),
    reads,
    stats,
    writes,
    err: r.stderr || undefined,
  };
}
console.log(JSON.stringify(out));
process.exit(0);
