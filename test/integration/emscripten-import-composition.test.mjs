import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import wabtInit from 'wabt';
import { createNodeKernel } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';

async function install(kernel, pkg) {
  const dir = `node_modules/@ai-ecoverse/${pkg}`;
  const base = fileURLToPath(new URL(`../../${dir}/`, import.meta.url));
  for (const entry of await readdir(base, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    await kernel.writeFile(`/${dir}/${relative(base, path)}`, await readFile(path));
  }
}

for (const [pkg, args, version] of [
  ['wasm-imagemagick', ['magick', '-version'], /ImageMagick 7\./],
  ['wasm-imagemagick-heif', ['magick', '-version'], /ImageMagick 7\./],
  ['wasm-screen', ['screen', '--version'], /Screen version 5\./i],
]) {
  test(`published ${pkg} starts with its shipped glue and imports`, async (t) => {
    const kernel = await createNodeKernel({ users: 'off' });
    t.after(() => kernel.terminate());
    await install(kernel, pkg);
    const result = await kernel.run(args, { cwd: '/tmp' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, version);
  });
}

for (const [name, output] of [
  ['plain', 'plain\n'],
  ['small', 'plain\n'],
  ['custom', 'custom 23\n'],
]) {
  test(`an optimized emcc ${name} build runs with a mounted FS`, async (t) => {
    const k = await createNodeKernel({ users: 'off' });
    t.after(() => k.terminate());
    for (const file of ['package.json', 'bin/' + name, 'bin/' + name + '.wasm']) {
      const contents = await readFile(new URL('fixtures/gluestart/' + file, import.meta.url));
      if (name === 'small' && file.endsWith('.wasm')) {
        const fields = WebAssembly.Module.imports(new WebAssembly.Module(contents));
        assert.ok(
          fields.some((i) => i.kind === 'function' && i.module.length <= 2 && i.name.length <= 2)
        );
      }
      await k.writeFile('/node_modules/gluestart/' + file, contents);
    }
    const r = await k.run([name], { cwd: '/tmp' });
    assert.deepEqual([r.status, r.stdout], [0, output], r.stderr);
  });
}

const wat = `(module
  (import "env" "m" (func $mkdir (param i32 i32 i32) (result i32)))
  (memory (export "memory") 2)
  (table (export "__indirect_function_table") 1 funcref)
  (global $sp (mut i32) (i32.const 65536))
  (data (i32.const 1024) "example\\00")
  (func (export "__wasm_call_ctors"))
  (func (export "__funcs_on_exit"))
  (func (export "fflush") (param i32) (result i32) (i32.const 0))
  (func (export "emscripten_stack_get_current") (result i32) (global.get $sp))
  (func (export "_emscripten_stack_restore") (param i32) (global.set $sp (local.get 0)))
  (func (export "_emscripten_stack_alloc") (param i32) (result i32)
    (global.set $sp (i32.and (i32.sub (global.get $sp) (local.get 0)) (i32.const -16)))
    (global.get $sp))
  (func (export "__main_argc_argv") (param i32 i32) (result i32)
    (call $mkdir (i32.const -100) (i32.const 1024) (i32.const 511))))`;

async function run(t, source, bindings, user, launch) {
  const kernel = await createNodeKernel({ users: user ? 'enforce' : 'off' });
  t.after(() => kernel.terminate());
  const wabt = await wabtInit();
  const mod = wabt.parseWat('composed.wat', source);
  await kernel.writeFile('/node_modules/compose/main.wasm', mod.toBinary({}).buffer);
  mod.destroy();
  const base = await readFile(new URL('fixtures/dotaccess/bin/dotaccess', import.meta.url), 'utf8');
  const marker = 'var wasmImports={';
  assert.ok(base.includes(marker));
  const body = bindings(marker);
  await kernel.writeFile('/node_modules/compose/main.js', base.replace(marker, body));
  await kernel.writeFile(
    '/node_modules/compose/package.json',
    JSON.stringify({
      slicc: { abi: 'emscripten', commands: { compose: { glue: 'main.js', wasm: 'main.wasm' } } },
    })
  );
  if (user && user !== 'root') await kernel.users.add({ name: user });
  const command = (opts) =>
    kernel.run(['compose'], { cwd: '/tmp', ...(user && user !== 'root' ? { user } : {}), ...opts });
  return launch ? launch(kernel, command) : command();
}

function probe(t, missing) {
  const source = wat
    .replace('(memory (export', '(import "env" "begin" (func $begin))\n  (memory (export')
    .replace('(call $mkdir', '(call $begin)\n    (call $mkdir');
  return run(t, source, (marker) =>
    [
      'var reads=0;',
      'function begin(){const cwd=FS.cwd.bind(FS);FS.cwd=()=>{reads++;return cwd()};reads=0}',
      'function ___syscall_mkdirat(fd,path,mode){return reads===0?1:mode!==493?2:typeof path!=="object"||SYSCALLS.getStr(path)!=="example"?3:0}',
      ...(missing ? [`function ___syscall_${missing}(){return 0}`] : []),
      `${marker}m:___syscall_mkdirat,begin,`,
    ].join('\n')
  );
}

test('a minified creation import keeps both the mode mask and the checked relative-path lookup', async (t) => {
  const r = await probe(t, false);
  assert.equal(r.status, 0, `status ${r.status}: ${r.stderr}`);
});

const rows = [
  [
    'openat',
    'i32 i32 i32 i32',
    '-100 1024 64 1400',
    'd,p,f,v',
    'd===-100&&path(p)&&f===64&&HEAP32[v>>2]===493',
  ],
  [
    'mknodat',
    'i32 i32 i32 i32',
    '-100 1024 511 1',
    'd,p,m,dev',
    'd===-100&&path(p)&&m===493&&dev===1',
  ],
  ['symlinkat', 'i32 i32 i32', '1100 -100 1024', 's,d,p', 's===1100&&d===-100&&path(p)'],
  [
    'linkat',
    'i32 i32 i32 i32 i32',
    '-100 1100 -100 1024 0',
    'a,s,b,p,f',
    'a===-100&&b===-100&&source(s)&&path(p)&&f===0',
  ],
  [
    'renameat',
    'i32 i32 i32 i32',
    '-100 1100 -100 1024',
    'a,s,b,p',
    'a===-100&&b===-100&&source(s)&&path(p)',
  ],
  [
    'renameat2',
    'i32 i32 i32 i32 i32',
    '-100 1100 -100 1024 1',
    'a,s,b,p,f',
    'a===-100&&b===-100&&source(s)&&path(p)&&f===1',
  ],
  ['open', 'i32 i32 i32', '1024 64 1400', 'p,f,v', 'path(p)&&f===64&&HEAP32[v>>2]===493'],
  ['rename', 'i32 i32', '1100 1024', 's,p', 'source(s)&&path(p)'],
];

for (const [name, params, args, jsArgs, check] of rows) {
  test(`a minified ${name} import receives a checked pathname and its original ABI arguments`, async (t) => {
    const link = name === 'linkat';
    const dest = link ? 'm/x' : 'example';
    const own = link
      ? wat
          .replace('(memory (export', '(import "env" "begin" (func $begin))\n  (memory (export')
          .replace('(call $mkdir', '(call $begin)\n    (call $mkdir')
      : wat;
    const source = own
      .replace('example', dest)
      .replace('"m" (func $mkdir (param i32 i32 i32)', `"q" (func $mkdir (param ${params})`)
      .replace(
        '(func (export "__wasm_call_ctors"))',
        '(data (i32.const 1100) "/dev/null\\00") (data (i32.const 1400) "\\ff\\01\\00\\00") (func (export "__wasm_call_ctors"))'
      )
      .replace(
        '(call $mkdir (i32.const -100) (i32.const 1024) (i32.const 511))',
        `(call $mkdir ${args
          .split(' ')
          .map((x) => `(i32.const ${x})`)
          .join(' ')})`
      );
    const r = await run(t, source, (marker) =>
      [
        `const path=p=>typeof p==="object"&&SYSCALLS.getStr(p)===${JSON.stringify(dest)};`,
        'const source=p=>typeof p==="object"&&SYSCALLS.getStr(p)==="/dev/null";',
        `function ___syscall_${name}(${jsArgs}){return ${check}?0:4}`,
        ...(link ? ['function begin(){FS.mkdir("/tmp/m");FS.mount(MEMFS,{},"/tmp/m")}'] : []),
        `${marker}q:___syscall_${name},${link ? 'begin,' : ''}`,
      ].join('\n')
    );
    assert.equal(r.status, 0, r.stderr);
  });
}

test('a fully minified function outside the creation ABIs may start', async (t) => {
  const source = wat
    .replace('(func $mkdir (param i32 i32 i32)', '(func $mkdir (param i32)')
    .replace(
      '(call $mkdir (i32.const -100) (i32.const 1024) (i32.const 511))',
      '(call $mkdir (i32.const 0))'
    );
  const r = await run(t, source, (marker) => `const z=()=>0;${marker}m:z,`);
  assert.equal(r.status, 0, r.stderr);
});

test('an instrumented import keeps both the creation wrappers and the JS interposer', async (t) => {
  const source = wat.replace('"m" (func $mkdir', '"__syscall_mkdirat" (func $mkdir');
  const r = await run(t, source, (marker) =>
    [
      'let interposed=false;',
      'function ___syscall_mkdirat(fd,p,mode){return interposed&&typeof p==="object"&&SYSCALLS.getStr(p)==="example"&&mode===493?0:4}',
      `${marker}__syscall_mkdirat:(...args)=>{interposed=true;return ___syscall_mkdirat(...args)},`,
    ].join('\n')
  );
  assert.equal(r.status, 0, r.stderr);
});

test('a mounted glue whose minified function cannot be identified does not start', async (t) => {
  const r = await run(t, wat, (marker) => `const z=()=>0;${marker}m:z,`);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /cannot verify the mounted glue import env\.m/);
});

test('a descriptive Wasm renameat import is checked even if the JS handler has an opaque name', async (t) => {
  const source = wat
    .replace(
      '"m" (func $mkdir (param i32 i32 i32)',
      '"__syscall_renameat" (func $mkdir (param i32 i32 i32 i32)'
    )
    .replace(
      '(call $mkdir (i32.const -100) (i32.const 1024) (i32.const 511))',
      '(call $mkdir (i32.const -100) (i32.const 1024) (i32.const -100) (i32.const 1024))'
    );
  const r = await run(
    t,
    source,
    (marker) =>
      `const z=(fd,a,nd,b)=>typeof a==="object"&&typeof b==="object"&&SYSCALLS.getStr(a)==="example"&&SYSCALLS.getStr(b)==="example"?0:4;${marker}__syscall_renameat:z,`
  );
  assert.equal(r.status, 0, r.stderr);
});

const liveFile = '/node_modules/compose/package.json';

async function lockedDirectory(kernel, command) {
  await kernel.writeFile('/tmp/locked/file', 'x');
  await kernel.chmod('/tmp/locked', 0);
  return command();
}

async function deletedDirectory(kernel, command) {
  const cwd = '/tmp/gone';
  await install(kernel, 'wasm-coreutils');
  await kernel.writeFile('/tmp/file', 'x');
  assert.equal((await kernel.run(['mkdir', cwd], { cwd: '/tmp' })).status, 0);
  const paused = Promise.withResolvers(),
    resume = Promise.withResolvers();
  let pid;
  setTestSyscallHook(async (c) => {
    if (c.pid === pid && c.op === 'proc-alarm') {
      paused.resolve();
      await resume.promise;
    }
  });
  const child = command({
    cwd,
    onStarted: (p) => {
      pid = p;
    },
  });
  try {
    assert.equal(
      await Promise.race([paused.promise, child]),
      undefined,
      'the probe exited before its syscall barrier'
    );
    const rm = await kernel.run(['rmdir', cwd], { cwd: '/tmp' });
    assert.equal(rm.status, 0, rm.stderr);
  } finally {
    setTestSyscallHook(undefined);
    resume.resolve();
  }
  return child;
}

for (const [op, target, user, errno, from = '/dev/null', launch, fd = -100] of [
  ['renameat', '/dev/x', 'root', 63],
  ['renameat', '/dev/x', 'cone', 2],
  ['linkat', '/dev/x', 'root', 63],
  ['linkat', '/dev/x', 'cone', 2],
  ['linkat', '/proc/x', 'root', 69],
  ['linkat', '/proc/x', 'cone', 69],
  ['renameat', '/dev/x', 'root', 75, liveFile],
  ['renameat', '/dev/x', 'cone', 75, liveFile],
  ['linkat', '/dev/x', 'root', 75, liveFile],
  ['linkat', '/dev/x', 'cone', 75, liveFile],
  ['renameat', '/dev/x', 'cone', 2, '/tmp/locked/file', lockedDirectory],
  ['linkat', '/dev/new/', 'root', 44, liveFile],
  ['linkat', '/dev/' + 'a'.repeat(256), 'root', 37, liveFile],
  ['linkat', '/dev/x', 'root', 75, '../file', deletedDirectory],
  ['renameat', '/dev/x', 'root', 44, '/dev/missing'],
  ['renameat', '/dev/x', 'cone', 44, '/dev/missing'],
  ['renameat', '/dev/x', 'cone', 44, '/tmp/absent/file'],
  ['renameat', '/dev/x', 'cone', 54, `${liveFile}/file`],
  ['renameat', '/dev/x', 'root', 54, '/dev/null/file'],
  ['renameat', '/proc/x', 'cone', 44, '/tmp/absent/file'],
  ['renameat', '/dev/x', 'cone', 8, 'file', undefined, 99],
  ['renameat', '/dev/x', 'root', 54, 'file', undefined, 1],
  ['renameat', '/dev/x', 'cone', 75, '/tmp/absent'],
  ['renameat', '/proc/x', 'cone', 69, liveFile],
  ['renameat', '/dev/x', 'root', 75, '../file', deletedDirectory],
  ['linkat', '/dev/x', 'cone', 8, 'file', undefined, 99],
  ['linkat', '/dev/x', 'root', 54, 'file', undefined, 1],
  ['linkat', '/proc/x', 'cone', 44, '/tmp/absent'],
  ['linkat', '/sys/x', 'root', 44, '/dev/missing'],
  ['linkat', '/proc/x', 'cone', 69, liveFile],
  ['linkat', '/dev/null', 'cone', 20, '/dev/zero'],
  ['linkat', '/proc/self', 'root', 20, '/dev/zero'],
]) {
  test(`the glue refuses ${op} from ${fd === -100 ? '' : `fd ${fd} and `}${from} into ${target} for ${user} before calling its handler`, async (t) => {
    const link = op === 'linkat';
    const deleted = launch === deletedDirectory;
    const probe = deleted
      ? wat
          .replace(
            '(memory (export',
            '(import "env" "_setitimer_js" (func $pause (param i32 i32) (result i32))) (memory (export'
          )
          .replace('(call $mkdir', '(drop (call $pause (i32.const 0) (i32.const 0))) (call $mkdir')
      : wat;
    const source = probe
      .replace(
        '"m" (func $mkdir (param i32 i32 i32)',
        `"q" (func $mkdir (param i32 i32 i32 i32${link ? ' i32' : ''})`
      )
      .replace('example', target)
      .replace(
        '(func (export "__wasm_call_ctors"))',
        `(data (i32.const 2048) "${from}") (func (export "__wasm_call_ctors"))`
      )
      .replace(
        '(call $mkdir (i32.const -100) (i32.const 1024) (i32.const 511))',
        `(i32.ne (call $mkdir (i32.const ${fd}) (i32.const 2048) (i32.const -100) (i32.const 1024)${link ? ' (i32.const 0)' : ''}) (i32.const -${errno}))`
      );
    const r = await run(
      t,
      source,
      (marker) =>
        `${deleted ? 'function __setitimer_js(){return 0}' : ''}function ___syscall_${op}(){throw new Error("unexpected glue invocation")}${marker}${deleted ? '_setitimer_js:__setitimer_js,' : ''}q:___syscall_${op},`,
      user,
      launch
    );
    assert.equal(r.status, 0, r.stderr);
  });
}

for (const missing of ['symlinkat', 'linkat']) {
  test(`a declared ${missing} handler with no matching import prevents startup`, async (t) => {
    const r = await probe(t, missing);
    assert.notEqual(r.status, 0);
    assert.ok(r.stderr.includes(`cannot find the glue's __syscall_${missing}`), r.stderr);
  });
}
