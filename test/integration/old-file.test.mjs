import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { memoryRoot } from '../../dist/node.js';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { serveFilesystem } from '../../src/mount/driver.ts';
import { MountTable } from '../../src/mount/mount-fs.ts';
import { tmpfs } from '../../src/mount/tmpfs.ts';
import { HOSTS, program } from './packages.mjs';
import { held, MOUNT, picked, wasiPrograms } from './slow-saves.mjs';

const TIMEOUT = { timeout: 170_000 };
const PACKAGES = ['wasm-bash', 'wasm-coreutils', 'wasix-python'];

const JS = `export default async function main(ctx) {
  const flags = { write: true, create: true, truncate: true };
  const [, how] = ctx.argv;
  const at = '${MOUNT}/f';
  if (how === 'name') { await ctx.fs.writeFile(at, new TextEncoder().encode('new')); return 0; }
  const file = how === 'sync' ? ctx.sync.open(at, flags) : await ctx.open(at, flags);
  await file.write(0, new TextEncoder().encode('new'));
  await file.close();
  return 0;
}`;
const PYTHON = `
import os, sys, threading
def work():
    with open('f', 'w') as f: f.write('new')
if sys.argv[1:]:
    t = threading.Thread(target=work); t.start(); t.join()
else: work()
`;
const PROGRAMS = [
  ['cp', ['cp', '/srv/new', 'f']],
  ['a redirect of a builtin', ['bash', '-c', 'printf new > f']],
  ['a redirect of a program', ['bash', '-c', 'cat /srv/new > f']],
  ['a WASI program', ['wclose']],
  ['Python', ['python3', '-c', PYTHON]],
  ['a thread', ['python3', '-c', PYTHON, 'thread']],
  ['a JS program', ['saver', 'async'], 'js'],
  ['a JS program with the synchronous calls', ['saver', 'sync'], 'js'],
  ['a JS program that writes by name', ['saver', 'name'], 'js'],
  ['the page', undefined],
];

for (const { name, options, js, skip } of HOSTS)
  test(`the file that was there stays on the computer until the new one is saved, and after a save that fails (${name}, #3110)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const { kernel, saves, disk } = await picked(t, { ...options, packages: PACKAGES });
    await program(kernel, 'saver', JS);
    await wasiPrograms(kernel);
    await kernel.writeFile('/srv/new', 'new');
    const run = (argv) =>
      argv
        ? kernel.run(argv, { cwd: MOUNT })
        : kernel.writeFile(`${MOUNT}/f`, 'new').catch((err) => err.code);
    const lost = [];
    for (const [who, argv, kind] of PROGRAMS) {
      if (kind === 'js' && !js) continue;
      await kernel.writeFile(`${MOUNT}/f`, 'the old one');
      const save = held(saves);
      const running = run(argv);
      await save.started;
      await sleep(20);
      if (disk.tree().f !== 'the old one') lost.push(`${who}: before the save`);
      save.end();
      await running;
      assert.equal(disk.tree().f, 'new', who);

      await kernel.writeFile(`${MOUNT}/f`, 'the old one');
      saves.fail = 'QuotaExceededError';
      await run(argv);
      saves.fail = undefined;
      if (disk.tree().f !== 'the old one') lost.push(`${who}: after a failed save`);
      assert.equal(
        await kernel.readFile(`${MOUNT}/f`).then((b) => new TextDecoder().decode(b)),
        disk.tree().f
      );
    }
    assert.deepEqual(lost, []);
  });

const OPENER = `
import os, sys, time
how = sys.argv[1]
def wait(name):
    while not os.path.exists('/tmp/' + name): time.sleep(0.01)
fd = os.open('f', os.O_RDWR | (0 if how == 'cut' else os.O_TRUNC))
if how == 'cut': os.ftruncate(fd, 4)
print(os.fstat(fd).st_size, flush=True)
wait('looked')
if how == 'nothing': os.close(fd); sys.exit()
os.write(fd, b'ab')
if how == 'fsync':
    try: os.fsync(fd)
    except OSError as err: print(err.strerror, flush=True)
    wait('room')
    os.pwrite(fd, b'cd', 2)
print(os.pread(fd, 20, 0), flush=True)
os.close(fd)
`;
const LOOK =
  'stat -c %s f; wc -c < f; ls -l f | tr -s " " | cut -d" " -f5; cat f; echo; python3 -c "import os; print([e.stat().st_size for e in os.scandir(\'.\') if e.name == \'f\'])"; [ f -nt g ] && echo newer';

for (const { name, options, skip } of HOSTS) {
  const opened = async (t, how) => {
    const { kernel, saves, disk } = await picked(t, { ...options, packages: PACKAGES });
    await kernel.writeFile(`${MOUNT}/f`, 'the old one');
    await kernel.writeFile(`${MOUNT}/g`, '');
    await sleep(20);
    const said = Promise.withResolvers();
    const running = kernel.run(['python3', '-c', OPENER, how], {
      cwd: MOUNT,
      onStdout: () => said.resolve(),
    });
    await Promise.race([said.promise, running]);
    const sh = (script) => kernel.run(['bash', '-c', script], { cwd: MOUNT });
    const go = (file) => kernel.writeFile(`/tmp/${file}`, '');
    return { kernel, saves, disk, running, sh, go };
  };

  test(`while a file is opened anew, every program sees it empty, and the computer the old one (${name}, #3110)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const { disk, running, sh, go } = await opened(t, 'write');
    assert.equal((await sh(LOOK)).stdout, '0\n0\n0\n\n[0]\nnewer\n');
    assert.equal(disk.tree().f, 'the old one');
    await go('looked');
    assert.equal((await running).stdout, "0\nb'ab'\n");
    assert.equal(disk.tree().f, 'ab');
  });

  test(`a file that is opened anew and closed is empty, and one that is cut has its start (${name}, #3110)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const none = await opened(t, 'nothing');
    await none.go('looked');
    await none.running;
    assert.equal(none.disk.tree().f, '');
    const cut = await opened(t, 'cut');
    assert.equal((await cut.sh('stat -c %s f; cat f')).stdout, '4\nthe ');
    await cut.go('looked');
    assert.equal((await cut.running).stdout, "4\nb'abe '\n");
    assert.equal(cut.disk.tree().f, 'abe ');
  });

  test(`what is written after a save that failed never ends up in the old file (${name}, #3110)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    for (const again of [false, true]) {
      const { kernel, saves, disk, running, sh, go } = await opened(t, 'fsync');
      saves.fail = 'QuotaExceededError';
      await go('looked');
      while ((await sh('stat -c %s f')).stdout !== '0\n') await sleep(10);
      await sleep(300);
      assert.equal(disk.tree().f, 'the old one');
      if (!again) saves.fail = undefined;
      await go('room');
      const { status, stdout } = await running;
      assert.match(stdout, /^0\nNo space left on device\n/);
      assert.equal(status, again ? 1 : 0);
      assert.equal(disk.tree().f, again ? 'the old one' : '\0\0cd');
      saves.fail = undefined;
      assert.equal((await sh('stat -c %s f')).stdout, again ? '11\n' : '4\n');
      await kernel.terminate();
    }
  });

  test(`a file that is opened anew is renamed or removed as it is, and written on (${name}, #3110)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    for (const [script, left] of [
      ['mv f h', { h: 'ab', g: '' }],
      ['rm f', { g: '' }],
      ['mv g f', { f: '' }],
    ]) {
      const { kernel, disk, running, sh, go } = await opened(t, 'write');
      assert.deepEqual(await sh(script), { status: 0, stdout: '', stderr: '' });
      await go('looked');
      assert.equal((await running).stdout, "0\nb'ab'\n", script);
      await sleep(100);
      const { ['.slicc-unlinked']: _, ...tree } = disk.tree();
      assert.deepEqual(tree, left, script);
      await kernel.terminate();
    }
  });
}

test('a file that is cut after a write in the same session ends where it was cut, and grows from there (#3110)', async (t) => {
  const store = tmpfs();
  const base = new OpfsFs(memoryRoot());
  await base.mkdir('/kb');
  const table = new MountTable({
    async open() {
      const { port1, port2 } = new MessageChannel();
      serveFilesystem(port2, store, { ranges: true, sessions: true, cutsInSession: true });
      return { port: port1, dispose: () => port1.close() };
    },
    busy: () => false,
    writing: () => true,
  });
  await table.mount({ type: 'pkg', source: 'none', target: '/kb' }, base);
  t.after(() => table.umount('/kb', true));
  const fs = table.wrap(base);
  const bytes = (text) => new TextEncoder().encode(text);
  await fs.writeFile('/kb/f', 'the old one');
  const { ino: number } = await fs.stat('/kb/f');
  assert.equal((await table.mountedExtent('/kb/f', number)).size, 11);
  await fs.pwrite('/kb/f', 0, bytes('new and long'));
  await fs.pwrite('/kb/f', 20, bytes('far'));
  await fs.truncate('/kb/f', 5);
  const { size, ino } = await fs.stat('/kb/f');
  assert.equal(size, 5);
  assert.equal((await table.mountedExtent('/kb/f', ino)).size, 5);
  assert.equal((await fs.pread('/kb/f', 5, 9)).length, 0);
  await fs.pwrite('/kb/f', 7, bytes('x'));
  assert.equal((await fs.stat('/kb/f')).size, 8);
  assert.equal(await fs.readFile('/kb/f'), 'new a\0\0x');
});
