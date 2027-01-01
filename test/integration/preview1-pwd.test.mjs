import assert from 'node:assert/strict';
import { test } from 'node:test';
import wabtInit from 'wabt';
import { inProcessMount } from '../../dist/driver.js';
import { createNodeKernel } from '../../dist/node.js';
import { tmpfs } from '../../src/mount/tmpfs.ts';
import { HOSTS, install } from './packages.mjs';

const WASI = 'wasi_snapshot_preview1';
const GETCWD = '"getcwd" (func (param i32 i32) (result i32))';
const WASIX = '(import "wasix_32v1" "proc_id" (func (param i32) (result i32)))';
const MEMORY = '(memory (export "memory") 2)';
const SHARED = '(import "env" "memory" (memory 2 2 shared)) (export "memory" (memory 0))';
const THREAD = '(import "wasi" "thread-spawn" (func $spawn (param i32) (result i32)))';
const WAKE = '(import "wasix_32v1" "futex_wake" (func $wake (param i32 i32) (result i32)))';
const WAIT = '(import "wasix_32v1" "futex_wait" (func $wait (param i32 i32 i32 i32) (result i32)))';
const START = `(func (export "wasi_thread_start") (param i32 i32)
    (call $show)
    (i32.atomic.store (i32.const 32) (i32.const 1))
    (drop (call $wake (i32.const 32) (i32.const 40))))`;
const IN_THREAD = `(drop (call $spawn (i32.const 0)))
    (drop (call $wait (i32.const 32) (i32.const 0) (i32.const 0) (i32.const 40)))`;

const source = ({ imports = '', memory = MEMORY, start = '', show = '(call $show)' }) => `(module
  ${imports}
  (import "${WASI}" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))
  (import "${WASI}" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (import "${WASI}" "args_sizes_get" (func $args (param i32 i32) (result i32)))
  (import "${WASI}" "environ_sizes_get" (func $sizes (param i32 i32) (result i32)))
  (import "${WASI}" "environ_get" (func $environ (param i32 i32) (result i32)))
  ${memory}
  (func $out (param $at i32) (param $size i32)
    (i32.store (i32.const 16) (local.get $at))
    (i32.store (i32.const 20) (local.get $size))
    (drop (call $write (i32.const 1) (i32.const 16) (i32.const 1) (i32.const 24))))
  (func $show
    (i32.store8 (i32.add (i32.const 8192) (i32.load (i32.const 4))) (i32.const 33))
    (drop (call $environ (i32.const 4096) (i32.const 8192)))
    (call $out (i32.const 8192) (i32.add (i32.load (i32.const 4)) (i32.const 1))))
  ${start}
  (func (export "_start")
    (drop (call $sizes (i32.const 0) (i32.const 4)))
    (drop (call $args (i32.const 8) (i32.const 12)))
    (if (i32.gt_u (i32.load (i32.const 8)) (i32.const 1)) (then
      (call $out (i32.const 0) (i32.const 1))
      (i32.store (i32.const 16) (i32.const 64))
      (i32.store (i32.const 20) (i32.const 1))
      (drop (call $read (i32.const 0) (i32.const 16) (i32.const 1) (i32.const 24)))))
    ${show}))`;

const PROGRAMS = {
  plain: {},
  wasix: { imports: WASIX },
  threads: { imports: SHARED + THREAD + WAKE + WAIT, memory: '', start: START, show: IN_THREAD },
  asks: { imports: `(import "host" ${GETCWD})` },
  'wasix-asks': { imports: `(import "wasix_32v1" ${GETCWD})` },
};

const without = (ino) => {
  const shown = (v) => {
    if (Array.isArray(v)) return v.map(shown);
    if (v === null || typeof v !== 'object' || v instanceof Uint8Array) return v;
    const { ino: _, ...rest } = v;
    return 'kind' in v ? { ...rest, ...ino } : v;
  };
  return Object.fromEntries(
    Object.entries(tmpfs()).map(([name, call]) => [name, async (...a) => shown(await call(...a))])
  );
};

async function booted(t, options) {
  const kernel = await createNodeKernel({ users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasm-bash', 'wasm-coreutils');
  const wabt = await wabtInit();
  const commands = {};
  for (const [name, parts] of Object.entries(PROGRAMS)) {
    const mod = wabt.parseWat(`${name}.wat`, source(parts), { threads: true });
    const wasm = `bin/${name}.wasm`;
    await kernel.writeFile(`/node_modules/pwds/${wasm}`, mod.toBinary({}).buffer);
    commands[name] = { wasm };
    mod.destroy();
  }
  const manifest = JSON.stringify({ name: 'pwds', slicc: { abi: 'wasi', commands } });
  await kernel.writeFile('/node_modules/pwds/package.json', manifest);
  for (const name of ['cone', 'eve']) await kernel.users.add({ name });
  const sh = async (script, user = 'root') => {
    const r = await kernel.run(['bash', '-c', script], { cwd: '/', user });
    assert.deepEqual([r.status, r.stderr], [0, ''], script);
    return r.stdout;
  };
  const pwd = async (script, user) => {
    const out = await sh(script, user);
    assert.ok(out.endsWith('\0!'), script);
    const found = out.split('\0').filter((entry) => entry.startsWith('PWD='));
    assert.equal(found.length, 1, script);
    return found[0].slice(4);
  };
  return { kernel, sh, pwd };
}

for (const { name, options, skip } of [HOSTS[0], HOSTS[2]])
  test(`a program that can't ask for its folder gets it in PWD (${name})`, {
    timeout: 120_000,
    skip,
  }, async (t) => {
    const { kernel, sh, pwd } = await booted(t, options);
    await sh(`mkdir -p /p/sub /p/other && ln -s /p/sub /plink && ln -s /p/other /olink
      ln -s / /p/top && mkdir -m 700 /home/cone/own && ln -s /p/sub /home/cone/own/link
      chown -hR cone /home/cone/own`);

    const inSub = (program, given) => pwd(`cd /p && env -C sub ${given} ${program}`);
    for (const given of ['/p/sub', '/plink', '/p/top/p/sub', '/p//sub/', '/proc/self/cwd'])
      for (const program of ['plain', 'wasix'])
        assert.equal(await inSub(program, `PWD=${given}`), given);
    for (const given of [
      '',
      '-u PWD',
      'PWD=',
      'PWD=.',
      'PWD=sub',
      'PWD=/nothere',
      'PWD=/olink',
      'PWD=/plink/../sub',
      'PWD=/p/./sub',
      'PWD=/p/sub/.',
      'PWD=/dev/null',
    ])
      for (const program of ['plain', 'wasix'])
        assert.equal(await inSub(program, given), '/p/sub', given);
    for (const program of ['asks', 'wasix-asks']) {
      assert.equal(await inSub(program, ''), '/p');
      for (const given of ['', '.', '/nothere', '/plink/../sub'])
        assert.equal(await inSub(program, `PWD=${given}`), given);
    }

    const link = 'cd /p/sub && PWD=/home/cone/own/link plain';
    assert.equal(await pwd(link, 'cone'), '/home/cone/own/link');
    assert.equal(await pwd(link, 'eve'), '/p/sub');
    assert.equal(
      await pwd('cd /home/cone/own && cd link && cd -P . && PWD=/p/other plain', 'cone'),
      '/p/sub'
    );

    for (const [target, ino] of [
      ['/mnt/none', {}],
      ['/mnt/zero', { ino: 0 }],
    ]) {
      await sh(`mkdir -p ${target}`);
      await kernel.mount(
        inProcessMount(
          { type: 'bare', source: 'none', target },
          { handlers: without(ino), capabilities: {} }
        )
      );
      await sh(
        `mkdir ${target}/a ${target}/b && ln -s ${target}/a /to-a && ln -s ${target}/b /to-b`
      );
      for (const [given, want] of [
        ['/to-a', '/to-a'],
        ['/to-b', `${target}/a`],
        [`${target}/b`, `${target}/a`],
        ['/p/sub', `${target}/a`],
      ])
        assert.equal(await pwd(`cd ${target}/a && PWD=${given} plain`), want, `${target} ${given}`);
      await sh('rm /to-a /to-b');
    }
    const folded = Object.entries(tmpfs()).map(([name, call]) => [
      name,
      (path, ...rest) => call(typeof path === 'string' ? path.toLowerCase() : path, ...rest),
    ]);
    await sh('mkdir /mnt/folded');
    await kernel.mount(
      inProcessMount(
        { type: 'folded', source: 'none', target: '/mnt/folded' },
        { handlers: Object.fromEntries(folded), capabilities: {} }
      )
    );
    await sh('mkdir /mnt/folded/a /mnt/folded/b');
    for (const [given, want] of [
      ['A', 'A'],
      ['B', 'a'],
    ])
      assert.equal(
        await pwd(`cd /mnt/folded/a && PWD=/mnt/folded/${given} plain`),
        `/mnt/folded/${want}`
      );

    assert.equal(await pwd('mkdir /p/old && cd /p/old && mv /p/old /p/new && plain'), '/p/new');
    for (const again of [':', 'mkdir /gone'])
      for (const given of ['/gone', '/p/sub']) {
        const script = `mkdir /gone && cd /gone && rmdir /gone && ${again}; PWD=${given} plain`;
        assert.equal(await pwd(script), '/proc/self/cwd', script);
        await sh('rm -rf /gone');
      }
    const bytes = await sh(
      `n=$'/p/d\\xe9' && mkdir "$n" && cd "$n" && PWD=/p plain | od -An -v -tx1`
    );
    assert.match(bytes.replace(/\s+/g, ' '), / 50 57 44 3d 2f 70 2f 64 e9 00 /);

    for (const program of ['plain', 'threads']) {
      const out = await pwd(`mkdir -p /r/short && cd /r && mkfifo in out
        (cd short && PWD=/p exec ${program} wait < ../in > ../out) &
        exec 3> in 4< out && head -c1 <&4 > ready && mv short a-much-longer-name
        echo >&3; cat <&4; cd / && rm -r /r`);
      assert.equal(out, '/r/short', program);
    }
  });
