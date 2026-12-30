import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { inProcessMount } from '../../dist/driver.js';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { serveFilesystem } from '../../src/mount/driver.ts';
import { FSA_CAPABILITIES } from '../../src/mount/fsa.ts';
import { MountTable } from '../../src/mount/mount-fs.ts';
import { tmpfs } from '../../src/mount/tmpfs.ts';
import { install } from './packages.mjs';
import { held, MOUNT, picked } from './slow-saves.mjs';

const PART = 4;

async function mounted(t, over = {}) {
  const store = tmpfs();
  const done = [];
  const handlers = {
    ...store,
    write: async (fh, at, bytes) => {
      await over.write?.(at);
      await store.write(fh, at, bytes);
      done.push(`write ${at}`);
    },
    release: async (fh) => {
      await over.release?.();
      await store.release(fh);
      done.push('release');
    },
  };
  const base = new OpfsFs(memoryRoot());
  await base.mkdir('/kb');
  const table = new MountTable({
    async open() {
      const { port1, port2 } = new MessageChannel();
      serveFilesystem(port2, handlers, { ranges: true, sessions: true, maxIo: PART });
      return { port: port1, dispose: () => port1.close() };
    },
    busy: () => false,
  });
  await table.mount({ type: 'pkg', source: 'none', target: '/kb' }, base);
  t.after(() => table.list().length > 0 && table.umount('/kb', true));
  const fs = table.wrap(base);
  const { release } = over;
  over.release = undefined;
  await fs.writeFile('/kb/f', '');
  over.release = release;
  done.length = 0;
  return { table, fs, done };
}

test('a save that another program begins in the middle of a write waits for the rest of it (#3102)', async (t) => {
  const first = Promise.withResolvers();
  const go = Promise.withResolvers();
  const { fs, done } = await mounted(t, {
    write: async () => {
      first.resolve();
      await go.promise;
    },
  });
  const writing = fs.pwrite('/kb/f', 0, new TextEncoder().encode('one two three'));
  await first.promise;
  const reading = fs.readFile('/kb/f');
  await sleep(50);
  go.resolve();
  await writing;
  assert.equal(await reading, 'one two three');
  assert.deepEqual(done.slice(0, 5), ['write 0', 'write 4', 'write 8', 'write 12', 'release']);
});

test('the error of a save that a reader began reaches the writer too, once (#3102)', async (t) => {
  let fails = true;
  const { fs, table } = await mounted(t, {
    release: async () => {
      if (fails) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    },
  });
  await fs.pwrite('/kb/f', 0, new TextEncoder().encode('new'));
  await assert.rejects(fs.readFile('/kb/f'), { code: 'ENOSPC' });
  await assert.rejects(table.saved('/kb/f'), { code: 'ENOSPC', path: '/kb/f' });
  fails = false;
  await table.saved('/kb/f');
});

test('a mount that is taken away with unsaved bytes says so in the log (#3102)', async (t) => {
  const lines = [];
  t.mock.method(console, 'warn', (line) => lines.push(line));
  const { fs, table } = await mounted(t, {
    release: async () => {
      throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    },
  });
  await fs.pwrite('/kb/f', 0, new TextEncoder().encode('new'));
  table.umount('/kb', true);
  for (let i = 0; i < 100 && lines.length === 0; i++) await sleep(5);
  assert.match(lines.join('\n'), /\/kb\/f was not saved: .*full/);
});

test('a driver that never answers a save holds the program for 30 seconds, and then it gets EIO (#3102)', {
  timeout: 170_000,
}, async (t) => {
  const { kernel, saves } = await picked(t);
  await kernel.writeFile(`${MOUNT}/f`, 'old');
  held(saves);
  const began = performance.now();
  const { status, stderr } = await kernel.run(['bash', '-c', 'cp /etc/passwd f'], { cwd: MOUNT });
  const took = performance.now() - began;
  assert.equal(status, 1);
  assert.match(stderr, /failed to close 'f': I\/O error/);
  assert.ok(took > 29_000 && took < 60_000, `${took} ms`);
});

test('cp -r of many files asks a driver nothing more than before (#3102)', {
  timeout: 170_000,
}, async (t) => {
  const kernel = await createNodeKernel({ root: memoryRoot() });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasm-bash', 'wasm-coreutils');
  await kernel.writeFile(`${MOUNT}/.keep`, '');
  const FILES = 50;
  for (let i = 0; i < FILES; i++) await kernel.writeFile(`/srv/many/f${i}`, `${i}`);
  const calls = {};
  const handlers = Object.fromEntries(
    Object.entries(tmpfs()).map(([name, run]) => [
      name,
      (...args) => {
        calls[name] = (calls[name] ?? 0) + 1;
        return run(...args);
      },
    ])
  );
  const { ranges, sessions } = FSA_CAPABILITIES;
  await kernel.mount(
    inProcessMount(
      { type: 'pkg', source: 'none', target: MOUNT },
      { capabilities: { ranges, sessions }, handlers }
    )
  );
  const { status, stderr } = await kernel.run(['cp', '-r', '/srv/many', MOUNT]);
  assert.equal(status, 0, stderr);
  assert.equal(calls.write, FILES);
  assert.equal(calls.open, calls.release);
  assert.ok(calls.open <= 2 * FILES, JSON.stringify(calls));
});
