import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';
import { install } from './cut-guests.mjs';
import { KEPT, ROWS } from './openat-times.mjs';

const jspi = typeof WebAssembly.Suspending === 'function';

const hosts = [
  ["the package's glue", {}],
  ["emscripten: 'kernel'", { emscripten: 'kernel' }],
  ["blocking: 'async'", { emscripten: 'kernel', blocking: 'async' }, !jspi],
];

for (const [host, options, skip] of hosts)
  for (const { name, script, packages } of ROWS)
    test(`${name} keeps the file's own time, with ${host} (#2904)`, { skip }, async (t) => {
      const kernel = await createNodeKernel(options);
      t.after(() => kernel.terminate());
      for (const pkg of packages) await install(kernel, pkg);
      const r = await kernel.run(['bash', '-c', script], { cwd: '/tmp' });
      assert.deepEqual([r.status, r.stdout, r.stderr], [0, KEPT, '']);
    });
