import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { UnlinkedKeeper } from '../../src/fs/unlinked.ts';
import { FdTable } from '../../src/kernel/fd-table.ts';
import { WasmProcess } from '../../src/kernel/process.ts';
import { keepingOpen, VfsNodes } from '../../src/kernel/vfs-file.ts';
import { HeldPaths } from '../../src/mount/mount-fs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { dispatchSyncFs } from '../../src/realm/sync-fs-dispatch.ts';
import { mintSyncFsToken, revokeSyncFsToken } from '../../src/realm/sync-fs-token-registry.ts';
import { HOLD_READ, HOLD_RELOOKUP } from '../../src/realm/sync-fs-wire.ts';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);

async function install(kernel, name) {
  const base = new URL(`${name}/`, modules);
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(
      `/node_modules/@ai-ecoverse/${name}/${relative(fileURLToPath(base), file)}`,
      await readFile(file)
    );
  }
}

for (const ranged of [false, true]) {
  test(`an outstanding ${ranged ? 'ranged' : 'whole-file'} read retains the old inode's bytes after detachment`, async () => {
    const old = new TextEncoder().encode('old version');
    const next = new TextEncoder().encode('replacement');
    const path = '/dir/file';
    const started = Promise.withResolvers();
    const resume = Promise.withResolvers();
    let data = old;
    let inode = 1;
    let reads = 0;
    const read = async () => {
      const captured = data.slice();
      reads++;
      started.resolve();
      await resume.promise;
      return captured;
    };
    const nodes = new VfsNodes({
      stat: async () => ({ ino: inode, dev: 4, size: data.length, ranged }),
      pread: read,
      readFileBuffer: read,
      pwrite: async () => assert.fail('write to the replaced name'),
      truncate: async () => assert.fail('truncate of the replaced name'),
      writeFile: async () => assert.fail('write to the replaced name'),
    });
    const held = nodes.open(path, undefined, false, undefined, inode, 4);
    const reading = held.pread(old.length, 0);
    await started.promise;
    data = next;
    const replacement = nodes.open(path, undefined, false, undefined, ++inode, 4);
    resume.resolve();
    assert.deepEqual(await reading, old);
    assert.deepEqual(await held.pread(next.length, 0), old);
    assert.equal(reads, 1);
    assert.deepEqual(await replacement.pread(next.length, 0), next);
    assert.equal(reads, 2);
  });
}

test('a late-opened node keeps a complete version through a managed directory replacement', async () => {
  const path = '/dir/file';
  const old = Uint8Array.of(97, 98, 99);
  let current = old;
  let reads = 0;
  const nodes = new VfsNodes({
    stat: async () => ({ ino: 1, ranged: false, size: current.length }),
    readFileBuffer: async () => {
      reads++;
      return current.slice();
    },
    writeFile: async () => assert.fail('write through a removed name'),
  });
  nodes.keepsOnDisk = true;
  const held = nodes.open(path, undefined, false, undefined, 1);
  await nodes.unlinking('/dir');
  assert.equal(reads, 0);
  await nodes.unlinking('/dir', true);
  assert.equal(reads, 1);
  current = Uint8Array.of(100, 101, 102, 103);
  nodes.unlinked('/dir');
  assert.deepEqual(await held.pread(8, 0), old);
  assert.deepEqual(await nodes.open(path, undefined, false, undefined, 2).pread(8, 0), current);
});

for (const lookup of ['lstat', 'readdir-stat', 'stat through a symlink']) {
  test(`a delayed hold from ${lookup} cannot detach another reader before its first read`, async (t) => {
    const ranged = lookup === 'readdir-stat';
    const fs = new OpfsFs(memoryRoot(), undefined, undefined, { ranged });
    fs.trackOwners();
    const nodes = new VfsNodes(fs);
    const holds = new HeldPaths();
    const keeper = new UnlinkedKeeper(fs, [holds, nodes], () => '/');
    const changes = keeper.wrap();
    const viaLink = lookup === 'stat through a symlink';
    const path = viaLink ? '/view' : '/dir/b';
    const bytes = new TextEncoder().encode('version two\n');
    await fs.mkdir('/dir');
    await fs.writeFile('/dir/b', 'one\n');
    if (viaLink) await fs.symlink('/dir/b', path);
    await fs.mkdir('/next');
    await fs.writeFile('/payload', bytes);
    await fs.rename('/payload', '/next/b');
    const token = mintSyncFsToken({
      fs,
      cwd: '/',
      replacements: keeper,
      hold: holds.hold.bind(holds),
    });
    t.after(() => revokeSyncFsToken(token));
    const proc = new WasmProcess(7, new FdTable(), { fs, nodes });
    proc.replacements = keeper;
    proc.keptHandle = (handle) => holds.keptFor(handle)?.hidden ?? holds.pathOf(handle);
    proc.handleAccess = (handle) => holds.accessOf(handle);
    proc.handleIdentity = (handle) => holds.heldIdentity(handle);
    t.after(() => proc.exit());
    const ask = (req) => dispatchSyncFs({ token, path, ...req });
    const before = ranged
      ? (await ask({ op: lookup, path: '/dir' })).json.find(([name]) => name === 'b')[1]
      : (await ask({ op: viaLink ? 'stat' : lookup })).json;
    await changes.rm('/dir', { recursive: true });
    await changes.rename('/next', '/dir');
    const after = (await ask({ op: 'stat' })).json;
    assert.notEqual(before.ino, after.ino);
    const hold = ({ ino, gen }, extra = 0) =>
      ask({ op: 'hold', mode: 3 | HOLD_READ | extra, ino, gen });
    const promote = async (handle, ino) => {
      const result = await proc.syscall({
        op: 'fd-open-vfs',
        path,
        flags: 0,
        position: 0,
        handle: handle.handle ?? handle,
        ino,
      });
      assert.equal(result.ok, true, result.message);
      return result.json;
    };
    const current = await hold(after);
    assert.equal(current.ok, true, current.message);
    const fd = await promote(current.json, after.ino);
    if (ranged)
      assert.equal((await proc.syscall({ op: 'fd-vfs-stat', fd })).json.size, bytes.length);
    const delayed = await hold(before);
    if (delayed.ok) await promote(delayed.json, before.ino);
    const read = await proc.syscall({ op: 'fd-read', fd, max: 64 });
    assert.deepEqual(read.bytes, bytes);
    assert.equal(delayed.errno, 'ENOENT');
    assert.deepEqual((await hold(before, HOLD_RELOOKUP)).json, { relookup: true });
    assert.equal(holds.heldIds().length, 1);
    await changes.rm('/dir', { recursive: true });
    assert.equal((await hold(after, HOLD_RELOOKUP)).errno, 'ENOENT');
  });
}

for (const op of ['unlink', 'rename']) {
  test(`a late fd-path notification after a managed ${op} leaves the current reader intact`, async (t) => {
    const fs = new OpfsFs(memoryRoot());
    const nodes = new VfsNodes(fs);
    nodes.keepsOnDisk = true;
    const keeper = new UnlinkedKeeper(fs, [nodes], () => '/');
    const managed = keeper.wrap({
      ...keepingOpen(fs, nodes),
      resolvePath: fs.resolvePath.bind(fs),
    });
    const proc = new WasmProcess(7, new FdTable(), { fs, nodes });
    t.after(() => proc.exit());
    const path = '/file';
    const from = '/next';
    const bytes = new TextEncoder().encode('current\n');
    const open = async (path) => {
      const r = await proc.syscall({ op: 'fd-open-vfs', path, flags: 0, position: 0 });
      assert.equal(r.ok, true, r.message);
      return r.json;
    };
    await fs.writeFile(path, 'old\n');
    const old = await open(path);
    let current;
    if (op === 'unlink') {
      assert.equal((await proc.syscall({ op: 'fd-path-unlinking', path })).ok, true);
      await managed.rm(path);
      await fs.writeFile(path, bytes);
      current = await open(path);
      assert.equal((await proc.syscall({ op: 'fd-path-unlinked', path })).ok, true);
    } else {
      await fs.writeFile(from, bytes);
      current = await open(from);
      await managed.rename(from, path);
      assert.equal((await proc.syscall({ op: 'fd-path-renamed', from, to: path })).ok, true);
    }
    const read = async (fd) => (await proc.syscall({ op: 'fd-read', fd, max: 64 })).bytes;
    assert.equal(new TextDecoder().decode(await read(old)), 'old\n');
    assert.deepEqual(await read(current), bytes);
  });
}

for (const reader of ['wasix-python', 'wasm-bash']) {
  for (const continual of [false, true])
    test(`a plain ${reader} open across ${continual ? 'continual replacement' : 'atomic rename-over'} reads the replacement without ENOENT`, async (t) => {
      const kernel = await createNodeKernel({ users: 'enforce' });
      t.after(() => kernel.terminate());
      await install(kernel, reader);
      const path = '/tmp/current';
      await kernel.writeFile(path, 'old');
      await kernel.writeFile('/tmp/new', 'complete replacement');
      await kernel.writeFile(
        '/node_modules/replacer/package.json',
        JSON.stringify({
          name: 'replacer',
          slicc: { commands: { replacer: { abi: 'js', module: 'main.mjs' } } },
        })
      );
      await kernel.writeFile(
        '/node_modules/replacer/main.mjs',
        "export default async function main(ctx) { await ctx.fs.rename('/tmp/new', '/tmp/current'); return 0; }"
      );
      let holds = 0,
        moved = 0,
        replacement = 'complete replacement';
      setTestSyscallHook(async ({ path: asked, holdMode }) => {
        if (asked !== path || (holdMode & 3) !== 3 || ++holds === 1 || (!continual && moved))
          return;
        if (continual) {
          assert.ok(moved < 20, 'open did not switch to a protected hold');
          replacement = 'replacement-' + moved + 'x'.repeat(moved);
          await kernel.writeFile('/tmp/new', replacement);
        }
        const result = await kernel.run(['replacer'], { cwd: '/' });
        moved++;
        assert.equal(result.status, 0, result.stderr);
      });
      t.after(() => setTestSyscallHook(undefined));
      const argv =
        reader === 'wasix-python'
          ? [
              'python3',
              '-c',
              "with open('/tmp/current') as held, open('/tmp/current') as current: print(held.read(), current.read(), sep='|', end='')",
            ]
          : [
              'bash',
              '-c',
              'exec 3</tmp/current || exit; exec 4</tmp/current || exit; IFS= read -r -u3 old; IFS= read -r -u4 new; printf "%s|%s" "$old" "$new"',
            ];
      const result = await kernel.run(argv, { cwd: '/' });
      assert.ok(holds >= 2, result.stderr);
      if (continual) assert.ok(moved >= 17, `expected persistent replacement, saw ${moved}`);
      assert.deepEqual(
        [result.status, result.stdout, result.stderr],
        [0, `old|${replacement}`, '']
      );
    });
}

for (const reader of ['wasix-python', 'wasm-bash']) {
  test(`a nonexclusive ${reader} append or truncating open racing rename-over writes the current file`, async (t) => {
    const kernel = await createNodeKernel({ users: 'enforce' });
    t.after(() => kernel.terminate());
    await install(kernel, reader);
    const path = '/tmp/target';
    await kernel.writeFile(
      '/node_modules/swap/package.json',
      JSON.stringify({ slicc: { commands: { swap: { abi: 'js', module: 'main.mjs' } } } })
    );
    await kernel.writeFile(
      '/node_modules/swap/main.mjs',
      "export default async ctx => {await ctx.fs.rename('/tmp/incoming','/tmp/target');return 0}"
    );
    t.after(() => setTestSyscallHook(undefined));
    for (const append of [true, false]) {
      await kernel.writeFile(path, 'first');
      await kernel.writeFile('/tmp/incoming', 'second');
      let holds = 0;
      const race = reader === 'wasix-python' ? 1 : 2;
      setTestSyscallHook(async ({ path: asked, holdMode }) => {
        if ((holdMode & 3) !== 3 || asked !== path || ++holds !== race) return;
        const swap = await kernel.run(['swap'], { cwd: '/' });
        assert.equal(swap.status, 0, swap.stderr);
      });
      const argv =
        reader === 'wasix-python'
          ? ['python3', '-c', `with open('/tmp/target','${append ? 'a' : 'w'}') as f: f.write('!')`]
          : [
              'bash',
              '-c',
              `exec 3</tmp/target || exit; printf '!' ${append ? '>>' : '>'} /tmp/target`,
            ];
      const result = await kernel.run(argv, { cwd: '/' });
      assert.ok(holds >= race, result.stderr);
      assert.deepEqual([result.status, result.stderr], [0, '']);
      assert.equal(new TextDecoder().decode(await kernel.readFile(path)), append ? 'second!' : '!');
    }
  });
}

const ROUNDS = 600;
const READERS = 8;

const REPLACER = `export default async function main(ctx) {
  for (let i = 1; i <= ${ROUNDS}; i++) {
    await ctx.fs.mkdir('/root/rd/n');
    await ctx.fs.writeFile('/root/rd/n/a', 'v' + i + '\\n');
    await ctx.fs.writeFile('/root/rd/n/b', 'v' + i + '\\n');
    await ctx.fs.rm('/root/rd/d');
    await ctx.fs.rename('/root/rd/n', '/root/rd/d');
    await ctx.fs.writeFile('/root/rd/round', String(i));
  }
  await ctx.fs.writeFile('/root/rd/stop', '');
  return 0;
}`;

test('in Node, files opened inside a directory that another process keeps removing and replacing read as a full version every time, never empty (#1013)', {
  timeout: 900_000,
}, async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  await kernel.writeFile(
    '/node_modules/rdrm/package.json',
    JSON.stringify({
      name: 'rdrm',
      slicc: { commands: { rdrm: { abi: 'js', module: 'main.mjs' } } },
    })
  );
  await kernel.writeFile('/node_modules/rdrm/main.mjs', REPLACER);
  const script = [
    'mkdir -p /root/rd/d && echo v0 > /root/rd/d/a && echo v0 > /root/rd/d/b && : > /root/rd/err && echo 0 > /root/rd/round',
    'cd /root/rd',
    '(while [ ! -e stop ]; do cat d/a > /dev/null 2>&1; done) &',
    `for r in $(seq ${READERS}); do (while [ ! -e stop ]; do { sleep 0.005; read -r v <&3; rc=$?; case "$v" in v[0-9]*) ;; *) echo "bad [$v] rc=$rc len=\${#v} rest=$(wc -c <&3 2>&1) round=$(cat round 2> /dev/null) fd=$(stat -L -c '%i %s' /dev/fd/3 2>&1) name=$(stat -c '%i %s' d/b 2>&1)" >> err;; esac; } 2> /dev/null 3< d/b; done) & done`,
    'rdrm',
    'echo "replaced $?"',
    'wait',
    'cat err',
  ].join('\n');
  const r = await kernel.run(['bash', '-c', script], { cwd: '/' });
  assert.equal(String(r.stdout), 'replaced 0\n', String(r.stderr));
});

test('in Node, a file whose directory another process removes while bash opens it is not found, rather than opened and read back empty (#1198)', {
  timeout: 300_000,
}, async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  await kernel.writeFile(
    '/node_modules/rdrm/package.json',
    JSON.stringify({
      name: 'rdrm',
      slicc: {
        commands: { rmd: { abi: 'js', module: 'rm.mjs' }, mkd: { abi: 'js', module: 'mk.mjs' } },
      },
    })
  );
  await kernel.writeFile(
    '/node_modules/rdrm/rm.mjs',
    `export default async function main(ctx) {
  await ctx.fs.writeFile('/root/rd/going', '');
  await ctx.fs.rm('/root/rd/d');
  return 0;
}`
  );
  await kernel.writeFile(
    '/node_modules/rdrm/mk.mjs',
    `export default async function main(ctx) {
  await ctx.fs.mkdir('/root/rd/d');
  await ctx.fs.writeFile('/root/rd/d/b', 'v' + ctx.argv[1] + '\\n');
  return 0;
}`
  );
  const script = [
    'mkdir -p /root/rd && cd /root/rd',
    'for i in $(seq 20); do',
    '  mkd $i && rm -f going && read v < d/b',
    '  rmd & until [ -e going ]; do :; done',
    '  { sleep 0; read v <&3 2> err; rc=$?; echo "$i [$v] rc=$rc fd=$(stat -L -c %s /dev/fd/3)"; [ $rc = 0 ] || echo "$i detail err=[$(cat err)] link=$(readlink /proc/self/fd/3) name=$(stat -c \'%i %s\' d/b) round=$(ls -a)"; } 2> /dev/null 3< d/b',
    '  wait',
    'done',
  ].join('\n');
  const r = await kernel.run(['bash', '-c', script], { cwd: '/' });
  const lines = String(r.stdout).split('\n').filter(Boolean);
  const failedRead = new Set(
    lines.map((line) => /^(\d+) detail err=\[[^\]]*read error/.exec(line)?.[1]).filter(Boolean)
  );
  const bad = lines.filter((line) => {
    if (/^(\d+) \[v\1\] rc=0 fd=\d+$/.test(line)) return false;
    const round = /^(\d+) (?:\[\] rc=1 fd=|detail )/.exec(line)?.[1];
    return round === undefined || !failedRead.has(round);
  });
  assert.deepEqual({ status: r.status, bad }, { status: 0, bad: [] }, String(r.stdout));
});
