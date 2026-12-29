import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { inProcessMount } from '../../dist/driver.js';
import { attachKernel, createNodeKernel, memoryRoot } from '../../dist/node.js';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { serveFilesystem } from '../../src/mount/driver.ts';
import { FSA_CAPABILITIES, removableMedium } from '../../src/mount/fsa.ts';
import { MountTable } from '../../src/mount/mount-fs.ts';
import { diskFolder } from './disk-folder.mjs';
import { HOSTS, install, program } from './packages.mjs';

const TIMEOUT = { timeout: 170_000 };
const MOUNT = '/mnt/kb';

async function picked(t, { disk = diskFolder(), packages = [], ...options } = {}) {
  const kernel = await createNodeKernel({ root: memoryRoot(), ...options });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasm-bash', 'wasm-coreutils', ...packages);
  await kernel.writeFile(`${MOUNT}/.keep`, '');
  const medium = removableMedium(() => {});
  medium.insert(disk.handle);
  await kernel.mount(
    inProcessMount(
      { type: 'picked', source: 'none', target: MOUNT },
      { capabilities: FSA_CAPABILITIES, handlers: medium.handlers }
    )
  );
  const sh = async (script) => {
    const { stdout, stderr } = await kernel.run(['bash', '-c', script], { cwd: MOUNT });
    return `${stdout}${stderr}`.split('\n').filter(Boolean);
  };
  return { kernel, disk, sh };
}

const HERE = '[ -e topic ] && echo here || echo gone';

const GONE = [
  ['rmdir', `mkdir Topic; ${HERE}`, `rmdir Topic; ${HERE}`, {}],
  [
    'rmdir of an accented name',
    'mkdir É; [ -e é ] && echo here',
    'rmdir É; [ -e é ] || echo gone',
    {},
  ],
  ['mv', `mkdir Topic; ${HERE}`, `mv Topic Other; ${HERE}`, { Other: {} }],
  [
    'rm -r of the folder above',
    'mkdir -p Topic/In/Deep; [ -e topic/in/deep ] && echo here',
    'rm -r Topic; [ -e topic/in/deep ] || [ -e topic/in ] || [ -e topic ] || echo gone',
    {},
  ],
  ['rm of a file', 'echo x > Topic; [ -f topic ] && echo here', `rm Topic; ${HERE}`, {}],
];

for (const { name, options, skip } of HOSTS) {
  test(`in a picked folder on a disk that ignores case, a name that is gone is gone in every spelling (${name}, #3014)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const { disk, sh } = await picked(t, options);
    for (const [how, before, after, left] of GONE) {
      for (const [where, ran] of [
        ['one shell', () => sh(`${before}; ${after}`)],
        ['two shells', async () => [...(await sh(before)), ...(await sh(after))]],
      ]) {
        assert.deepEqual(await ran(), ['here', 'gone'], `${how}, ${where}`);
        assert.deepEqual(disk.tree(), left, how);
        assert.deepEqual(await sh('mkdir topic && ls -d t*; rm -rf topic Other'), ['topic'], how);
      }
    }
  });

  test(`in a picked folder on a disk that ignores case, a folder can change only the case of its name (${name}, #3014)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const { disk, sh } = await picked(t, options);
    const files = { f: 'x\n', sub: { g: 'y\n' } };
    const fill = 'mkdir -p Topic/sub; echo x > Topic/f; echo y > Topic/sub/g';
    for (const look of ['', `; ${HERE}`]) {
      assert.deepEqual(await sh(`${fill}${look}`), look ? ['here'] : []);
      assert.deepEqual(await sh('mv -T Topic topic; ls; cat topic/f Topic/sub/g'), [
        'topic',
        'x',
        'y',
      ]);
      assert.deepEqual(disk.tree(), { topic: files });
      assert.deepEqual(await sh(`rm -r topic; ${HERE}; [ -e Topic ] || echo gone`), [
        'gone',
        'gone',
      ]);
    }
    assert.deepEqual(await sh(`${fill}; mv Topic topic`), [
      "mv: cannot move 'Topic' to a subdirectory of itself, 'topic/Topic'",
    ]);
    assert.deepEqual(disk.tree(), { Topic: files });
    const byHand =
      'mkdir aside; mv topic/f topic/sub aside; rmdir Topic; mkdir topic; mv aside/* topic; rmdir aside; ls';
    assert.deepEqual(await sh(`${HERE}; ${byHand}`), ['here', 'topic']);
    assert.deepEqual(disk.tree(), { topic: files });
    assert.deepEqual(await sh('rm -r topic; echo z > A.md; cat a.md; mv A.md a.md; ls; cat A.md'), [
      'z',
      'a.md',
      'z',
    ]);
  });
}

test(
  'a new folder in a picked folder has no times from the one that was there under another spelling (#3014)',
  TIMEOUT,
  async (t) => {
    const { sh } = await picked(t);
    const age = '[[ $(stat -c %y topic) == 2001* ]] && echo old || echo new';
    const touched = 'mkdir Topic; touch -d 2001-02-03 topic';
    assert.deepEqual(await sh(`${touched}; ${age}`), ['old']);
    assert.deepEqual(await sh(`rmdir Topic; mkdir Topic; ${age}`), ['new']);
    assert.deepEqual(await sh(`rmdir Topic; ${touched}; mv Topic Old; mkdir Topic; ${age}`), [
      'new',
    ]);
  }
);

const watchPython = (pause) => `import os, sys, threading, time
def watch():
    name = sys.argv[1]
    os.listdir(os.path.dirname(name) or '.')
    print(os.path.exists(name), flush=True)
    end = time.monotonic() + 5
    while os.path.exists(name) and time.monotonic() < end: ${pause ? 'time.sleep(0.01)' : 'pass'}
    print(os.path.exists(name))
if sys.argv[2:]:
    t = threading.Thread(target=watch); t.start(); t.join()
else: watch()`;

const watchShell = (pause) => `there() { [ -e $1 ] && echo True || echo False; }
ls $(dirname $1) > /dev/null; there $1; SECONDS=0
while [ -e $1 ] && [ $SECONDS -lt 5 ]; do ${pause ? 'sleep 0.05' : ':'}; done
there $1`;

const WATCH_JS = `export default async (ctx) => {
  const { fs } = ctx.argv[2] === 'sync' ? ctx.sync : ctx;
  const there = async () => { try { await fs.stat(ctx.argv[1]); return 'True'; } catch { return 'False'; } };
  await ctx.write(1, (await there()) + '\\n');
  const end = Date.now() + 5000;
  while ((await there()) === 'True' && Date.now() < end) await new Promise((ready) => setTimeout(ready, 10));
  await ctx.write(1, (await there()) + '\\n');
};`;

for (const { name, options, js, skip } of HOSTS)
  test(`a program that has seen another spelling of a name sees it go when somebody else removes it (${name}, #3014)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const { kernel, disk, sh } = await picked(t, { ...options, packages: ['wasix-python'] });
    if (js) await program(kernel, 'watch', WATCH_JS);
    const client = await attachKernel(await kernel.connect());
    const watchers = (name) => [
      ['bash', '-c', watchShell(!js), 'bash', name],
      ['python3', '-c', watchPython(!js), name],
      ['python3', '-c', watchPython(!js), name, 'thread'],
      ...(js
        ? [
            ['watch', name],
            ['watch', name, 'sync'],
          ]
        : []),
    ];
    const at = (path) => `${MOUNT}/${path}`;
    for (const [gone, other, make] of [
      ['Topic', 'topic', () => client.fs.mkdir(at('Topic'))],
      ['Topic', 'topic', () => client.fs.writeFile(at('Topic'), 'x')],
      ['Topic/In', 'topic/In', () => client.fs.mkdir(at('Topic/In'), { recursive: true })],
    ])
      for (const argv of watchers(other)) {
        const label = argv.filter((arg) => !arg.includes('\n')).join(' ');
        await make();
        const seen = Promise.withResolvers();
        const running = kernel.run(argv, { cwd: MOUNT, onStdout: () => seen.resolve() });
        await Promise.race([seen.promise, running]);
        await client.fs.rm(at(gone));
        await assert.rejects(client.fs.stat(at(other)), { code: 'ENOENT' });
        const { status, stdout, stderr } = await running;
        assert.deepEqual([status, stdout, stderr], [0, 'True\nFalse\n', ''], label);
        assert.deepEqual(disk.tree(), gone === 'Topic' ? {} : { Topic: {} }, label);
        await sh('mkdir topic; rmdir topic');
      }
  });

test(
  'a folder that another tab removes from a picked folder goes in every spelling within three seconds (#3014)',
  TIMEOUT,
  async (t) => {
    const { disk, sh } = await picked(t);
    const look = 'for n in Topic topic Topic/In topic/in; do [ -e $n ] && echo $n; done';
    assert.deepEqual(await sh(`mkdir -p Topic/In; ${look}`), [
      'Topic',
      'topic',
      'Topic/In',
      'topic/in',
    ]);
    await disk.handle.removeEntry('Topic', { recursive: true });
    await sleep(3000);
    assert.deepEqual(await sh(`${look}; mkdir topic && ls`), ['topic']);
  }
);

test(
  'on a disk that keeps case apart, Topic and topic stay two folders (#3014)',
  TIMEOUT,
  async (t) => {
    const disk = diskFolder({ ignoresCase: false });
    const { sh } = await picked(t, { disk });
    assert.deepEqual(
      await sh(`mkdir Topic; ${HERE}; mkdir topic; echo 1 > Topic/f; echo 2 > topic/f`),
      ['gone']
    );
    assert.deepEqual(disk.tree(), { Topic: { f: '1\n' }, topic: { f: '2\n' } });
    assert.deepEqual(
      await sh('mv -T Topic topic; cat Topic/f topic/f'),
      ["mv: cannot overwrite 'topic': Directory not empty", '1', '2'].sort(
        (a, b) => a.length - b.length
      )
    );
    assert.deepEqual(
      await sh(`rm -r Topic; ls; cat topic/f; mv topic Topic; ${HERE}; cat Topic/f`),
      ['topic', '2', 'gone', '2']
    );
    assert.deepEqual(await sh('mkdir -p topic/In; mv Topic topic; ls . topic; cat topic/Topic/f'), [
      '.:',
      'topic',
      'topic:',
      'In',
      'Topic',
      '2',
    ]);
  }
);

for (const ignoresCase of [true, false])
  test(
    `looking at names in a picked folder costs one call to the disk per lookup and second (ignoresCase: ${ignoresCase}, #3014)`,
    TIMEOUT,
    async (t) => {
      const disk = diskFolder({ ignoresCase });
      const fs = new OpfsFs(disk.handle, undefined, undefined, { onDisk: true });
      await fs.mkdir('/Topic');
      await fs.mkdir('/Topic/In');
      if (!ignoresCase) await fs.mkdir('/topic');
      const cost = async (path) => {
        disk.forgetCalls();
        await fs.stat(path);
        return Object.values(disk.calls).reduce((sum, n) => sum + n, 0);
      };
      await fs.stat('/Topic/In');
      await fs.stat('/topic');
      for (const path of ['/Topic', '/topic', '/Topic/In']) assert.equal(await cost(path), 0, path);
      await sleep(1100);
      for (const path of ['/Topic', '/topic', '/Topic/In']) assert.equal(await cost(path), 1, path);
    }
  );

test(
  'a lookup under another spelling that is running when the folder goes is not remembered (#3014)',
  TIMEOUT,
  async () => {
    const disk = diskFolder();
    const fs = new OpfsFs(disk.handle, undefined, undefined, { onDisk: true });
    await fs.mkdir('/Topic');
    const asked = Promise.withResolvers();
    const answered = Promise.withResolvers();
    const { getDirectoryHandle } = disk.handle;
    disk.handle.getDirectoryHandle = async function (name, options) {
      const found = await getDirectoryHandle.call(this, name, options);
      if (name === 'topic') {
        asked.resolve();
        await answered.promise;
      }
      return found;
    };
    const looking = fs.stat('/topic');
    await asked.promise;
    await fs.rm('/Topic');
    answered.resolve();
    await looking;
    await assert.rejects(fs.stat('/topic'), { code: 'ENOENT' });
  }
);

const inMedium = (disk) => {
  const medium = removableMedium(() => {});
  medium.insert(disk.handle);
  return medium.handlers;
};

test(
  'nobody finds a folder missing while only the case of its name changes (#3014)',
  TIMEOUT,
  async () => {
    const disk = diskFolder();
    const fs = inMedium(disk);
    await fs.mkdir('/Topic');
    for (let i = 0; i < 20; i++) await fs.mkdir(`/Topic/d${i}`);
    let renaming = true;
    const renamed = fs.rename('/Topic', '/topic').finally(() => {
      renaming = false;
    });
    let looks = 0;
    while (renaming) {
      assert.equal((await fs.getattr('/topic')).kind, 'directory');
      assert.equal((await fs.readdir('/topic')).length, 20);
      looks++;
    }
    await renamed;
    assert.ok(looks > 0);
    assert.deepEqual(Object.keys(disk.tree()), ['topic']);
  }
);

test(
  'a change of case that fails leaves the folder under its old name (#3014)',
  TIMEOUT,
  async () => {
    const disk = diskFolder();
    const fs = inMedium(disk);
    await fs.mkdir('/Topic');
    await fs.mkdir('/Topic/In');
    const { getDirectoryHandle } = disk.handle;
    disk.handle.getDirectoryHandle = async function (name, options) {
      if (name === 'topic' && options?.create) throw new DOMException('full', 'QuotaExceededError');
      return getDirectoryHandle.call(this, name, options);
    };
    await assert.rejects(fs.rename('/Topic', '/topic'), { code: 'ENOSPC' });
    assert.deepEqual(disk.tree(), { Topic: { In: {} } });
    assert.equal((await fs.getattr('/topic/In')).kind, 'directory');
  }
);

test('on the kernel’s own root, removing topic costs a separate Topic no lookup (#3014)', async () => {
  const disk = diskFolder({ ignoresCase: false });
  const fs = new OpfsFs(disk.handle);
  for (const path of ['/Topic', '/Topic/In', '/topic']) await fs.mkdir(path);
  for (const path of ['/Topic/In', '/topic']) await fs.stat(path);
  await fs.rm('/topic');
  disk.forgetCalls();
  assert.ok((await fs.stat('/Topic/In')).isDirectory);
  assert.deepEqual(disk.calls, {});
});

test(
  'a name known only from a listing under another spelling goes from that listing and from the programs that saw it (#3014)',
  TIMEOUT,
  async (t) => {
    const disk = diskFolder();
    const base = new OpfsFs(memoryRoot());
    await base.mkdir('/kb');
    const told = [];
    const table = new MountTable({
      async open() {
        const { port1, port2 } = new MessageChannel();
        serveFilesystem(port2, inMedium(disk), FSA_CAPABILITIES);
        return { port: port1, dispose: () => port1.close() };
      },
      busy: () => false,
      changed: (...paths) => told.push(...paths),
    });
    await table.mount({ type: 'picked', source: 'none', target: '/kb' }, base);
    t.after(() => table.umount('/kb'));
    const fs = table.wrap(base);
    await fs.mkdir('/kb/Topic');
    await fs.mkdir('/kb/Topic/In');
    assert.deepEqual(
      (await fs.readdirStat('/kb/topic')).map(([name]) => name),
      ['In']
    );
    told.length = 0;
    await fs.rm('/kb/Topic/In', { recursive: true });
    assert.deepEqual(told, ['/kb/topic/In']);
    assert.deepEqual(await fs.readdir('/kb/topic'), []);
  }
);
