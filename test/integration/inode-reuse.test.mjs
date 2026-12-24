import assert from 'node:assert/strict';
import { test } from 'node:test';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';
import { sqliteMeta } from '../../src/cloudflare/sqlite-meta.ts';
import { MemoryMeta, openMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { inodeOf } from '../../src/fs/types.ts';
import { sqlStorage } from './cf/sqlite-root-adapter.mjs';
import { install } from './cut-guests.mjs';

const jspi = typeof WebAssembly.Suspending === 'function';

const hosts = [
  ['the default host', {}],
  ["emscripten: 'kernel'", { emscripten: 'kernel' }],
  ["blocking: 'async'", { emscripten: 'kernel', blocking: 'async' }, !jspi],
];

const TOOLS = ['wasm-bash', 'wasm-coreutils', 'wasm-tar'];
const TWICE = 'echo old > part; mv part X; echo x > part; rm part; echo new > part';
const APART = '[ "$(stat -c %i part)" != "$(stat -c %i X)" ] && echo apart; stat -c %h part X';
const TARRED =
  'mkdir ../out; tar cf ../t.tar part X && tar xf ../t.tar -C ../out; echo "tar $?"; cat ../out/X ../out/part';
const MOVED = 'mv part X; echo "mv $?"; cat X; ls';
const SHOWN = 'apart\n1\n1\ntar 0\nold\nnew\nmv 0\nnew\nX\n';

const ok = (stdout) => ({ status: 0, stdout, stderr: '' });

async function booted(t, packages, options = {}) {
  const kernel = await createNodeKernel({ users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  for (const name of packages) await install(kernel, name);
  const sh = (script, cwd = '/') => kernel.run(['bash', '-c', script], { cwd });
  return { kernel, sh };
}

for (const [host, options, skip] of hosts) {
  test(`a file made again under a name a rename left gets a number of its own: mv and cp replace the renamed file, tar keeps both, with ${host}`, {
    skip,
  }, async (t) => {
    const { sh } = await booted(t, TOOLS, options);
    assert.deepEqual(
      await sh(`mkdir -p /a/d; cd /a/d; ${TWICE}; ${APART}; ${TARRED}; ${MOVED}`),
      ok(SHOWN)
    );
    assert.deepEqual(
      await sh(`mkdir -p /b/d; cd /b/d; ${TWICE}; cp part X; echo "cp $?"; cat X`),
      ok('cp 0\nnew\n')
    );
    assert.deepEqual(
      await sh(
        `mkdir /c; cd /c; echo old > part; mv part X; ln -s nowhere part; rm part; echo new > part; ${APART}`
      ),
      ok('apart\n1\n1\n')
    );
  });

  const python = [
    'import os, sys, threading',
    'def make(text):',
    "    fd = os.open('part', os.O_CREAT | os.O_EXCL | os.O_RDWR, 0o644)",
    '    os.write(fd, text)',
    '    return fd',
    'def body():',
    "    os.close(make(b'old'))",
    "    os.rename('part', 'X')",
    "    os.close(make(b'x'))",
    "    os.unlink('part')",
    "    fd = make(b'new')",
    "    kept = os.stat('X').st_ino",
    "    listed = {e.name: e.inode() for e in os.scandir('.')}",
    "    print(len({kept, os.fstat(fd).st_ino}), os.fstat(fd).st_ino == os.stat('part').st_ino == listed['part'], listed['X'] == kept)",
    '    os.close(fd)',
    "    os.rename('part', 'X')",
    "    print(open('X').read(), os.listdir('.'))",
    "if sys.argv[1] == 'thread':",
    '    t = threading.Thread(target=body)',
    '    t.start()',
    '    t.join()',
    'else:',
    '    body()',
  ].join('\n');
  test(`a WASIX program and its thread see two numbers for the renamed and the new file, with ${host}`, {
    skip,
  }, async (t) => {
    const { kernel, sh } = await booted(
      t,
      ['wasm-bash', 'wasm-coreutils', 'wasix-python'],
      options
    );
    for (const who of ['main', 'thread']) {
      assert.deepEqual(await sh(`mkdir /${who}`), ok(''));
      assert.deepEqual(
        await kernel.run(['python3', '-c', python, who], { cwd: `/${who}` }),
        ok("2 True True\nnew ['X']\n")
      );
    }
  });
}

const PROGRAM = `export default async function main(ctx) {
  const { fs } = ctx;
  await fs.writeFile('part', 'old');
  await fs.rename('part', 'X');
  await fs.writeFile('part', 'x');
  await fs.unlink('part');
  await fs.writeFile('part', 'new');
  const [kept, made] = [(await fs.stat('X')).ino, (await fs.stat('part')).ino];
  await fs.rename('part', 'X');
  const text = new TextDecoder().decode(await fs.readFile('X'));
  await ctx.write(1, (Number.isInteger(made) && kept !== made) + ' ' + text + '\\n');
  return 0;
}`;

for (const [host, options] of hosts.slice(0, 2))
  test(`a JS program sees two numbers for the renamed and the new file, with ${host}`, async (t) => {
    const { kernel } = await booted(t, [], options);
    await kernel.writeFile(
      '/node_modules/twice/package.json',
      JSON.stringify({
        name: 'twice',
        slicc: { commands: { twice: { abi: 'js', module: 'main.mjs' } } },
      })
    );
    await kernel.writeFile('/node_modules/twice/main.mjs', PROGRAM);
    assert.deepEqual(await kernel.run(['twice'], { cwd: '/tmp' }), ok('true new\n'));
  });

test('after a new start the renamed file keeps its number and the next file under its old name gets another, also when the folder was removed and made again', async (t) => {
  const root = memoryRoot();
  const meta = new MemoryMeta();
  const first = await booted(t, TOOLS, { root, meta });
  const began = await first.sh(
    'mkdir -p /w/e/d /w/kept; cd /w/e/d; echo old > part; stat -c %i part; mv part ../../kept/X; cd /w; rm -r e; stat -c %i kept/X'
  );
  const [number, kept] = began.stdout.split('\n');
  assert.deepEqual([began.status, began.stderr, kept], [0, '', number]);
  await first.kernel.terminate();
  const { sh } = await booted(t, [], { root, meta });
  assert.deepEqual(
    await sh(
      `cd /w; stat -c %i kept/X; mkdir -p e/d; echo new > e/d/part; mv e/d/part kept; cd kept; ${APART}; ${TARRED}; ${MOVED}`
    ),
    ok(`${number}\n${SHOWN}`)
  );
});

const saved = [
  [
    'a file and the one renamed away from its name',
    async (fs) => {
      await fs.writeFile('/s/d/X', 'old\n');
      await fs.writeFile('/s/d/part', 'new\n');
      return [{ path: '/s/d/X', ino: inodeOf('/s/d/part') }];
    },
  ],
  [
    'two files that were both renamed away from one name',
    async (fs) => {
      await fs.writeFile('/s/d/X', 'old\n');
      await fs.writeFile('/s/d/part', 'new\n');
      return ['X', 'part'].map((name) => ({ path: `/s/d/${name}`, ino: inodeOf('/s/d/tmp') }));
    },
  ],
  [
    'a renamed file whose old name is free, and the file is made after the start',
    async (fs) => {
      await fs.writeFile('/s/d/X', 'old\n');
      return [{ path: '/s/d/X', ino: inodeOf('/s/d/part') }];
    },
    'echo new > part; ',
  ],
];

for (const [what, seed, make = ''] of saved)
  test(`saved metadata in which two files share a number is put right at the next start: ${what}`, async (t) => {
    const root = memoryRoot();
    const meta = new MemoryMeta();
    const before = await booted(t, TOOLS, { root, meta });
    await before.kernel.terminate();
    const fs = new OpfsFs(root, meta);
    await fs.mkdir('/s/d', { recursive: true });
    for (const row of await seed(fs)) await meta.update(row.path, (now) => ({ ...now, ...row }));
    const { sh } = await booted(t, [], { root, meta });
    assert.deepEqual(await sh(`${make}${APART}; ${TARRED}; ${MOVED}`, '/s/d'), ok(SHOWN));
  });

const stores = [
  [
    'memory',
    () => {
      const meta = new MemoryMeta();
      return async () => meta;
    },
  ],
  [
    'IndexedDB',
    (t) => {
      const factory = new IDBFactory();
      return async () => {
        const meta = await openMeta('inodes', factory);
        t.after(() => meta.close());
        return meta;
      };
    },
  ],
  [
    'SQLite',
    (t) => {
      const sql = sqlStorage();
      t.after(() => sql.close());
      return async () => sqliteMeta(sql);
    },
  ],
];

const carried = async (fs) => {
  await fs.mkdir('/keep');
  await fs.mkdir('/d/in', { recursive: true });
  await fs.writeFile('/d/in/f', 'old');
  await fs.rename('/d/in/f', '/keep/f');
};

const PRIVATE = { uid: 0, gid: 0, mode: 0o600 };

const lost = async (root, fs) => {
  const d = await root.getDirectoryHandle('d');
  await (await d.getDirectoryHandle('in')).removeEntry('f');
  fs.refresh(['/']);
};

const ways = [
  [
    'removed and made again',
    async (fs) => {
      await carried(fs);
      await fs.writeFile('/d/in/f', 'x');
      await fs.rm('/d/in/f');
      await fs.writeFile('/d/in/f', 'new');
    },
  ],
  [
    'removed, then made with an exclusive create',
    async (fs) => {
      await carried(fs);
      await fs.writeFile('/d/in/f', 'x');
      await fs.rm('/d/in/f');
      await fs.createExclusive('/d/in/f');
    },
  ],
  [
    'removed, then made as a symlink',
    async (fs) => {
      await carried(fs);
      await fs.writeFile('/d/in/f', 'x');
      await fs.rm('/d/in/f');
      await fs.symlink('/keep', '/d/in/f');
    },
  ],
  [
    'in a folder that replaced the one removed',
    async (fs) => {
      await carried(fs);
      await fs.rm('/d/in', { recursive: true });
      await fs.mkdir('/next');
      await fs.writeFile('/next/f', 'new');
      await fs.rename('/next', '/d/in');
    },
  ],
  [
    'in a folder that replaced the one renamed away',
    async (fs) => {
      await carried(fs);
      await fs.rename('/d', '/moved');
      await fs.mkdir('/next/in', { recursive: true });
      await fs.writeFile('/next/in/f', 'new');
      await fs.rename('/next', '/d');
    },
  ],
  [
    'made by a writer outside the kernel in a folder that was removed',
    async (fs, root) => {
      await carried(fs);
      await fs.rm('/d', { recursive: true });
      const d = await root.getDirectoryHandle('d', { create: true });
      const inside = await d.getDirectoryHandle('in', { create: true });
      await inside.getFileHandle('f', { create: true });
      fs.refresh(['/']);
    },
  ],
  [
    'removed outside the kernel, then made with an exclusive create',
    async (fs, root) => {
      await carried(fs);
      await fs.writeFile('/d/in/f', 'x', PRIVATE);
      await lost(root, fs);
      await fs.createExclusive('/d/in/f');
    },
  ],
  [
    'removed outside the kernel, and made again after a new start',
    async (fs, root, start) => {
      await carried(fs);
      await fs.writeFile('/d/in/f', 'x', PRIVATE);
      await lost(root, fs);
      const next = await start();
      await next.writeFile('/d/in/f', 'new');
      return next;
    },
  ],
];

for (const [store, opened] of stores)
  for (const [way, act] of ways)
    test(`${store} metadata: the renamed file keeps its number to itself when its old name is ${way}, before and after a new start`, async (t) => {
      const open = opened(t);
      const root = memoryRoot();
      let last;
      const start = async () => {
        await last?.flushing.dir;
        last = new OpfsFs(root, await open());
        await last.reconcile();
        return last;
      };
      const first = await start();
      const fs = (await act(first, root, start)) ?? first;
      const numbers = async (at) => {
        const listed = new Map((await at.readdirStat('/d/in')).map(([name, st]) => [name, st.ino]));
        const [old, made] = [await at.lstat('/keep/f'), await at.lstat('/d/in/f')];
        assert.notEqual(old.ino, made.ino);
        assert.equal(listed.get('f'), made.ino);
        return [old.ino, made.ino];
      };
      const before = await numbers(fs);
      const again = await start();
      assert.deepEqual(await numbers(again), before);
      await again.rename('/keep/f', '/d/in/f');
      assert.equal((await again.stat('/d/in/f')).ino, before[0]);
      await again.rm('/d/in/f');
      await again.writeFile('/d/in/f', 'later');
      await again.writeFile('/keep/f', 'later');
      await numbers(again);
      await again.flushing.dir;
    });

test('saved metadata in which two files share a number is put right in a tab that starts while another one runs, and both tabs then see the same two numbers', async (t) => {
  const root = memoryRoot();
  const factory = new IDBFactory();
  const name = crypto.randomUUID();
  const tab = async () => {
    const meta = await openMeta(name, factory);
    t.after(() => meta.close());
    return [new OpfsFs(root, meta, name, { locks: null }), meta];
  };
  const [older, meta] = await tab();
  await older.writeFile('/X', 'old');
  await older.writeFile('/part', 'new');
  await older.writeFile('/a', '1');
  await older.writeFile('/b', '2');
  for (const [path, from] of [
    ['/X', '/part'],
    ['/a', '/tmp'],
    ['/b', '/tmp'],
  ])
    await meta.update(path, (now) => ({ ...now, path, ino: inodeOf(from) }));
  const numbers = (fs) =>
    Promise.all(['/X', '/part', '/a', '/b'].map(async (path) => (await fs.stat(path)).ino));
  assert.equal(new Set(await numbers(older)).size, 2);
  const [newer, fresh] = await tab();
  await new Promise((resolve) =>
    newer.peers().watch(() => {
      void newer
        .peers()
        .joined()
        .then((joined) => joined && resolve());
    })
  );
  await fresh.update('/gone', () => ({ path: '/gone', mode: 0o600 }));
  await newer.reconcile();
  assert.ok((await fresh.get(['/gone']))[0], 'a start next to another tab removes no rows');
  const seen = await numbers(newer);
  assert.equal(new Set(seen).size, 4);
  assert.deepEqual([seen[0], seen[2]], [inodeOf('/part'), inodeOf('/tmp')]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(await numbers(older), seen);
  await older.flushing.dir;
});

test('a rename whose saved row another tab removes on the way does not take the number a third file has', async () => {
  const root = memoryRoot();
  const meta = new MemoryMeta();
  const seed = new OpfsFs(root, meta);
  await seed.writeFile('/X', 'old');
  await seed.writeFile('/made', 'new');
  await seed.rename('/made', '/part');
  await meta.update('/X', (now) => ({ ...now, path: '/X', ino: inodeOf('/part') }));
  const fs = new OpfsFs(root, meta);
  await fs.reconcile();
  const move = meta.move.bind(meta);
  meta.move = async (from, ...rest) => {
    await meta.remove([from]);
    return move(from, ...rest);
  };
  await fs.rename('/part', '/Y');
  meta.move = move;
  assert.notEqual((await fs.stat('/Y')).ino, (await fs.stat('/X')).ino);
});

test('a symlink made at a free name whose number a file in saved metadata has gets a number of its own', async () => {
  const root = memoryRoot();
  const meta = new MemoryMeta();
  await new OpfsFs(root, meta).writeFile('/X', 'old');
  await meta.update('/X', (now) => ({ ...now, path: '/X', ino: inodeOf('/part') }));
  const fs = new OpfsFs(root, meta);
  await fs.reconcile();
  await fs.symlink('X', '/part');
  assert.notEqual((await fs.lstat('/part')).ino, (await fs.stat('/X')).ino);
  await fs.rm('/part');
  await fs.writeFile('/part', 'new');
  assert.notEqual((await fs.stat('/part')).ino, (await fs.stat('/X')).ino);
});

test('two files that share a number in saved metadata stay readable while the metadata has no room, and get two numbers once it has', async () => {
  const root = memoryRoot();
  const meta = new MemoryMeta();
  const seed = new OpfsFs(root, meta);
  for (const name of ['/X', '/part', '/a', '/b']) await seed.writeFile(name, name);
  const share = (path, from) => meta.update(path, (now) => ({ ...now, path, ino: inodeOf(from) }));
  await share('/X', '/part');
  await share('/a', '/tmp');
  await share('/b', '/tmp');
  const update = meta.update.bind(meta);
  meta.update = async () => {
    throw new DOMException('no space', 'QuotaExceededError');
  };
  const numbers = async (fs) => {
    const listed = await fs.readdirStat('/');
    return new Set(listed.map(([, st]) => st.ino)).size;
  };
  const fs = new OpfsFs(root, meta);
  await fs.reconcile();
  assert.equal(await numbers(fs), 2);
  assert.equal(await fs.readFile('/part'), '/part');
  meta.update = update;
  assert.equal(await numbers(fs), 3);
  const again = new OpfsFs(root, meta);
  await again.reconcile();
  assert.equal(await numbers(again), 4);
});
