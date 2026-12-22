import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';
import { endsWithAnError, FILES, likeNative, MODES } from './cxx-exceptions.mjs';

const JSPI = typeof WebAssembly.Suspending === 'function';
const ROUTES = [
  ['through its own glue', { emscripten: 'glue' }],
  ['when the kernel runs it', { emscripten: 'kernel' }],
  ['on the async (JSPI) host', { emscripten: 'kernel', blocking: 'async' }],
];

const fixture = new URL('fixtures/cxxthrow/', import.meta.url);

async function boot(t, options) {
  const kernel = await createNodeKernel({ users: 'off', ...options });
  t.after(() => kernel.terminate());
  for (const file of FILES)
    await kernel.writeFile(
      `/node_modules/cxxthrow/${file}`,
      await readFile(new URL(file, fixture))
    );
  return (argv) => kernel.run(argv, { cwd: '/tmp' });
}

for (const [where, options] of ROUTES) {
  const skip = options.blocking && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false;

  for (const mode of MODES)
    test(
      `a C++ program ${where} gives what a native build does for ${mode} (#2816)`,
      {
        skip,
      },
      async (t) => likeNative(await boot(t, options), mode)
    );

  test(
    `a C++ exception nobody catches ends the program ${where} with an error (#2816)`,
    {
      skip,
    },
    async (t) => endsWithAnError(await boot(t, options), { named: options.emscripten === 'kernel' })
  );
}
