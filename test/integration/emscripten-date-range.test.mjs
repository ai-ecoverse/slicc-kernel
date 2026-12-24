import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { before, test } from 'node:test';
import wabtInit from 'wabt';
import { createNodeKernel } from '../../dist/node.js';
import { published } from './published-package.mjs';

const JSPI = typeof WebAssembly.Suspending === 'function';
const ROUTES = [
  ['with its glue', { emscripten: 'glue' }],
  ['when the kernel runs it', { emscripten: 'kernel' }],
  ['on the async (JSPI) host', { emscripten: 'kernel', blocking: 'async' }],
];
const TIMEOUT = { timeout: 180_000 };
const LAST = 8640000000000n;
const TOO_LARGE_FOR_A_DOUBLE = 9007199254740993n;

let coreutils;

before(async () => {
  coreutils = await published('wasm-coreutils', '9.12.0-20', {
    'package.json': '0cf5300f7e0526f74a08b1d05e3cc48b2f79b0972276e059e94e7ed8b8815aad',
    'bin/coreutils': '83e1d0d88f87d4b0e1e7a07a13bdf1d5a45125c5a33132494973f166a6500327',
    'bin/coreutils.wasm': 'b5417bd48db5eed6279ed3f29a144d6b96de20d8a731338a808040784878ebff',
  });
});

const call = (name, seconds, returns) => `
    (memory.fill (i32.const 1024) (i32.const 0x55) (i32.const 44))
    ${returns ? '(local.set $failed' : ''} (call $${name} (i64.const ${seconds}) (i32.const 1024)) ${returns ? ')' : ''}`;

const fails = (name, seconds, code) => `${call(name, seconds, true)}
    (if (i32.eqz (local.get $failed)) (then (return (i32.const ${code}))))`;

const succeeds = (name, seconds, code) => `${call(name, seconds, true)}
    (if (local.get $failed) (then (return (i32.const ${code}))))
    (if (i32.eq (i32.load (i32.const 1044)) (i32.const 0x55555555))
      (then (return (i32.const ${code}))))`;

const zeroes = (name, seconds, code) => `${call(name, seconds, false)}
    (if (i32.or (i32.load (i32.const 1036)) (i32.load (i32.const 1044)))
      (then (return (i32.const ${code}))))`;

const fills = (name, seconds, year, code) => `${call(name, seconds, false)}
    (if (i32.ne (i32.load (i32.const 1044)) (i32.const ${year - 1900}))
      (then (return (i32.const ${code}))))`;

const setYear = (year) => `
    (memory.fill (i32.const 1024) (i32.const 0) (i32.const 44))
    (i32.store (i32.const 1036) (i32.const 1))
    (i32.store (i32.const 1044) (i32.const ${year - 1900}))
    (i32.store (i32.const 1048) (i32.const 77))
    (i32.store (i32.const 1052) (i32.const 77))`;

const converts = (year, seconds, weekDay, code) => `${setYear(year)}
    (if (i64.ne (call $timegm (i32.const 1024)) (i64.const ${seconds}))
      (then (return (i32.const ${code}))))
    (if (i32.ne (i32.load (i32.const 1048)) (i32.const ${weekDay}))
      (then (return (i32.const ${code}))))
    (if (i32.load (i32.const 1052)) (then (return (i32.const ${code}))))`;

const refuses = (year, code) => `${setYear(year)}
    (if (i64.ne (call $timegm (i32.const 1024)) (i64.const -1))
      (then (return (i32.const ${code}))))
    (if (i32.or
          (i32.ne (i32.load (i32.const 1048)) (i32.const 77))
          (i32.ne (i32.load (i32.const 1052)) (i32.const 77)))
      (then (return (i32.const ${code}))))`;

const program = (returns, body) => `(module
  (import "env" "_gmtime_js" (func $gmtime (param i64 i32) ${returns ? '(result i32)' : ''}))
  (import "env" "_localtime_js" (func $localtime (param i64 i32) ${returns ? '(result i32)' : ''}))
  (import "env" "_timegm_js" (func $timegm (param i32) (result i64)))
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
  (func (export "__main_argc_argv") (param i32 i32) (result i32)
    (local $failed i32)
    ${body}
    (i32.const 0)))`;

const NAMES = ['gmtime', 'localtime'];
const RETURNING = NAMES.flatMap((name, i) => [
  succeeds(name, 0n, i * 10 + 1),
  succeeds(name, LAST, i * 10 + 2),
  succeeds(name, -LAST, i * 10 + 3),
  fails(name, LAST + 1n, i * 10 + 4),
  fails(name, -LAST - 1n, i * 10 + 5),
  fails(name, TOO_LARGE_FOR_A_DOUBLE, i * 10 + 6),
]).join('');
const VOID = NAMES.flatMap((name, i) => [
  fills(name, 1000000000n, 2001, i * 10 + 1),
  zeroes(name, LAST + 1n, i * 10 + 2),
]).join('');

const TIMEGM = [converts(2001, 978307200n, 1, 31), refuses(300000, 32), refuses(-300000, 33)].join(
  ''
);

async function runWat(t, options, wat) {
  const kernel = await createNodeKernel({ users: 'off', ...options });
  t.after(() => kernel.terminate());
  const wabt = await wabtInit();
  const mod = wabt.parseWat('dates.wat', wat, { bulk_memory: true });
  const at = '/node_modules/dates';
  await kernel.writeFile(`${at}/main.wasm`, new Uint8Array(mod.toBinary({}).buffer));
  mod.destroy();
  const glue = new URL('fixtures/dotaccess/bin/dotaccess', import.meta.url);
  await kernel.writeFile(`${at}/main.js`, await readFile(glue));
  const commands = { dates: { glue: 'main.js', wasm: 'main.wasm' } };
  const slicc = { abi: 'emscripten', commands };
  await kernel.writeFile(`${at}/package.json`, JSON.stringify({ slicc }));
  return kernel.run(['dates'], { cwd: '/' });
}

for (const [where, options] of ROUTES) {
  const skip = options.blocking && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false;

  test(`date ${where} says a time past the last JavaScript date is out of range (#2875)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const kernel = await createNodeKernel({ users: 'off', ...options });
    t.after(() => kernel.terminate());
    await coreutils(kernel);
    const date = (at) => kernel.run(['date', '-u', '-d', at, '+%F %T'], { cwd: '/' });
    assert.deepEqual(await date(`@${LAST}`), {
      status: 0,
      stdout: '+275760-09-13 00:00:00\n',
      stderr: '',
    });
    const past = await date(`@${LAST + 1n}`);
    assert.deepEqual([past.status, past.stdout], [1, '\n']);
    assert.match(past.stderr, /^date: time .?8640000000001.? is out of range\n$/);
  });

  test(`jq ${where} gives its own error for a date JavaScript cannot represent (#2875)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const kernel = await createNodeKernel({ users: 'off', ...options });
    t.after(() => kernel.terminate());
    const jq = new URL('../../node_modules/@ai-ecoverse/wasm-jq/', import.meta.url);
    for (const file of ['package.json', 'bin/jq', 'bin/jq.wasm'])
      await kernel.writeFile(
        `/node_modules/@ai-ecoverse/wasm-jq/${file}`,
        await readFile(new URL(file, jq))
      );
    const mktime = (year) =>
      kernel.run(['jq', '-nc', `[${year},0,1,0,0,0,0,0]|mktime`], { cwd: '/' });
    assert.deepEqual(await mktime(2001), { status: 0, stdout: '978307200\n', stderr: '' });
    assert.deepEqual(await mktime(300000), {
      status: 5,
      stdout: '',
      stderr: 'jq: error (at <unknown>): invalid gmtime representation\n',
    });
  });

  if (options.emscripten === 'glue') continue;

  for (const [version, returns] of [
    [6, true],
    [4, false],
  ])
    test(`timegm returns -1 to an Emscripten ${version} program ${where} for a year without a date and leaves its fields alone (#2875)`, {
      ...TIMEOUT,
      skip,
    }, async (t) => {
      assert.deepEqual(await runWat(t, options, program(returns, TIMEGM)), {
        status: 0,
        stdout: '',
        stderr: '',
      });
    });

  test(`gmtime and localtime tell an Emscripten 6 program ${where} which times have no date (#2875)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    assert.deepEqual(await runWat(t, options, program(true, RETURNING)), {
      status: 0,
      stdout: '',
      stderr: '',
    });
  });

  test(`a program ${where} that declares gmtime and localtime without a result, as Emscripten 4 does, starts and gets its dates (#2875)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    assert.deepEqual(await runWat(t, options, program(false, VOID)), {
      status: 0,
      stdout: '',
      stderr: '',
    });
  });
}
