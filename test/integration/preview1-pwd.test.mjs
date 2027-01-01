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
  const check = async (rows, user) => {
    const script = rows.map(([row], i) => `{ ${row}\n} 2>&1; printf '\n@%d %d\n' ${i} $?`);
    const out = (await sh(script.join('\n'), user)).split(/\n@\d+ (\d+)\n/);
    assert.equal(out.length, 2 * rows.length + 1, `rows ended early: ${out.at(-1)}`);
    const got = rows.map(([row], i) => `${row}: ${pwdIn(out[2 * i], out[2 * i + 1])}`);
    assert.deepEqual(
      got,
      rows.map(([row, want]) => `${row}: ${want}`)
    );
  };
  return { kernel, sh, check };
}

function pwdIn(out, status) {
  const found = out.split('\0').filter((entry) => entry.startsWith('PWD='));
  if (status === '0' && out.endsWith('\0!') && found.length === 1) return found[0].slice(4);
  return `status ${status}: ${JSON.stringify(out)}`;
}

const both = ['plain', 'wasix'];
const IN_SUB = [
  ...['/p/sub', '/plink', '/p/top/p/sub', '/p//sub/', '/proc/self/cwd'].flatMap((given) =>
    both.map((program) => [`cd /p/sub && PWD=${given} ${program}`, given])
  ),
  ...['', '-u PWD'].flatMap((given) =>
    both.map((program) => [`cd /p && env -C sub ${given} ${program}`, '/p/sub'])
  ),
  ...[
    '',
    '.',
    'sub',
    '/nothere',
    '/olink',
    '/plink/../sub',
    '/p/./sub',
    '/p/sub/.',
    '/dev/null',
  ].flatMap((given) => both.map((program) => [`cd /p/sub && PWD=${given} ${program}`, '/p/sub'])),
];
const ASKS = [
  ...['asks', 'wasix-asks'].flatMap((program) => [
    [`cd /p && env -C sub ${program}`, '/p'],
    ...['', '.', '/nothere', '/plink/../sub'].map((given) => [
      `cd /p/sub && PWD=${given} ${program}`,
      given,
    ]),
  ]),
];
const OWN_LINK = 'cd /p/sub && PWD=/home/cone/own/link plain';
const ON_MOUNTS = [
  ...['none', 'zero'].flatMap((mount) =>
    [
      [`/links/${mount}-a`, `/links/${mount}-a`],
      [`/links/${mount}-b`, `/mnt/${mount}/a`],
      [`/mnt/${mount}/b`, `/mnt/${mount}/a`],
      ['/p/sub', `/mnt/${mount}/a`],
    ].map(([given, want]) => [`cd /mnt/${mount}/a && PWD=${given} plain`, want])
  ),
  ['cd /mnt/folded/a && PWD=/mnt/folded/A plain', '/mnt/folded/A'],
  ['cd /mnt/folded/a && PWD=/mnt/folded/B plain', '/mnt/folded/a'],
];
const MOVED = [
  ['cd /p/old && mv /p/old /p/new && plain', '/p/new'],
  ...[':', 'mkdir'].flatMap((again, i) =>
    ['own', '/p/sub'].map((given, j) => {
      const gone = `/gone${i}${j}`;
      const removed = `cd ${gone} && rmdir ${gone} && ${again} ${gone}`;
      return [`${removed} && PWD=${given === 'own' ? gone : given} plain`, '/proc/self/cwd'];
    })
  ),
  ...['plain', 'threads'].map((program) => [
    `cd /r-${program} && mkfifo in out
      (cd short && PWD=/p exec ${program} wait < ../in > ../out) &
      exec 3> in 4< out && head -c1 <&4 > ready && mv short a-much-longer-name
      echo >&3; cat <&4`,
    `/r-${program}/short`,
  ]),
];

const SUB = 'mkdir -p /p/sub /p/other && ln -s /p/sub /plink && ln -s /p/other /olink';

async function inSub({ sh, check }) {
  await sh(`${SUB} && ln -s / /p/top`);
  await check(IN_SUB);
}

async function usersAndMounts({ kernel, sh, check }) {
  await sh(`${SUB} && mkdir -p /mnt/none /mnt/zero /mnt/folded /links
    mkdir -m 700 /home/cone/own && ln -s /p/sub /home/cone/own/link
    chown -hR cone /home/cone/own`);
  const folded = Object.entries(tmpfs()).map(([name, call]) => [
    name,
    (path, ...rest) => call(typeof path === 'string' ? path.toLowerCase() : path, ...rest),
  ]);
  for (const [type, handlers] of [
    ['none', without({})],
    ['zero', without({ ino: 0 })],
    ['folded', Object.fromEntries(folded)],
  ])
    await kernel.mount(
      inProcessMount(
        { type, source: 'none', target: `/mnt/${type}` },
        { handlers, capabilities: {} }
      )
    );
  await sh(`mkdir /mnt/{none,zero,folded}/{a,b}
    for n in none zero; do ln -s /mnt/$n/a /links/$n-a; ln -s /mnt/$n/b /links/$n-b; done`);
  await check(ASKS);
  await check(
    [
      [OWN_LINK, '/home/cone/own/link'],
      ['cd /home/cone/own && cd link && cd -P . && PWD=/p/other plain', '/p/sub'],
    ],
    'cone'
  );
  await check([[OWN_LINK, '/p/sub']], 'eve');
  await check(ON_MOUNTS);
}

async function movedAndRemoved({ sh, check }) {
  await sh('mkdir -p /p/sub /p/old /gone{0,1}{0,1} /r-{plain,threads}/short');
  await check(MOVED);
  const bytes = await sh(
    `n=$'/p/d\\xe9' && mkdir "$n" && cd "$n" && PWD=/p plain | od -An -v -tx1`
  );
  assert.match(bytes.replace(/\s+/g, ' '), / 50 57 44 3d 2f 70 2f 64 e9 00 /);
}

for (const { name, options, skip } of [HOSTS[0], HOSTS[2]])
  for (const [title, rows] of [
    ["a program that can't ask for its folder gets it in PWD", inSub],
    [
      'PWD on a mount and for another user; a program that can ask gets what was passed',
      usersAndMounts,
    ],
    ['PWD in a folder that was moved or removed, and in one whose name is bytes', movedAndRemoved],
  ])
    test(`${title} (${name})`, { timeout: 120_000, skip }, async (t) => {
      await rows(await booted(t, options));
    });
