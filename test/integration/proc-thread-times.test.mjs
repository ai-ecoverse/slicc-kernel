import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';
import { FdTable } from '../../src/kernel/fd-table.ts';
import { WasmProcess } from '../../src/kernel/process.ts';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const NO_JSPI = typeof WebAssembly.Suspending !== 'function';

async function install(kernel, name) {
  const base = fileURLToPath(new URL(`${name}/`, modules));
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(
      `/node_modules/@ai-ecoverse/${name}/${relative(base, file)}`,
      await readFile(file)
    );
  }
}

async function booted(t, options) {
  const kernel = await createNodeKernel({ users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-coreutils', 'wasix-python']) await install(kernel, name);
  await kernel.users.add({ name: 'cone' });
  await kernel.writeFile('/tmp/root', 'x');
  await kernel.chmod('/tmp/root', 0o644);
  return kernel;
}

const PY = [
  'import errno, json, os, subprocess, sys, threading',
  'def fails(step):',
  '    try:',
  '        step()',
  "        return 'ok'",
  '    except OSError as e:',
  '        return errno.errorcode[e.errno]',
  'def mark(name):',
  "    fails(lambda: os.stat('/tmp/mark-' + name))",
  'def row(tag, name, p):',
  "    mark(tag + '-' + name)",
  '    fd = os.open(p, os.O_RDONLY)',
  '    d = os.dup(fd)',
  '    before = os.fstat(fd).st_mtime_ns',
  '    got = [',
  '        fails(lambda: os.fchown(fd, -1, -1)),',
  '        fails(lambda: os.fchown(d, -1, -1)),',
  '        fails(lambda: os.utime(fd, None)),',
  '        fails(lambda: os.utime(d, None)),',
  '        fails(lambda: os.utime(fd, (1, 1))),',
  '    ]',
  '    after = os.fstat(fd).st_mtime_ns',
  "    got.append('kept' if after == before else after)",
  "    if 'touch' in sys.argv and tag == 'after':",
  "        r = subprocess.run(['touch', '-'], stdout=fd, stderr=subprocess.PIPE, text=True)",
  "        got.append(r.stderr.strip().split(': ')[-1] if r.returncode else 'ok')",
  '    os.close(d)',
  '    os.close(fd)',
  '    return got',
  'def phase(tag):',
  "    with open('/tmp/own-' + tag, 'w') as f:",
  "        f.write('x')",
  '    return [',
  "        row(tag, 'version', '/proc/version'),",
  "        row(tag, 'comm', '/proc/self/comm'),",
  "        row(tag, 'own', '/tmp/own-' + tag),",
  "        row(tag, 'root', '/tmp/root'),",
  '    ]',
  "before = phase('before')",
  "mark('thread')",
  'warm = threading.Thread(target=lambda: None)',
  'warm.start()',
  'warm.join()',
  "after = phase('after')",
  'print(json.dumps([before, after]))',
].join('\n');

const PROC = ['EROFS', 'EROFS', 'EROFS', 'EROFS', 'EROFS', 'kept'];
const OWN = ['ok', 'ok', 'ok', 'ok', 'ok', 1_000_000_000];
const ROOT = ['ok', 'ok', 'EACCES', 'EACCES', 'EPERM', 'kept'];

for (const [name, options, child] of [
  ['the sync host', {}, 'glue'],
  ['the async host', { blocking: 'async' }, undefined],
  ['the sync host with kernel-mode Emscripten', { emscripten: 'kernel' }, 'kernel'],
  [
    'the async host with kernel-mode Emscripten',
    { emscripten: 'kernel', blocking: 'async' },
    'kernel',
  ],
]) {
  test(`a threaded WASIX fchown and futimens of an open /proc file are EROFS, as before the thread, while an ordinary file keeps its owner and time rules, on ${name} (#2570)`, {
    timeout: 180_000,
    skip: options.blocking !== undefined && NO_JSPI,
  }, async (t) => {
    const kernel = await booted(t, options);
    await kernel.writeFile('/tmp/times.py', PY);
    let pid;
    let at = 'start';
    const seen = new Map();
    setTestSyscallHook((c) => {
      if (c.pid !== pid) return;
      if (c.op === 'path-request' && c.path?.startsWith('/tmp/mark-')) {
        at = c.path.slice('/tmp/mark-'.length);
        return;
      }
      if (!seen.has(at)) seen.set(at, new Set());
      seen.get(at).add(c.op === 'path-request' ? `${c.request} ${c.path}` : c.op);
    });
    t.after(() => setTestSyscallHook(undefined));
    const r = await kernel.run(['python3', '/tmp/times.py', ...(child ? ['touch'] : [])], {
      cwd: '/tmp',
      user: 'cone',
      onStarted: (p) => {
        pid = p;
      },
    });
    assert.equal(r.stderr, '');
    assert.equal(r.status, 0);
    const [before, after] = JSON.parse(r.stdout);
    const local = (rows) => rows.map((row, i) => (i < 2 ? row.slice(0, 5) : row));
    assert.deepEqual(local(before), local([PROC, PROC, OWN, ROOT]));
    const touched = child
      ? ['Read-only file system', 'Read-only file system', 'ok', 'Permission denied']
      : [];
    assert.deepEqual(
      after,
      [PROC, PROC, OWN, ROOT].map((want, i) => (child ? [...want, touched[i]] : want))
    );
    const ops = (label) => [...(seen.get(label) ?? [])];
    for (const file of ['version', 'comm']) {
      assert.equal(ops(`before-${file}`).includes('fd-utimes'), false, file);
      assert.ok(ops(`after-${file}`).includes('fd-open-vfs'), file);
      assert.ok(ops(`after-${file}`).includes('fd-chown'), file);
      assert.ok(ops(`after-${file}`).includes('fd-utimes'), file);
      assert.deepEqual(
        ops(`after-${file}`).filter((op) => /^(chown|utimes) /.test(op)),
        [],
        file
      );
    }
    for (const file of ['own', 'root']) {
      assert.ok(ops(`after-${file}`).includes('fd-chown'), file);
      assert.ok(ops(`after-${file}`).includes('fd-utimes'), file);
    }
  });
}

test('on a kernel /proc descriptor, a futimens that omits both times succeeds without touching the file system or the times, and every change is EROFS (#2570)', async (t) => {
  const touched = [];
  const record =
    (name) =>
    async (...args) => {
      touched.push([name, ...args.filter((a) => typeof a === 'string')]);
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    };
  const fs = Object.fromEntries(
    ['stat', 'lstat', 'chmod', 'chown', 'utimes', 'mayChange', 'mayWrite'].map((n) => [
      n,
      record(n),
    ])
  );
  const proc = new WasmProcess(7, new FdTable(), {
    fs,
    processes: () => ({ boot: 0, processes: [] }),
  });
  t.after(() => proc.fds.closeAll());
  const opened = await proc.syscall({
    op: 'fd-open-vfs',
    path: '/proc/version',
    flags: 0,
    position: 0,
  });
  assert.equal(opened.ok, true);
  const fd = opened.json;
  const times = async () => (await proc.syscall({ op: 'fd-vfs-stat', fd })).json.times;
  const first = await times();
  const call = async (req) => {
    const r = await proc.syscall({ fd, ...req });
    return r.ok ? 'ok' : r.errno;
  };
  assert.deepEqual(
    [
      await call({ op: 'fd-utimes', atimeMs: null, mtimeMs: null }),
      await call({ op: 'fd-utimes', atimeMs: null, mtimeMs: null, now: true }),
      await call({ op: 'fd-utimes', atimeMs: Date.now(), mtimeMs: Date.now(), now: true }),
      await call({ op: 'fd-utimes', atimeMs: 1000, mtimeMs: null }),
      await call({ op: 'fd-utimes', atimeMs: null, mtimeMs: 1000 }),
      await call({ op: 'fd-chown' }),
      await call({ op: 'fd-chown', uid: 0 }),
      await call({ op: 'fd-chmod', mode: 0o644 }),
    ],
    ['ok', 'ok', 'EROFS', 'EROFS', 'EROFS', 'EROFS', 'EROFS', 'EROFS']
  );
  assert.deepEqual(await times(), first);
  assert.deepEqual(touched, []);
});
