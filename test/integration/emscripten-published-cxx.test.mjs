import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { before, test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';
import { published } from './published-package.mjs';

const JSPI = typeof WebAssembly.Suspending === 'function';
const ROUTES = [
  ['when the kernel runs it', { emscripten: 'kernel' }],
  ['on the async (JSPI) host', { emscripten: 'kernel', blocking: 'async' }],
];
const TIMEOUT = { timeout: 180_000 };
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

let libheif;
let binaryen;

before(async () => {
  libheif = await published('wasm-libheif', '1.23.7-1', {
    'package.json': 'b9fd93fd649f08b298fb6997e87235cc6d647b7e03d2ff53fab9852604f6e293',
    'bin/heif-dec': '4b70743fd2a51083e4d58095180ba03e878428df1668ccbbd01d9e2ac5b8334f',
    'bin/heif-dec.wasm': '91fb8a41ee9baf2facdfc8216bab9fa2cd4c863a2f0ebacdd2a02dd0bc5eda8b',
  });
  binaryen = await published('wasm-binaryen', '132.0.0-8', {
    'package.json': '455ae92f654483ee27a34dc666c660003377b7a8504179b81c41b7d6908cd521',
    'bin/wasm-dis': '69889fb0dd59e1fddb9fff7b6612ac80759b9962d6e183e7b2f48374aaa73484',
    'bin/wasm-dis.wasm': 'bb55a79cf4ab01ee3b9159d61b286fc844fa7ccb56f1400921b34ada0483922a',
  });
});

async function boot(t, options, install, files) {
  const kernel = await createNodeKernel({ users: 'off', ...options });
  t.after(() => kernel.terminate());
  await install(kernel);
  for (const [name, bytes] of Object.entries(files)) await kernel.writeFile(`/tmp/${name}`, bytes);
  return kernel;
}

for (const [where, options] of ROUTES) {
  const skip = options.blocking && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false;

  test(`the published heif-dec ${where} decodes an image and reports a broken one as it does with its glue (#2816)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const image = await readFile(new URL('fixtures/heif/rot90-17x9.heic', import.meta.url));
    const files = { 'whole.heic': image, 'cut.heic': image.subarray(0, 300) };
    const results = [];
    for (const how of [{ emscripten: 'glue' }, options]) {
      const kernel = await boot(t, how, libheif, files);
      const run = (from, to) => kernel.run(['heif-dec', from, to], { cwd: '/tmp' });
      const decoded = await run('whole.heic', 'whole.png');
      const png = Buffer.from(await kernel.readFile('/tmp/whole.png'));
      results.push({ decoded, png, broken: await run('cut.heic', 'cut.png') });
    }
    const [glue, own] = results;
    assert.deepEqual(own, glue);
    assert.deepEqual([own.decoded.status, own.decoded.stderr], [0, '']);
    assert.deepEqual(own.png.subarray(0, PNG.length), PNG);
    assert.equal(own.broken.status, 1);
    assert.match(own.broken.stderr, /^Could not read HEIF\/AVIF file: Invalid input/);
  });

  test(`the published wasm-dis ${where} throws, cleans up and catches its own parse error as it does with its glue (#2816)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const files = {
      'empty.wasm': Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0),
      'text.wasm': new TextEncoder().encode('not wasm'),
    };
    const results = [];
    for (const how of [{ emscripten: 'glue' }, options]) {
      const kernel = await boot(t, how, binaryen, files);
      const run = (file, env = {}) => kernel.run(['wasm-dis', file], { cwd: '/tmp', env });
      results.push({ good: await run('empty.wasm'), bad: await run('text.wasm') });
      if (how === options) {
        const { status, stderr } = await run('text.wasm', { SLICC_EMSCRIPTEN_TRACE: '1' });
        assert.equal(status, 1);
        for (const name of ['find_matching_catch_2', 'find_matching_catch_4', 'begin_catch'])
          assert.ok(stderr.includes(`[em] __cxa_${name}(`), name);
      }
    }
    const [glue, own] = results;
    assert.deepEqual(own, glue);
    assert.deepEqual(own.good, { status: 0, stdout: '(module\n)\n\n', stderr: '' });
    assert.deepEqual(own.bad, {
      status: 1,
      stdout: '',
      stderr:
        '[parse exception: surprising value (at 0:4)]\nFatal: error parsing wasm (try --debug for more info)\n',
    });
  });
}
