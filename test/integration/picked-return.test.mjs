import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { Launcher } from '../../src/launcher.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { diskFolder } from './disk-folder.mjs';
import { clock, gate, moment, outcome } from './waking-clock.mjs';

const KB = '/mnt/kb';
const SILENT = 32;

async function picked(t) {
  const pass = clock(t);
  const asked = [];
  const state = () => {
    const { state, error } = l.pageMounts().find(({ target }) => target === KB) ?? {};
    return error === undefined ? state : `${state}, with an error`;
  };
  const l = new Launcher({
    fs: new OpfsFs(memoryRoot()),
    users: 'off',
    onMountPending: (pending) => asked.push({ ...pending, state: state() }),
  });
  t.after(() => l.unmountAll());
  l.writing = () => true;
  await l.fs.mkdir('/mnt');
  await l.fs.mkdir(KB);
  const disk = diskFolder({ ignoresCase: false });
  const permission = { state: 'granted' };
  disk.handle.queryPermission = async () => permission.state;
  await l.mount({ type: 'fsa', source: 'none', target: KB });
  await l.insert(KB, disk.handle);
  await l.fs.writeFile(`${KB}/f`, 'first');
  await l.fs.writeFile(`${KB}/other`, 'other');
  await pass(2);
  asked.length = 0;
  const file = Object.getPrototypeOf(await disk.handle.getFileHandle('f'));
  const { createWritable, getFile } = file;
  const held = {};
  const waits = (step, name) => (held[step]?.name === name ? held[step].closed : undefined);
  file.getFile = async function () {
    await waits('read', this.name);
    return getFile.call(this);
  };
  file.createWritable = async function (...args) {
    const writable = await createWritable.apply(this, args);
    return {
      ...writable,
      write: async (data) => {
        await waits('write', this.name);
        return writable.write(data);
      },
      close: async () => {
        await waits('save', this.name);
        return writable.close();
      },
    };
  };
  const write = async (name, at, text) =>
    l.fs.pwrite(`${KB}/${name}`, at, new TextEncoder().encode(text));
  const drive = {
    l,
    disk,
    asked,
    permission,
    pass,
    write,
    state,
    read: (name) => l.fs.readFile(`${KB}/${name}`).then(String, (err) => err.code),
    saved: (name) => outcome(l.mounts.saved(`${KB}/${name}`)),
    hold(step, name) {
      const { closed, open } = gate();
      held[step] = { name, closed };
      return () => {
        delete held[step];
        open();
      };
    },
    async silentRead() {
      const answer = drive.hold('read', 'other');
      const reading = drive.read('other');
      await pass(SILENT);
      assert.equal(await reading, 'EIO');
      assert.equal(drive.state(), 'failed, with an error');
      return answer;
    },
  };
  return drive;
}

test('a picked folder that failed comes back once the browser has answered the call it was given up on (#3144)', async (t) => {
  const { state, read, silentRead, pass, asked } = await picked(t);
  const answer = await silentRead();
  assert.equal(await read('f'), 'EIO');
  answer();
  await pass(1);
  assert.equal(state(), 'ok');
  assert.deepEqual([await read('f'), await read('other')], ['first', 'other']);
  assert.deepEqual(asked, []);
  const again = await silentRead();
  again();
  await pass(1);
  assert.equal(state(), 'ok');
});

test('a picked folder whose browser never answers stays failed (#3144)', async (t) => {
  const { state, read, silentRead, pass } = await picked(t);
  await silentRead();
  await pass(1200);
  assert.equal(state(), 'failed, with an error');
  assert.equal(await read('f'), 'EIO');
});

test('a save that ends late cannot replace a newer file, because the folder comes back only after it (#3144)', async (t) => {
  const { disk, state, write, saved, hold, pass } = await picked(t);
  const end = hold('save', 'f');
  await write('f', 0, 'late!');
  const saving = saved('f');
  await pass(SILENT);
  assert.equal(await saving, 'EIO');
  await pass(60);
  assert.equal(state(), 'failed, with an error');
  assert.equal(await outcome(write('f', 0, 'newer')), 'EIO');
  assert.equal(disk.tree().f, 'first');
  end();
  await pass(1);
  assert.equal(state(), 'ok');
  assert.equal(disk.tree().f, 'late!');
  await write('f', 0, 'newer');
  assert.equal(await saved('f'), 'ok');
  await pass(60);
  assert.equal(disk.tree().f, 'newer');
});

for (const [how, cut] of [
  [
    'a write was under way',
    async ({ write, hold, pass }) => {
      await write('f', 0, 'A');
      const end = hold('write', 'f');
      const writing = outcome(write('f', 1, 'B'));
      await pass(SILENT);
      assert.equal(await writing, 'EIO');
      return end;
    },
  ],
  [
    'it was written to while the folder was gone',
    async ({ write, silentRead }) => {
      await write('f', 0, 'A');
      const answer = await silentRead();
      assert.equal(await outcome(write('f', 1, 'B')), 'EIO');
      return answer;
    },
  ],
])
  test(`a file whose save was cut because ${how} says so at the next fsync or close, and nothing of it is saved (#3144)`, async (t) => {
    const drive = await picked(t);
    const { disk, state, write, saved, pass } = drive;
    const answer = await cut(drive);
    answer();
    await pass(1);
    assert.equal(state(), 'ok');
    assert.equal(await outcome(write('f', 2, 'C')), 'EIO');
    assert.equal(await saved('f'), 'EIO');
    await pass(5);
    assert.equal(disk.tree().f, 'first');
    assert.equal(await saved('f'), 'ok');
    await write('f', 0, 'again');
    assert.equal(await saved('f'), 'ok');
    assert.equal(disk.tree().f, 'again');
  });

test('an open file that missed nothing goes on where it was when the folder comes back (#3144)', async (t) => {
  const { disk, write, saved, silentRead, pass } = await picked(t);
  await write('f', 0, 'one ');
  const answer = await silentRead();
  answer();
  await pass(1);
  await write('f', 4, 'two');
  assert.equal(await saved('f'), 'ok');
  assert.equal(disk.tree().f, 'one two');
});

test('without the permission, the drive of a picked folder is empty when it comes back, and asks for the folder (#3144)', async (t) => {
  const { l, disk, state, read, asked, permission, silentRead, pass } = await picked(t);
  const answer = await silentRead();
  permission.state = 'prompt';
  answer();
  await pass(1);
  assert.equal(state(), 'nomedium');
  assert.deepEqual(
    asked.map(({ target, handle, state }) => [target, handle === disk.handle, state]),
    [[KB, true, 'nomedium']]
  );
  permission.state = 'granted';
  await l.insert(KB, disk.handle);
  assert.equal(state(), 'ok');
  assert.equal(await read('f'), 'first');
});

test('a picked folder that was unmounted while it was failed does not come back, and can be mounted again (#3144)', async (t) => {
  const { l, disk, state, read, silentRead, pass } = await picked(t);
  const answer = await silentRead();
  await l.umount(KB);
  answer();
  await pass(1);
  assert.equal(state(), undefined);
  await l.mount({ type: 'fsa', source: 'none', target: KB });
  await l.insert(KB, disk.handle);
  assert.equal(state(), 'ok');
  assert.equal(await read('other'), 'other');
});

test('a folder inserted while the drive is failed is there when the drive comes back (#3144)', async (t) => {
  const { l, state, read, silentRead, pass } = await picked(t);
  const answer = await silentRead();
  const next = diskFolder();
  await l.insert(KB, next.handle);
  assert.equal(state(), 'failed, with an error');
  answer();
  await pass(1);
  assert.equal(state(), 'ok');
  assert.equal(await read('f'), 'ENOENT');
  await moment();
});

test('a write that failed with the folder leaves no error for the next program, if nobody has the file open (#3144)', async (t) => {
  const { l, disk, write, saved, hold, pass } = await picked(t);
  l.writing = () => false;
  const end = hold('write', 'f');
  const writing = outcome(write('f', 0, 'lost'));
  await pass(SILENT);
  assert.equal(await writing, 'EIO');
  end();
  await pass(1);
  assert.equal(await outcome(write('f', 0, 'again')), 'ok');
  assert.equal(await saved('f'), 'ok');
  assert.equal(disk.tree().f, 'again');
});
