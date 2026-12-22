import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import list from '@ai-ecoverse/slicc-kernel/emscripten-imports.json' with { type: 'json' };
import wabtInit from 'wabt';
import { createNodeKernel } from '../../dist/node.js';
import { emscriptenImports } from '../../tools/emscripten-imports.mjs';

const root = new URL('../../', import.meta.url);
const JSPI = typeof WebAssembly.Suspending === 'function';
const TIMEOUT = { timeout: 120_000 };
const MODES = [
  ['the kernel runs itself', {}],
  ['on the async (JSPI) host', { blocking: 'async' }],
];

const EXCEPTIONS = [
  '__cxa_begin_catch',
  '__cxa_end_catch',
  '__cxa_find_matching_catch_2',
  '__cxa_find_matching_catch_3',
  '__cxa_find_matching_catch_6',
  '__cxa_rethrow',
  '__cxa_throw',
  '__cxa_uncaught_exceptions',
  '__resumeException',
  'llvm_eh_typeid_for',
];
const MISSING = {
  'wasm-imagemagick': [
    '__cxa_find_matching_catch_2',
    '__resumeException',
    '__syscall_fallocate',
    '_munmap_js',
  ],
  'wasm-imagemagick-heif': [...EXCEPTIONS, '__syscall_fallocate', '_munmap_js'].sort(),
};

const provided = ({ module, name }) =>
  list[module]?.includes(name) || list.prefixes[module]?.some((prefix) => name.startsWith(prefix));

const program = (imports) => `(module
  ${imports.map(([module, name]) => `(import "${module}" "${name}" (func))`).join('\n  ')}
  (memory (export "memory") 2)
  (table (export "__indirect_function_table") 1 funcref)
  (global $sp (mut i32) (i32.const 65536))
  (func (export "__wasm_call_ctors"))
  (func (export "__funcs_on_exit"))
  (func (export "fflush") (param i32) (result i32) (i32.const 0))
  (func (export "emscripten_stack_get_current") (result i32) (global.get $sp))
  (func (export "_emscripten_stack_restore") (param i32) (global.set $sp (local.get 0)))
  (func (export "_emscripten_stack_alloc") (param i32) (result i32)
    (global.set $sp (i32.and (i32.sub (global.get $sp) (local.get 0)) (i32.const -16)))
    (global.get $sp))
  (func (export "__main_argc_argv") (param i32 i32) (result i32) (i32.const 0)))`;

async function started(t, options, imports) {
  const kernel = await createNodeKernel({ emscripten: 'kernel', users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  const wabt = await wabtInit();
  const mod = wabt.parseWat('importer.wat', program(imports));
  const at = '/node_modules/importer';
  await kernel.writeFile(`${at}/main.wasm`, new Uint8Array(mod.toBinary({}).buffer));
  mod.destroy();
  const glue = new URL('fixtures/dotaccess/bin/dotaccess', import.meta.url);
  await kernel.writeFile(`${at}/main.js`, await readFile(glue));
  const commands = { importer: { glue: 'main.js', wasm: 'main.wasm' } };
  const slicc = { abi: 'emscripten', commands };
  await kernel.writeFile(`${at}/package.json`, JSON.stringify({ slicc }));
  return kernel.run(['importer'], { cwd: '/' });
}

test('the published list of Emscripten imports is the one the runtime builds, sorted, with functions that always fail marked (#2780)', () => {
  assert.deepEqual(list, emscriptenImports());
  for (const table of ['env', 'wasi_snapshot_preview1'])
    assert.deepEqual(list[table], list[table].toSorted());
  assert.deepEqual(list.unsupported, { env: ['__pthread_create_js'] });
});

for (const [where, options] of MODES)
  test(`an Emscripten program ${where} that imports every function on the published list starts, and one that imports another doesn't (#2780)`, {
    ...TIMEOUT,
    skip: options.blocking && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false,
  }, async (t) => {
    const all = ['env', 'wasi_snapshot_preview1'].flatMap((module) => [
      ...list[module].map((name) => [module, name]),
      ...(list.prefixes[module] ?? []).map((prefix) => [module, `${prefix}vi`]),
    ]);
    assert.deepEqual(await started(t, options, all), { status: 0, stdout: '', stderr: '' });
    const other = await started(t, options, [['env', '__syscall_unlisted']]);
    assert.equal(other.status, 126);
    assert.match(other.stderr, /does not provide env\.__syscall_unlisted\n/);
  });

test("every Emscripten package this repository tests with imports only functions on the published list, except ImageMagick's C++ exceptions, munmap and fallocate (#2780)", async () => {
  const json = async (url) => JSON.parse(await readFile(url, 'utf8'));
  const { devDependencies } = await json(new URL('package.json', root));
  const missing = {};
  let checked = 0;
  for (const name of Object.keys(devDependencies)) {
    if (!name.startsWith('@ai-ecoverse/')) continue;
    const base = new URL(`node_modules/${name}/`, root);
    const { slicc } = await json(new URL('package.json', base));
    if (slicc?.abi !== 'emscripten') continue;
    const files = new Set(Object.values(slicc.commands).map((command) => command.wasm));
    const lacks = new Set();
    for (const file of files) {
      const module = await WebAssembly.compile(await readFile(new URL(file, base)));
      for (const imp of WebAssembly.Module.imports(module))
        if (imp.kind === 'function' && !provided(imp)) lacks.add(imp.name);
    }
    checked += files.size;
    if (lacks.size > 0) missing[name.replace('@ai-ecoverse/', '')] = [...lacks].sort();
  }
  assert.ok(checked > 10, `${checked} programs`);
  assert.deepEqual(missing, MISSING);
});
