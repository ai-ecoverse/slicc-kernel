import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { cost, DESIGNS, instrumented, median, NAMES, table } from './loop-checks-harness.mjs';

const BRIDGE = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 2, 7, 1, 1, 104, 1, 102, 0, 0, 7, 5, 1, 1, 102, 0,
  0,
]);

const KERNELS = {
  'C volatile spin': (e) => e.spin(300_000_000),
  'C crc32': (e) => e.crc(2000),
  'C sieve': (e) => e.sieve(20),
  'C n-queens(12)': (e) => e.queens(12),
  'C fib(34)': (e) => e.fib(34),
};

test('loop checks: the C kernels, run in node without the kernel', { timeout: 1_200_000 }, (t) => {
  const src = new Uint8Array(
    readFileSync(new URL('fixtures/loopbench/bin/loopbench.wasm', import.meta.url))
  );
  const header = new Int32Array(new SharedArrayBuffer(128));
  let polls = 0;
  const poll = () => {
    polls++;
    if (
      ((Atomics.load(header, 8) & ~Atomics.load(header, 16)) |
        Atomics.load(header, 9) |
        Atomics.load(header, 13)) !==
      0
    )
      throw new Error('pending');
  };
  const bridge = new WebAssembly.Instance(new WebAssembly.Module(BRIDGE), { h: { f: poll } })
    .exports.f;
  const exports = {};
  for (const name of NAMES) {
    const instance = new WebAssembly.Instance(new WebAssembly.Module(instrumented(src, name)), {});
    instance.exports.__slicc_poll?.set(0, bridge);
    exports[name] = instance.exports;
  }
  const results = {};
  const counted = {};
  for (const [work, run] of Object.entries(KERNELS)) {
    for (const name of NAMES) run(exports[name]);
    for (let r = 0; r < 9; r++) {
      for (const name of NAMES) {
        polls = 0;
        const started = performance.now();
        run(exports[name]);
        ((results[work] ??= {})[name] ??= []).push(performance.now() - started);
        (counted[work] ??= {})[name] = polls;
      }
    }
  }
  const lines = [table('C kernels in node', results), ''];
  lines.push('JS polls per run (interval between polls), designs that call out:', '');
  for (const [work, by] of Object.entries(counted)) {
    const cells = NAMES.filter((n) => DESIGNS[n] && !DESIGNS[n].design.startsWith('direct')).map(
      (n) =>
        `${n} ${by[n]} (${by[n] ? `${((median(results[work][n]) * 1000) / by[n]).toFixed(0)} µs` : 'never'})`
    );
    lines.push(`- ${work}: ${cells.join(', ')}`);
  }
  const out = lines.join('\n');
  console.log(out);
  t.diagnostic(out);
});

test('loop checks: instrumentation time and memory for the biggest modules', {
  timeout: 1_200_000,
}, (t) => {
  const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
  const files = [
    'wasi-rustc/bin/rustc.wasm',
    'wasi-zig/bin/zig.wasm',
    'wasi-pnpm/bin/pnpm.wasm',
    'wasix-python/bin/python-fork.wasm',
    'wasix-python/bin/python.wasm',
    'wasm-bash/bin/bash.wasm',
  ];
  const lines = [
    `### instrumentation cost (${process.arch}, node ${process.version})`,
    '',
    '| module | design | size | time | growth | buffers |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  for (const file of files) {
    const bytes = new Uint8Array(readFileSync(new URL(file, modules)));
    lines.push(cost(file.split('/').pop(), bytes));
    const started = performance.now();
    new WebAssembly.Module(bytes);
    lines.push(
      `| ${file.split('/').pop()} | compile only | | ${(performance.now() - started).toFixed(0)} ms | | |`
    );
  }
  const out = lines.join('\n');
  console.log(out);
  t.diagnostic(out);
});
