import assert from 'node:assert/strict';
import { test } from 'node:test';
import wabtInit from 'wabt';
import { attachKernel, createNodeKernel, serveHostfsPort } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';
import { memoryHost } from './hostfs-memory-host.mjs';

const JSPI =
  typeof WebAssembly.Suspending === 'function' && typeof WebAssembly.promising === 'function';
const NO_JSPI = JSPI ? false : 'this Node has no WebAssembly.Suspending (JSPI)';
const WASIX = '(import "wasix_32v1" "proc_id" (func $pid (param i32) (result i32)))';
const program = (extra) => `(module ${extra}
  (import "guest" "line" (func $line (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (memory (export "memory") 1)
  (func (export "_start")
    (i32.store (i32.const 0) (i32.const 1024))
    (i32.store (i32.const 4) (call $line))
    (drop (call $write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 8)))))`;

const guest = (name, a, w) => `export function ${name}(ctx) {
  const mode = ${a} (path) => ((${w} ctx.fs.stat(path)).mode & 0o777).toString(8);
  return { guest: { line: ${a} () => {
    const [, base, how, step] = ctx.argv;
    const fd = how === 'cwd' ? 3 : ${w} ctx.fds.open(base + '/d', { directory: true });
    if (step === 'rename') ${w} ctx.fs.rename(base + '/d', base + '/old');
    if (step === 'remove') ${w} ctx.fs.rmdir(base + '/d');
    if (step !== 'still') {
      ${w} ctx.fs.mkdir(base + '/d');
      ${w} ctx.fs.chmod(base + '/d', 0o755);
    }
    let answer = 'ok';
    try { ${w} ctx.fds.fchmod(fd, 0o701); } catch (err) { answer = err.code; }
    const old = step === 'rename' ? ${w} mode(base + '/old') : '-';
    const line = new TextEncoder().encode([answer, old, ${w} mode(base + '/d')].join(' '));
    new Uint8Array(ctx.memory().buffer).set(line, 1024);
    return line.length;
  } } };
}`;

async function booted(t, extra, options) {
  const kernel = await createNodeKernel(options);
  t.after(() => kernel.terminate());
  const { fs } = await attachKernel(await kernel.connect());
  const module = (await wabtInit()).parseWat('main.wat', program(extra));
  const commands = { fchmods: { abi: 'wasi', wasm: 'main.wasm', imports: 'guest.mjs' } };
  const at = '/node_modules/fchmods';
  await kernel.writeFile(`${at}/package.json`, JSON.stringify({ slicc: { commands } }));
  await kernel.writeFile(`${at}/main.wasm`, module.toBinary({}).buffer);
  await kernel.writeFile(
    `${at}/guest.mjs`,
    `${guest('createImports', '', '')}\n${guest('createAsyncImports', 'async', 'await')}`
  );
  return { kernel, fs };
}

const ROUTES = [
  ['WASI', '', {}, false],
  ['WASIX', WASIX, {}, false],
  ['WASIX, JSPI', WASIX, { blocking: 'async', emscripten: 'kernel' }, NO_JSPI],
];

for (const [name, extra, options, skip] of ROUTES)
  for (const users of ['off', 'enforce'])
    test(`${name}, users ${users === 'off' ? 'off' : 'on'}: ctx.fds.fchmod on a directory changes the one that was opened, not another that took its name, on the kernel's root and on tmpfs (#3036)`, {
      timeout: 120_000,
      skip,
    }, async (t) => {
      const { kernel, fs } = await booted(t, extra, { users, ...options });
      for (const dir of ['/w', '/mnt', '/mnt/m']) await fs.mkdir(dir);
      await kernel.mount({ type: 'tmpfs', source: 'tmpfs', target: '/mnt/m' });
      const got = {};
      for (const base of ['/w', '/mnt/m'])
        for (const how of ['cwd', 'open'])
          for (const step of ['still', 'rename', 'remove']) {
            for (const old of ['old', 'd']) await fs.rm(`${base}/${old}`, true).catch(() => {});
            await fs.mkdir(`${base}/d`);
            await kernel.chmod(`${base}/d`, 0o755);
            const cwd = how === 'cwd' ? `${base}/d` : '/';
            const r = await kernel.run(['fchmods', base, how, step], { cwd });
            got[`${base} ${how} ${step}`] = r.stdout + r.stderr;
          }
      const wanted = {};
      for (const base of ['/w', '/mnt/m'])
        for (const how of ['cwd', 'open']) {
          wanted[`${base} ${how} still`] = 'ok - 701';
          wanted[`${base} ${how} rename`] = 'ok 701 755';
          wanted[`${base} ${how} remove`] = how === 'cwd' ? 'ENOTSUP - 755' : 'ok - 755';
        }
      assert.deepEqual(got, wanted);
    });

for (const [name, extra, options, skip] of ROUTES)
  for (const users of ['off', 'enforce'])
    test(`${name}, users ${users === 'off' ? 'off' : 'on'}: ctx.fds.fchmod on an opened directory and on the cwd preopen of a hostfs folder with checkedChmod is ENOENT, and changes nothing, once the host made it again with the same inode (#3036, #2726)`, {
      timeout: 120_000,
      skip,
    }, async (t) => {
      const host = memoryHost(serveHostfsPort, { binds: true, numbered: true });
      t.after(() => host.close());
      const hostfs = async () => host.grant();
      const { kernel, fs } = await booted(t, extra, { users, ...options, hostfs });
      for (const dir of ['/mnt', '/mnt/m']) await fs.mkdir(dir);
      host.make('d');
      await kernel.mount({ type: 'hostfs', source: 'project', target: '/mnt/m' });
      t.after(() => setTestSyscallHook(undefined));
      for (const how of ['open', 'cwd']) {
        host.chmod('d', 0o755);
        setTestSyscallHook(async ({ op }) => {
          if (op !== 'fd-chmod') return;
          setTestSyscallHook(undefined);
          host.remake('d');
          await kernel.chmod('/mnt/m/d', 0o750);
        });
        const cwd = how === 'cwd' ? '/mnt/m/d' : '/';
        const r = await kernel.run(['fchmods', '/mnt/m', how, 'still'], { cwd });
        const answer = r.stdout.split(' ')[0];
        assert.deepEqual([answer, r.stderr, host.mode('d')], ['ENOENT', '', '750'], how);
      }
    });
