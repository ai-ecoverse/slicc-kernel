import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { parentMissOperation } from './notice-parent-probe.mjs';

for (const [op, cross] of [
  ['link', false],
  ['rename', false],
  ['link', true],
]) {
  test(`the OPFS destination parent of os.${op} is rechecked while its negative cache entry is still fresh (#1786)${cross ? ' across mounts' : ''}`, async (t) => {
    const root = memoryRoot(),
      peer = new OpfsFs(root);
    const kernel = await createNodeKernel({ root, users: 'enforce' });
    t.after(() => kernel.terminate());
    const base = fileURLToPath(
      new URL('../../node_modules/@ai-ecoverse/wasix-python/', import.meta.url)
    );
    for (const e of await readdir(base, { recursive: true, withFileTypes: true })) {
      if (!e.isFile() || e.name.endsWith('.a')) continue;
      const f = join(e.parentPath, e.name);
      await kernel.writeFile(
        '/node_modules/@ai-ecoverse/wasix-python/' + relative(base, f),
        await readFile(f)
      );
    }
    await kernel.writeFile('/work/src', 'kept\n');
    if (cross) {
      await peer.mkdir('/mnt/source', { recursive: true });
      await kernel.mount({ type: 'tmpfs', source: 'tmpfs', target: '/mnt/source' });
      await kernel.writeFile('/mnt/source/file', 'kept\n');
    }
    let pid,
      made = false;
    t.mock.method(performance, 'now', () => 1234);
    setTestSyscallHook(async (c) => {
      if (made || c.pid !== pid || c.op !== 'fd-chmod') return;
      made = true;
      await peer.mkdir('/work/parent');
    });
    t.after(() => setTestSyscallHook(undefined));
    const lines = [
      'import os,errno',
      cross ? "src='/mnt/source/file'" : "src='src'",
      "parent='parent'",
      "fd=os.open('.',os.O_RDONLY|os.O_DIRECTORY)",
      'os.stat(src)',
      'try: os.lstat(parent)',
      'except FileNotFoundError: pass',
      "else: raise AssertionError('parent exists')",
      'os.fchmod(fd,0o755)',
      ...parentMissOperation(op),
    ];
    const result = await kernel.run(['python3', '-c', lines.join('\n')], {
      cwd: '/work',
      onStarted: (n) => {
        pid = n;
      },
    });
    assert.equal(made, true);
    assert.deepEqual(result, {
      status: 0,
      stdout:
        op === 'rename'
          ? 'result ENOENT ok\n'
          : cross
            ? 'result ENOENT EXDEV\n'
            : 'result ENOENT EPERM\n',
      stderr: '',
    });
    const renamed = op === 'rename';
    assert.equal(await peer.readFile(renamed ? '/work/parent/leaf' : '/work/src'), 'kept\n');
    assert.equal(await peer.exists(renamed ? '/work/src' : '/work/parent/leaf'), false);
  });
}
