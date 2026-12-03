import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { inProcessMount } from '../../dist/driver.js';
import { createNodeKernel } from '../../dist/node.js';

for (const emscripten of ['glue', 'kernel'])
  test(`Emscripten mkdir carries the checked parent and propagates a stale child refusal (${emscripten})`, async (t) => {
    const k = await createNodeKernel({ emscripten, users: 'enforce' });
    t.after(() => k.terminate());
    const fixture = new URL('fixtures/fdtail/', import.meta.url);
    for (const f of ['package.json', 'bin/fdtail', 'bin/fdtail.wasm'])
      await k.writeFile('/node_modules/fdtail/' + f, await readFile(new URL(f, fixture)));
    const nodes = new Map([['/', { kind: 'directory', ino: 31, mode: 0o755, size: 0, mtime: 0 }]]),
      calls = [];
    const handlers = {
      getattr: async (p) => {
        if (!nodes.has(p)) throw Object.assign(Error(p), { code: 'ENOENT' });
        return nodes.get(p);
      },
      readdir: async (p) =>
        p === '/' && nodes.has('/parent') ? [{ name: 'parent', kind: 'directory' }] : [],
      mkdir: async (p, owner, id) => {
        calls.push([p, id]);
        if (p !== '/parent' || id !== 31) throw Object.assign(Error(p), { code: 'ESTALE' });
        nodes.set(p, { ...nodes.get('/'), ...owner, ino: 32 });
      },
    };
    await k.writeFile('/mnt/checked/.keep', '');
    await k.mount(
      inProcessMount(
        { type: 'checked', source: 'none', target: '/mnt/checked' },
        { handlers, capabilities: { checkedMkdir: true, owners: true, attrTtl: 0 } }
      )
    );
    const run = await k.run(['fdtail', 'children'], { cwd: '/mnt/checked' });
    assert.deepEqual(calls, [
      ['/parent', 31],
      ['/parent/dir', 32],
    ]);
    assert.equal(run.status, 1, run.stderr);
    assert.deepEqual([...nodes.keys()], ['/', '/parent']);
  });
