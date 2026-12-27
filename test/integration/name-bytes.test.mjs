import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import wabtInit from 'wabt';
import { inProcessMount } from '../../dist/driver.js';
import { attachKernel, createNodeKernel } from '../../dist/node.js';
import { fakeCronClock } from '../../dist/testing.js';
import { HOSTS, install, program } from './packages.mjs';

const PIECES = [
  [0xe9],
  [0xff],
  [0x80],
  [0xc3],
  [0xc0, 0xaf],
  [0xc0, 0xae, 0xc0, 0xae],
  [0xe0, 0x80, 0xaf],
  [0xf0, 0x80, 0x80, 0xae],
  [0xed, 0xa0, 0x80],
  [0xf4, 0x90, 0x80, 0x80],
  [0xf4, 0x8f, 0x9f, 0xa9],
  [0xf4, 0x8f, 0x9e, 0x80],
  [0xf0, 0x9f, 0x98],
  [0xef, 0xbb, 0xbf],
  ...['.', '..', 'a', 'name', ' ', '\n', '\\', '%', 'é', '日本', '😀'].map((s) => [
    ...Buffer.from(s),
  ]),
];

function random(seed) {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
}

function names(count, seed) {
  const next = random(seed);
  const found = new Map();
  const add = (bytes) => {
    const name = Buffer.from(bytes.filter((b) => b !== 0 && b !== 0x2f).slice(0, 255));
    const text = name.toString('latin1');
    if (text && text !== '.' && text !== '..') found.set(text, name);
  };
  add(Array(255).fill(0xe9));
  for (const piece of PIECES) add(piece);
  while (found.size < count)
    if (next(3) === 0) add(Array.from({ length: 1 + next(40) }, () => next(256)));
    else add(Array.from({ length: 1 + next(12) }, () => PIECES[next(PIECES.length)]).flat());
  return [...found.values()];
}

const hex = (name) => name.toString('hex');
const sorted = (list) => list.map(hex).sort();
const split = (bytes) => {
  const text = Buffer.from(bytes).toString('latin1').split('\0');
  assert.equal(text.pop(), '');
  return text.map((part) => Buffer.from(part, 'latin1'));
};
const quoted = (name) => `$'${[...name].map((b) => `\\x${b.toString(16)}`).join('')}'`;

const SHELL = `
i=0
for n in "\${names[@]}"; do printf %s "$i" > "./$n" || exit 1; i=$((i+1)); done
mv "\${names[@]/#/./}" ../moved/ || exit 1
i=0
for n in "\${names[@]}"; do
  [ "$(<"../moved/$n")" = "$i" ] || { echo "$i is another file" >&2; exit 1; }
  i=$((i+1))
done
ls -A --zero ../moved > ../out.ls
printf '%s\\0' "\${names[@]}" > ../out.words
env printf '%s\\0' "\${names[@]}" > ../out.args
for n in "\${names[@]:0:12}"; do
  ln -s "$n" l && readlink -z l >> ../out.links && rm l || exit 1
  NAME="$n" printenv -0 NAME >> ../out.env
  mkdir "./$n" && (cd "./$n" && env pwd -P && printf '\\0') >> ../out.cwd
done
cat /proc/self/cmdline "../moved/\${names[0]}" > ../out.proc
`;

const latin1 = (bytes) => Buffer.from(bytes).toString('latin1');

for (const host of HOSTS) {
  test(`bash and coreutils keep every byte of a name, ${host.name} (#2979)`, {
    skip: host.skip,
  }, async (t) => {
    const kernel = await createNodeKernel({ users: 'off', ...host.options });
    t.after(() => kernel.terminate());
    await install(kernel, 'wasm-bash', 'wasm-coreutils');
    const list = names(200, 7);
    await kernel.writeFile('/tmp/run.sh', `names=(${list.map(quoted).join(' ')})\n${SHELL}`);
    await kernel.writeFile('/tmp/work/.x', '');
    const got = await kernel.run(['bash', '-c', 'mkdir ../moved; . /tmp/run.sh'], {
      cwd: '/tmp/work',
      env: { PATH: '/usr/bin:/bin' },
    });
    assert.deepEqual([got.status, got.stderr], [0, '']);
    const out = async (name) => split(await kernel.readFile(`/tmp/out.${name}`));
    const few = list.slice(0, 12).map(latin1);
    assert.deepEqual(sorted(await out('ls')), sorted(list));
    assert.deepEqual((await out('words')).map(hex), list.map(hex));
    assert.deepEqual((await out('args')).map(hex), list.map(hex));
    assert.deepEqual((await out('links')).map(latin1), few);
    assert.deepEqual((await out('env')).map(latin1), few);
    assert.deepEqual(
      (await out('cwd')).map(latin1),
      few.map((name) => `/tmp/work/${name}\n`)
    );
    const proc = latin1(await kernel.readFile('/tmp/out.proc'));
    assert.equal(proc, `cat\0/proc/self/cmdline\0../moved/${few[0]}\0` + '0');
  });
}

const PYTHON = `
import os, socket, subprocess, sys, threading
names = [bytes.fromhex(line) for line in open('/tmp/names').read().split()]
assert [os.fsencode(a) for a in sys.argv[1:]] == names[:40], 'argv'
assert os.environb[b'NAME'] == names[0], 'env'
def work(base):
    os.makedirs(base)
    at = lambda name: base + b'/' + name
    for i, name in enumerate(names):
        with open(at(name), 'xb') as f: f.write(b'%d' % i)
    assert sorted(os.listdir(base)) == sorted(names), 'listdir'
    assert sorted(e.name for e in os.scandir(base)) == sorted(names), 'scandir'
    for i, name in enumerate(names):
        assert open(at(name), 'rb').read() == b'%d' % i, name
        os.rename(at(name), at(b'moved'))
        os.symlink(name, at(b'link'))
        assert os.readlink(at(b'link')) == name, name
        os.unlink(at(b'link'))
        os.rename(at(b'moved'), at(name))
work(b'/tmp/py'); os.mkdir('/tmp/sockets')
thread = threading.Thread(target=work, args=(b'/dev/shm/py',))
thread.start(); thread.join()
assert sorted(os.listdir(b'/dev/shm/py')) == sorted(names), 'thread'
for name in [name[:90] for name in names[:12]]:
    os.mkdir(b'/tmp/py/d' + name); os.chdir(b'/tmp/py/d' + name)
    assert os.getcwdb() == b'/tmp/py/d' + name, name
    os.chdir('/tmp/sockets')
    s = socket.socket(socket.AF_UNIX); s.bind(name); s.listen()
    assert os.path.basename(os.fsencode(s.getsockname())) == name, name
    c = socket.socket(socket.AF_UNIX); c.connect(name)
    assert os.path.basename(os.fsencode(c.getpeername())) == name, name
    c.close(); s.close()
os.chdir('/')
code = 'import os,sys;os.write(1,b"\\\\0".join(map(os.fsencode,sys.argv[1:]))+b"\\\\0"+open("/proc/self/cmdline","rb").read())'
out = subprocess.run([sys.executable, '-c', code, *names[:40]], capture_output=True, check=True).stdout
assert out.startswith(b'\\0'.join(names[:40]) + b'\\0'), 'child'
assert out.endswith(b'\\0'.join(names[:40]) + b'\\0'), 'cmdline'
print('ok')
`;

test('Python (WASIX) keeps every byte of a name, on its main thread and on another (#2979)', async (t) => {
  const kernel = await createNodeKernel({ users: 'off' });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasix-python', 'wasm-bash');
  const list = names(200, 11);
  await kernel.writeFile('/tmp/names', list.map(hex).join('\n'));
  await kernel.writeFile('/tmp/run.py', PYTHON);
  const args = list.slice(0, 40).map(quoted).join(' ');
  const script = `NAME=${quoted(list[0])} python3 /tmp/run.py ${args}`;
  const got = await kernel.run(['bash', '-c', script], { cwd: '/tmp' });
  assert.deepEqual([got.status, got.stdout, got.stderr], [0, 'ok\n', '']);
});

const WASI = `(module
  (import "wasi_snapshot_preview1" "args_sizes_get" (func $sizes (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "args_get" (func $args (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "environ_sizes_get" (func $esizes (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "environ_get" (func $env (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_readdir" (func $readdir (param i32 i32 i32 i64 i32) (result i32)))
  (import "wasi_snapshot_preview1" "path_open"
    (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "path_symlink" (func $symlink (param i32 i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "path_readlink"
    (func $readlink (param i32 i32 i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "path_unlink_file" (func $unlink (param i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 16)
  (data (i32.const 64) "tmp/wasi/linktmp/wasi")
  (func $ok (param $errno i32) (if (local.get $errno) (then (call $exit (local.get $errno)))))
  (func $emit (param $fd i32) (param $at i32) (param $size i32)
    (i32.store (i32.const 16) (local.get $at))
    (i32.store (i32.const 20) (local.get $size))
    (call $ok (call $write (local.get $fd) (i32.const 16) (i32.const 1) (i32.const 24))))
  (func (export "_start") (local $i i32) (local $name i32) (local $size i32)
    (call $ok (call $sizes (i32.const 0) (i32.const 4)))
    (call $ok (call $args (i32.const 1024) (i32.const 65536)))
    (call $emit (i32.const 1) (i32.const 65536) (i32.load (i32.const 4)))
    (loop $next
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (if (i32.lt_u (local.get $i) (i32.load (i32.const 0))) (then
        (local.set $name (i32.load (i32.add (i32.const 1024) (i32.mul (local.get $i) (i32.const 4)))))
        (local.set $size (i32.const 0))
        (block $end (loop $more
          (br_if $end (i32.eqz (i32.load8_u (i32.add (local.get $name) (local.get $size)))))
          (local.set $size (i32.add (local.get $size) (i32.const 1)))
          (br $more)))
        (call $ok (call $open (i32.const 3) (i32.const 0) (local.get $name) (local.get $size)
          (i32.const 5) (i64.const 64) (i64.const 0) (i32.const 0) (i32.const 8)))
        (call $ok (call $symlink (i32.add (local.get $name) (i32.const 9))
          (i32.sub (local.get $size) (i32.const 9)) (i32.const 3) (i32.const 64) (i32.const 13)))
        (call $ok (call $readlink (i32.const 3) (i32.const 64) (i32.const 13)
          (i32.const 400000) (i32.const 4096) (i32.const 8)))
        (i32.store8 (i32.add (i32.const 400000) (i32.load (i32.const 8))) (i32.const 0))
        (call $emit (i32.const 1) (i32.const 400000) (i32.add (i32.load (i32.const 8)) (i32.const 1)))
        (call $ok (call $unlink (i32.const 3) (i32.const 64) (i32.const 13)))
        (br $next))))
    (call $ok (call $esizes (i32.const 0) (i32.const 4)))
    (call $ok (call $env (i32.const 1024) (i32.const 65536)))
    (call $emit (i32.const 1) (i32.const 65536) (i32.load (i32.const 4)))
    (call $ok (call $open (i32.const 3) (i32.const 0) (i32.const 77) (i32.const 8)
      (i32.const 2) (i64.const 16384) (i64.const 0) (i32.const 0) (i32.const 8)))
    (call $ok (call $readdir (i32.load (i32.const 8)) (i32.const 500000) (i32.const 400000)
      (i64.const 0) (i32.const 12)))
    (call $emit (i32.const 2) (i32.const 500000) (i32.load (i32.const 12)))))`;

function direntNames(bytes) {
  const found = [];
  for (let at = 0; at + 24 <= bytes.length; ) {
    const size = bytes.readUInt32LE(at + 16);
    found.push(bytes.subarray(at + 24, at + 24 + size));
    at += 24 + size;
  }
  return found.filter((name) => !['.', '..'].includes(name.toString('latin1')));
}

test('a WASI program keeps every byte of a name (#2979)', async (t) => {
  const kernel = await createNodeKernel({ users: 'off' });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasm-bash', 'wasm-coreutils');
  const wabt = await wabtInit();
  const mod = wabt.parseWat('names.wat', WASI);
  await kernel.writeFile('/node_modules/names/names.wasm', mod.toBinary({}).buffer);
  mod.destroy();
  await kernel.writeFile(
    '/node_modules/names/package.json',
    JSON.stringify({ slicc: { abi: 'wasi', commands: { names: { wasm: 'names.wasm' } } } })
  );
  const list = names(200, 13);
  const script = `names=(${list.map(quoted).join(' ')}); mkdir /tmp/wasi
NAME="\${names[0]}" names "\${names[@]/#/tmp/wasi/}" > /tmp/out 2> /tmp/dirents`;
  const got = await kernel.run(['bash', '-c', script], { cwd: '/' });
  assert.deepEqual([got.status, got.stderr], [0, '']);
  const out = split(await kernel.readFile('/tmp/out')).map(latin1);
  const texts = list.map(latin1);
  assert.deepEqual(
    out.slice(1, 201),
    texts.map((name) => `tmp/wasi/${name}`)
  );
  assert.deepEqual(out.slice(201, 401), texts);
  assert.ok(out.slice(401).includes(`NAME=${texts[0]}`));
  const listed = direntNames(Buffer.from(await kernel.readFile('/tmp/dirents')));
  assert.deepEqual(sorted(listed), sorted(list));
});

async function users(t, options = {}) {
  const kernel = await createNodeKernel({ users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasm-bash', 'wasm-coreutils');
  await kernel.users.add({ name: 'cone', groups: ['sudo'] });
  const as = (user, script) =>
    kernel.run(['bash', '-c', script], { user, cwd: user === 'root' ? '/root' : `/home/${user}` });
  return { kernel, as };
}

test('a sudoers rule allows the very bytes it names, and a prompt shows them (#2979)', async (t) => {
  const asked = [];
  const { kernel, as } = await users(t, {
    approve: (req) => {
      asked.push(req);
      return 'deny';
    },
  });
  const made = await as(
    'root',
    String.raw`mkdir /srv && cd /srv && for n in $'caf\xe9' $'caf\xe8'; do echo "secret $n" > "$n"; done; chmod 600 *
      printf '%s\n' $'cone ALL=(ALL) NOPASSWD: /usr/bin/cat /srv/caf\xe9' > /etc/sudoers.d/cone
      chmod 440 /etc/sudoers.d/cone`
  );
  assert.deepEqual([made.status, made.stderr], [0, '']);
  const allowed = await as('cone', String.raw`sudo cat $'/srv/caf\xe9' > out; od -An -tx1 out`);
  assert.equal(allowed.stdout.replace(/\s/g, ''), hex(Buffer.from('secret caf\xe9\n', 'latin1')));
  assert.equal(asked.length, 0);
  const denied = await as('cone', String.raw`sudo cat $'/srv/caf\xe8'`);
  assert.notEqual(denied.status, 0);
  assert.equal(denied.stdout, '');
  assert.equal(asked.length, 1);
  assert.equal(asked[0].always, false);
  assert.match(JSON.stringify(await kernel.sudoAudit()), /\/srv\/caf\\\\xe8/);
});

test('a crontab keeps the bytes of its commands, and the job gets them (#2979)', async (t) => {
  const clock = fakeCronClock(Date.UTC(2026, 0, 1, 10, 0, 30));
  const { kernel, as } = await users(t, { cron: { clock } });
  const table = Buffer.from('* * * * * echo ran > "caf\xe9"\n', 'latin1');
  await kernel.writeFile('/tmp/table', table);
  const got = await as(
    'cone',
    `crontab /tmp/table && crontab -l > listed && crontab - < listed &&
      EDITOR='echo "# end" >>' crontab -e && crontab -l > edited`
  );
  assert.deepEqual([got.status, got.stderr], [0, '']);
  const listed = Buffer.from(await kernel.readFile('/home/cone/listed'));
  assert.equal(hex(listed), hex(table));
  const edited = Buffer.from(await kernel.readFile('/home/cone/edited'));
  assert.equal(hex(edited), hex(Buffer.concat([table, Buffer.from('# end\n')])));
  await delay(150);
  await clock.flush();
  clock.advance(60_000);
  const ran = async () => (await as('cone', "cat $'caf\\xe9'")).stdout === 'ran\n';
  for (let i = 0; i < 100 && !(await ran()); i++) await delay(50);
  assert.ok(await ran());
});

const MADE_UP = '\u{10F7C3}\u{10F7A9}';

const JS = `export default async function main(ctx) {
  const made = ctx.argv.slice(1);
  for (const [i, name] of made.entries()) await ctx.fs.writeFile('./' + name, String(i));
  const listed = await ctx.fs.readdir('.');
  if (listed.slice().sort().join('/') !== made.slice().sort().join('/')) throw new Error('readdir');
  if (ctx.sync.fs.readdir('.').join('/') !== listed.join('/')) throw new Error('sync readdir');
  for (const [i, name] of made.entries())
    if (new TextDecoder().decode(ctx.sync.fs.readFile('./' + name)) !== String(i)) throw new Error(name);
  const argv = ['bash', '-c', 'printf "%s\\\\0" "$@" > /tmp/out.args; printf %s "$NAME" > /tmp/out.env', 'x', ...made];
  const child = await ctx.spawn({ argv, env: { ...ctx.env, NAME: made[0] } });
  await ctx.wait(child.pid);
  const refused = [];
  for (const made of [
    () => ctx.fs.writeFile('${MADE_UP}', ''),
    async () => ctx.sync.fs.writeFile('${MADE_UP}', ''),
    () => ctx.fs.mkdir('${MADE_UP}'),
    () => ctx.fs.rename('./' + listed[0], '${MADE_UP}'),
    () => ctx.fs.symlink('${MADE_UP}', 'link'),
    () => ctx.fs.stat('${MADE_UP}'),
    () => ctx.spawn({ argv: ['./${MADE_UP}'] }),
  ]) refused.push(await made().then(() => 'done', (err) => err.code));
  await ctx.write(1, refused.join(' '));
}`;

test('a JS program and a client name every file, and no made-up name becomes another file (#2979)', async (t) => {
  const kernel = await createNodeKernel({ users: 'off' });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasm-bash', 'wasm-coreutils');
  await program(kernel, 'jsnames', JS);
  const list = names(80, 17);
  await kernel.writeFile('/tmp/js/.x', '');
  const script = `rm .x; jsnames ${list.map(quoted).join(' ')}`;
  const got = await kernel.run(['bash', '-c', script], { cwd: '/tmp/js' });
  assert.deepEqual([got.status, got.stderr], [0, '']);
  assert.equal(got.stdout, Array(7).fill('EILSEQ').join(' '));
  assert.deepEqual(split(await kernel.readFile('/tmp/out.args')).map(hex), list.map(hex));
  assert.equal(hex(Buffer.from(await kernel.readFile('/tmp/out.env'))), hex(list[0]));

  const client = await attachKernel(await kernel.connect());
  t.after(() => client.close?.());
  const listed = await client.fs.readdir('/tmp/js');
  assert.equal(new Set(listed).size, list.length);
  const show = `printf '%s\\0' "$1" "$(cat "$1")"`;
  for (const name of listed.slice(0, 12)) {
    const index = await client.fs.readText(`/tmp/js/${name}`);
    assert.equal(Buffer.from(await kernel.readFile(`/tmp/js/${name}`)).toString(), index);
    const shown = await kernel.run(['bash', '-c', `${show} > /tmp/out.name`, 'x', name], {
      cwd: '/tmp/js',
    });
    assert.deepEqual([shown.status, shown.stderr], [0, '']);
    const [bytes, text] = split(await kernel.readFile('/tmp/out.name'));
    assert.deepEqual([hex(bytes), text.toString()], [hex(list[Number(index)]), index]);
  }
  const refused = { code: 'EILSEQ' };
  await assert.rejects(client.fs.writeFile(`/tmp/${MADE_UP}`, ''), refused);
  await assert.rejects(client.fs.rename('/tmp/js', `/tmp/${MADE_UP}`), refused);
  await assert.rejects(client.fs.symlink(MADE_UP, '/tmp/link'), refused);
  await assert.rejects(kernel.writeFile(`/tmp/${MADE_UP}`, ''), refused);
  await kernel.writeFile('/tmp/é', 'é');
  await assert.rejects(client.fs.readFile(`/tmp/${MADE_UP}`), refused);
});

test('a file system outside the kernel gets real names only, both ways (#2979)', async (t) => {
  const kernel = await createNodeKernel({ users: 'off' });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasm-bash', 'wasm-coreutils');
  const real = 'icon \u{10F7A9} é';
  const files = new Map([[`/${real}`, 'inside']]);
  const links = new Map();
  const asked = new Set();
  const fail = (code, path) => Object.assign(new Error(path), { code });
  const attr = (kind, size = 0) => ({ kind, size, mtime: 0, mode: 0o777 });
  let opened;
  const handlers = {
    getattr: async (path) => {
      asked.add(path);
      if (path === '/') return attr('directory');
      if (links.has(path)) return attr('symlink');
      if (!files.has(path)) throw fail('ENOENT', path);
      return attr('file', files.get(path).length);
    },
    readdir: async () => [...files.keys()].map((path) => ({ name: path.slice(1), kind: 'file' })),
    open: async (path, { create }) => {
      asked.add(path);
      if (!files.has(path) && !create) throw fail('ENOENT', path);
      if (!files.has(path)) files.set(path, '');
      opened = path;
      return 1;
    },
    read: async (_fh, offset, size) =>
      new Uint8Array(Buffer.from(files.get(opened)).subarray(offset, offset + size)),
    write: async (_fh, _offset, bytes) => void files.set(opened, Buffer.from(bytes).toString()),
    release: async () => {},
    symlink: async (target, path) => void links.set(path, target),
    readlink: async (path) => links.get(path),
    setattr: async () => {},
  };
  await kernel.writeFile('/mnt/out/.x', '');
  await kernel.mount(
    inProcessMount(
      { type: 'outside', source: real, target: '/mnt/out' },
      { handlers, capabilities: { symlinks: true, attrTtl: 0 } }
    )
  );
  const got = await kernel.run(
    [
      'bash',
      '-c',
      `ls --zero; cat "$1"; printf made > 'größe'; ln -s "$1" link; readlink -n link
for n in $'caf\\xe9' $'\\xc0\\xae'; do printf x > "$n"; ln -s "$n" bad; mkdir "$n"; done 2> /dev/null`,
      'x',
      'icon \u{10F7F4}\u{10F78F}\u{10F79E}\u{10F7A9} é',
    ],
    { cwd: '/mnt/out' }
  );
  assert.equal(got.stdout, `${real}\0inside${real}`);
  assert.deepEqual(
    [...files],
    [
      [`/${real}`, 'inside'],
      ['/größe', 'made'],
    ]
  );
  assert.deepEqual([...links], [['/link', real]]);
  for (const path of asked) assert.ok(path.isWellFormed() && !path.includes('caf'), path);

  files.clear();
  links.clear();
  asked.clear();
  const list = names(80, 19);
  const strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const valid = list.flatMap((name) => {
    try {
      return [strict.decode(name)];
    } catch {
      return [];
    }
  });
  assert.ok(valid.length > 9 && valid.length < 71);
  await kernel.writeFile(
    '/tmp/run.sh',
    `for n in ${list.map(quoted).join(' ')}; do printf x > "./$n" && printf '%s\\0' "$n"; done 2> /dev/null`
  );
  const kept = await kernel.run(
    ['bash', '-c', '. /tmp/run.sh > /tmp/kept; ls -A --zero > /tmp/listed'],
    {
      cwd: '/mnt/out',
    }
  );
  assert.equal(kept.stderr, '');
  const shown = valid.map((name) => Buffer.from(name));
  assert.deepEqual([...files.keys()].sort(), valid.map((name) => `/${name}`).sort());
  assert.deepEqual(sorted(split(await kernel.readFile('/tmp/kept'))), sorted(shown));
  assert.deepEqual(sorted(split(await kernel.readFile('/tmp/listed'))), sorted(shown));
  for (const path of asked) assert.ok(path === '/' || valid.includes(path.slice(1)), path);
});
