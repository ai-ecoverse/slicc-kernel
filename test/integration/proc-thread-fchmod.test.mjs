import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);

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

const PY = [
  'import errno, json, os, threading',
  'def fails(step):',
  '    try:',
  '        step()',
  "        return 'ok'",
  '    except OSError as e:',
  '        return errno.errorcode[e.errno]',
  'def mark(name):',
  "    fails(lambda: os.stat('/tmp/mark-' + name))",
  'def row(name, p, want):',
  '    mark(name)',
  '    fd = os.open(p, os.O_RDONLY)',
  '    d = os.dup(fd)',
  '    got = [',
  '        fails(lambda: os.fchmod(fd, want)),',
  '        fails(lambda: os.fchmod(d, want)),',
  "        fails(lambda: os.chmod('/proc/self/fd/%d' % fd, want)),",
  '        oct(os.fstat(fd).st_mode),',
  '        oct(os.stat(p).st_mode),',
  '    ]',
  '    os.close(d)',
  '    os.close(fd)',
  '    return got',
  'def phase(tag):',
  "    for name, mode in (('own', 0o600), ('ro', 0o444)):",
  "        with open('/tmp/%s-%s' % (name, tag), 'w') as f:",
  "            f.write('x')",
  "        os.chmod('/tmp/%s-%s' % (name, tag), mode)",
  '    return [',
  "        row(tag + '-version', '/proc/version', 0o644),",
  "        row(tag + '-comm', '/proc/self/comm', 0o644),",
  "        row(tag + '-own', '/tmp/own-' + tag, 0o640),",
  "        row(tag + '-ro', '/tmp/ro-' + tag, 0o400),",
  "        row(tag + '-root', '/tmp/root', 0o600),",
  '    ]',
  "before = phase('before')",
  "mark('thread')",
  'warm = threading.Thread(target=lambda: None)',
  'warm.start()',
  'warm.join()',
  "after = phase('after')",
  'print(json.dumps([before, after]))',
].join('\n');

const PROC = ['EROFS', 'EROFS', 'EROFS', '0o100444', '0o100444'];
const WANT = [
  PROC,
  PROC,
  ['ok', 'ok', 'ok', '0o100640', '0o100640'],
  ['ok', 'ok', 'ok', '0o100400', '0o100400'],
  ['EPERM', 'EPERM', 'EPERM', '0o100644', '0o100644'],
];

for (const [name, options] of [
  ['the sync host', {}],
  ['the async host', { blocking: 'async' }],
]) {
  test(`a threaded WASIX fchmod of an open /proc file is EROFS, as before the thread, and an ordinary file's still follows its owner, on ${name} (#2564)`, {
    timeout: 180_000,
    skip: options.blocking !== undefined && typeof WebAssembly.Suspending !== 'function',
  }, async (t) => {
    const kernel = await createNodeKernel({ users: 'enforce', ...options });
    t.after(() => kernel.terminate());
    await install(kernel, 'wasix-python');
    await kernel.users.add({ name: 'cone' });
    await kernel.writeFile('/tmp/root', 'x');
    await kernel.chmod('/tmp/root', 0o644);
    await kernel.writeFile('/tmp/fchmod.py', PY);
    let pid;
    const seen = new Map();
    let at = 'start';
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
    const r = await kernel.run(['python3', '/tmp/fchmod.py'], {
      cwd: '/tmp',
      user: 'cone',
      onStarted: (p) => {
        pid = p;
      },
    });
    assert.equal(r.stderr, '');
    assert.equal(r.status, 0);
    const [before, after] = JSON.parse(r.stdout);
    assert.deepEqual(before, WANT);
    assert.deepEqual(after, WANT);
    const ops = (label) => [...(seen.get(label) ?? [])];
    for (const file of ['version', 'comm']) {
      assert.equal(ops(`before-${file}`).includes('fd-chmod'), false, file);
      assert.ok(ops(`after-${file}`).includes('fd-open-vfs'), file);
      assert.ok(ops(`after-${file}`).includes('fd-chmod'), file);
      assert.deepEqual(
        ops(`after-${file}`).filter((op) => op.startsWith('chmod ')),
        [],
        file
      );
    }
    for (const file of ['own', 'ro', 'root'])
      assert.ok(ops(`after-${file}`).includes('fd-chmod'), file);
  });
}
