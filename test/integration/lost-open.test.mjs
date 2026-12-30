import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { keepsOpenFiles } from '../../src/fs/keeps-open.ts';
import { openAccess } from '../../src/fs/open-access.ts';
import { opfsProbe } from '../../src/fs/room.ts';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc');

function handlesThatAloneHoldTheirOpens() {
  const seen = { opens: 0, answers: 0 };
  let lose;
  const lost = new Promise((_, reject) => {
    lose = reject;
  });
  lost.catch(() => undefined);

  const answer = async (weak, name, open, until) => {
    await until;
    for (let i = 0; i < 3; i++) {
      await turn();
      gc();
    }
    const handle = weak.deref();
    if (!handle)
      return lose(new Error(`the open of ${name} was lost: its file handle was collected`));
    seen.answers++;
    handle.answer(open);
  };

  class Handle {
    kind = 'file';
    #disk;
    #waiting = [];
    constructor(disk, name) {
      this.#disk = disk;
      this.name = name;
    }
    async getFile() {
      return { size: 0 };
    }
    async createWritable() {
      const { locked } = this.#disk;
      const { name } = this;
      locked.add(name);
      return { write: async () => undefined, close: async () => void locked.delete(name) };
    }
    createSyncAccessHandle({ until } = {}) {
      const { locked } = this.#disk;
      const { name } = this;
      seen.opens++;
      locked.add(name);
      const access = { write: () => 1, truncate() {}, close: () => locked.delete(name) };
      const { promise, resolve } = Promise.withResolvers();
      const open = this.#waiting.push(() => resolve(access)) - 1;
      void answer(new WeakRef(this), name, open, until);
      return promise;
    }
    answer(open) {
      this.#waiting[open]();
    }
    async move(_dir, name) {
      if (this.#disk.locked.has(name))
        throw Object.assign(new Error('locked'), { name: 'NoModificationAllowedError' });
    }
  }

  const disk = { locked: new Set() };
  const file = (name) => new Handle(disk, name);
  const root = {
    getFileHandle: async (name) => file(name),
    removeEntry: async () => undefined,
    async *values() {},
  };
  return { seen, file, root, Handle, or: (work) => Promise.race([work, lost]) };
}

test('the control: an open whose file handle nothing else holds is lost', async () => {
  const { file, or } = handlesThatAloneHoldTheirOpens();
  await assert.rejects(or(file('a').createSyncAccessHandle()), /the open of a was lost/);
});

test('an open keeps its file handle until the answer is there', async () => {
  const { seen, file, or } = handlesThatAloneHoldTheirOpens();
  await or(openAccess(file('a')));
  assert.deepEqual(seen, { opens: 1, answers: 1 });
});

test('two opens of one file handle at once: the second still has it after the first is answered', async () => {
  const { seen, file, or } = handlesThatAloneHoldTheirOpens();
  const first = Promise.withResolvers();
  const both = (handle) => [openAccess(handle), openAccess(handle, { until: first.promise })];
  const [one, two] = both(file('a'));
  await or(one);
  first.resolve();
  await or(two);
  assert.deepEqual(seen, { opens: 2, answers: 2 });
});

test('a file handle is let go once its open is answered or refused', async () => {
  const { file, or } = handlesThatAloneHoldTheirOpens();
  const opened = async () => {
    const handle = file('a');
    await or(openAccess(handle));
    return new WeakRef(handle);
  };
  const refused = async () => {
    const handle = { createSyncAccessHandle: () => Promise.reject(new Error('refused')) };
    await assert.rejects(openAccess(handle), /refused/);
    return new WeakRef(handle);
  };
  const handles = [await opened(), await refused()];
  for (let i = 0; i < 3; i++) {
    await turn();
    gc();
  }
  assert.deepEqual(
    handles.map((weak) => weak.deref()),
    [undefined, undefined]
  );
});

test('the check for free space loses no open', async () => {
  const { seen, root, or } = handlesThatAloneHoldTheirOpens();
  await or(opfsProbe(async () => root).store(1024));
  assert.deepEqual(seen, { opens: 1, answers: 1 });
});

test('the check whether an open file keeps its name loses no open', async (t) => {
  const { seen, root, Handle, or } = handlesThatAloneHoldTheirOpens();
  const before = Object.getOwnPropertyDescriptor(globalThis, 'FileSystemFileHandle');
  globalThis.FileSystemFileHandle = Handle;
  t.after(() => {
    if (before) Object.defineProperty(globalThis, 'FileSystemFileHandle', before);
    else delete globalThis.FileSystemFileHandle;
  });
  assert.equal(await or(keepsOpenFiles(root)), true);
  assert.deepEqual(seen, { opens: 1, answers: 1 });
});
