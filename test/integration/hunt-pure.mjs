import { readFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';

const [ms, kind, side] = [Number(process.argv[2]), process.argv[3], Number(process.argv[4])];
const bytes = readFileSync(new URL('fixtures/killspin/bin/killspin.wasm', import.meta.url));
const code = `const { workerData: { bytes, started, kind } } = require('node:worker_threads');
let n = 0;
const count = () => { if (++n === 2000) { Atomics.store(started, 0, 1); Atomics.notify(started, 0); } };
const kinds = {
  plain: () => { count(); return 28; },
  sync: () => { count(); return 28; },
  throw: () => { count(); throw new Error('x'); },
  async: async () => { count(); return 28; },
  asyncthrow: async () => { count(); throw new Error('x'); },
  await: async () => { count(); await null; return 28; },
  awaitthrow: async () => { count(); await null; throw new Error('x'); },
};
const suspends = kind !== 'plain';
const fd_write = suspends ? new WebAssembly.Suspending(kinds[kind]) : kinds[kind];
const { _start } = new WebAssembly.Instance(new WebAssembly.Module(bytes), { wasi_snapshot_preview1: { fd_write } }).exports;
(suspends ? WebAssembly.promising(_start) : _start)();`;
const wait = (time) => new Promise((resolve) => setTimeout(resolve, time));
const until = performance.now() + ms;
let made = 0;
let stuck = 0;
await Promise.all(
  Array.from({ length: side }, async () => {
    while (performance.now() < until && stuck < 4) {
      const at = (made++ * 0.137) % 25;
      const started = new Int32Array(new SharedArrayBuffer(4));
      const worker = new Worker(code, { eval: true, workerData: { bytes, started, kind } });
      worker.on('error', () => {});
      const gone = new Promise((resolve) => worker.once('exit', () => resolve(true)));
      await Atomics.waitAsync(started, 0, 0, 20_000).value;
      await wait(at);
      void worker.terminate();
      if (await Promise.race([gone, wait(8000)])) continue;
      stuck++;
      let n = 2;
      for (; n < 8; n++) {
        void worker.terminate();
        if (await Promise.race([gone, wait(1000)])) break;
      }
      console.log(
        `STUCK ${kind}, told ${at.toFixed(1)} ms into the loop; ended by terminate() number ${n < 8 ? n : 'none of 7'}`
      );
    }
  })
);
console.log(`${process.version} ${kind}, ${side} at a time: ${made} workers, ${stuck} stuck`);
process.exit(0);
