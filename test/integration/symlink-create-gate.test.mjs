import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inProcessMount } from '../../dist/driver.js';
import { createNodeKernel } from '../../dist/node.js';
import { sqliteMeta } from '../../src/cloudflare/sqlite-meta.ts';
import { sqliteRoot } from '../../src/cloudflare/sqlite-root.ts';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { sqlStorage } from './cf/sqlite-root-adapter.mjs';

for (const users of ['enforce', 'report'])
  test(`legacy symlink creation permits a shared immediate parent but distinguishes a shared ancestor (users: ${users})`, async (t) => {
    const kernel = await createNodeKernel({ users });
    t.after(() => kernel.terminate());
    await kernel.writeFile('/mnt/v/.keep', '');
    await kernel.writeFile(
      '/node_modules/link-op/package.json',
      JSON.stringify({ slicc: { commands: { 'link-op': { abi: 'js', module: 'main.mjs' } } } })
    );
    await kernel.writeFile(
      '/node_modules/link-op/main.mjs',
      "export default async ctx=>{try{await ctx.fs.symlink('../target',ctx.argv[1]);await ctx.write(1,'ok');}catch(e){await ctx.write(1,e.code);}}"
    );
    const nodes = new Map([
        ['/', { kind: 'directory', ino: 1, mode: 0o777, size: 0, mtime: 0 }],
        ['/d', { kind: 'directory', ino: 2, mode: 0o755, size: 0, mtime: 0 }],
      ]),
      calls = [];
    const handlers = {
      getattr: async (p) => {
        if (!nodes.has(p)) throw Object.assign(Error(p), { code: 'ENOENT' });
        return nodes.get(p);
      },
      symlink: async (target, p, owner, id) => {
        assert.equal(id, undefined);
        calls.push([p, target]);
        nodes.set(p, {
          kind: 'symlink',
          ino: 2 + calls.length,
          mode: 0o777,
          size: target.length,
          mtime: 0,
        });
      },
    };
    await kernel.mount(
      inProcessMount(
        { type: 'plain', source: 'none', target: '/mnt/v' },
        { handlers, capabilities: { symlinks: true, checkedCreate: true, attrTtl: 0 } }
      )
    );
    for (const [p, want] of [
      ['/link', 'ok'],
      ['/d/link', users === 'enforce' ? 'EACCES' : 'ok'],
    ]) {
      const r = await kernel.run(['link-op', '/mnt/v' + p], { cwd: '/' });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, want);
    }
    assert.deepEqual(
      calls,
      users === 'report'
        ? [
            ['/link', '../target'],
            ['/d/link', '../target'],
          ]
        : [['/link', '../target']]
    );
  });

for (const backend of ['memory', 'SQLite'])
  test(`${backend} uses the same create gate for symlinks, exclusive files and directories`, async (t) => {
    const sql = backend === 'SQLite' ? sqlStorage() : undefined;
    if (sql) t.after(() => sql.close());
    const root = sql ? sqliteRoot(sql) : memoryRoot(),
      meta = sql ? sqliteMeta(sql) : new MemoryMeta();
    const names = [];
    const locks = {
      request: async (name, op) => {
        names.push(name);
        return op();
      },
      query: async () => ({}),
    };
    const fs = new OpfsFs(root, meta, undefined, { locks }),
      peer = new OpfsFs(root, meta, undefined, { locks });
    await fs.mkdir('/parent');
    const at = '/parent/entry';
    const link = () => fs.symlink('../missing', at),
      files = [() => peer.createExclusive(at), () => peer.mkdir(at)];
    names.length = 0;
    await link();
    const key = [...names];
    assert.ok(key.length);
    await fs.rm(at);
    for (const create of files) {
      names.length = 0;
      await create();
      assert.deepEqual(names, key);
      await peer.rm(at);
      for (const ops of [
        [link, create],
        [create, link],
      ]) {
        const results = await Promise.allSettled(ops.map((f) => f()));
        assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
        assert.equal(results.find((r) => r.status === 'rejected').reason.code, 'EEXIST');
        const linked = ops[results.findIndex((r) => r.status === 'fulfilled')] === link;
        const st = await fs.linkEntryStat(at, false);
        assert.equal(st.isSymbolicLink, linked);
        if (linked) assert.equal(await fs.readlink(at), '../missing');
        await fs.rm(at);
      }
    }
  });
