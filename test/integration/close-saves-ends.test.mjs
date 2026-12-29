import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { inProcessMount } from '../../dist/driver.js';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';
import { serveHostfsPort } from '../../src/mount/hostfs.ts';
import { tmpfs } from '../../src/mount/tmpfs.ts';
import { memoryHost } from './hostfs-memory-host.mjs';
import { HOSTS, install } from './packages.mjs';
import { held, MOUNT, picked } from './slow-saves.mjs';

const TIMEOUT = { timeout: 170_000 };
const FULL = /No space left on device/;
const PACKAGES = ['wasm-bash', 'wasm-coreutils', 'wasix-python'];
const WAITS_MS = 400;
const SOON_MS = 3000;

const HOLDER = `
import os, sys, time
fd = os.open('f', os.O_WRONLY | os.O_CREAT | os.O_TRUNC)
os.write(fd, b'new')
os.write(1, b'open')
time.sleep(60)
`;
const CLOSER = `
import os, signal
fd = os.open('f', os.O_WRONLY | os.O_CREAT | os.O_TRUNC)
os.write(fd, b'new')
os.close(fd)
`;

const within = (running, ms = SOON_MS) =>
  Promise.race([running, sleep(ms).then(() => 'still running')]);

const logged = (t) => {
  const lines = [];
  t.mock.method(console, 'warn', (line) => lines.push(String(line)));
  return () => lines.filter((line) => line.includes('was not saved'));
};

const ready = (t, options) => picked(t, { ...options, packages: PACKAGES });
const old = ({ kernel }) => kernel.writeFile(`${MOUNT}/f`, 'old');

for (const { name, options, skip } of HOSTS) {
  test(`a program that is killed with a file open ends once the file is saved, and the log names a file that could not be (${name}, #3102)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const unsaved = logged(t);
    const made = await ready(t, options);
    const script = `python3 -c "$1" & until [ -s /tmp/said ]; do sleep 0.05; done; kill -9 $!; wait $!; echo $?`;
    const run = () =>
      made.kernel.run(['bash', '-c', script.replace('$1" &', '$1" > /tmp/said &'), 'sh', HOLDER], {
        cwd: MOUNT,
      });
    await old(made);
    await made.kernel.writeFile('/tmp/said', '');
    const save = held(made.saves);
    const running = run();
    await Promise.race([save.started, running]);
    assert.equal(await within(running, WAITS_MS), 'still running');
    save.end();
    assert.match((await running).stdout, /137/);
    assert.equal(made.disk.tree().f, 'new');
    assert.deepEqual(unsaved(), []);

    made.saves.fail = 'QuotaExceededError';
    await made.kernel.writeFile('/tmp/said', '');
    assert.match((await run()).stdout, /137/);
    made.saves.fail = undefined;
    assert.equal(unsaved().length, 1);
    assert.match(unsaved()[0], /\/mnt\/kb\/f was not saved: .*ENOSPC/);
  });

  test(`Ctrl-C ends a program that waits in close, and the file is saved all the same (${name}, #3102)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const made = await ready(t, options);
    await made.kernel.writeFile('/srv/new', 'new');
    for (const [who, argv, presses] of [
      ['cp', ['cp', '/srv/new', 'f'], 1],
      ['Python, which catches the first', ['python3', '-c', CLOSER], 2],
    ]) {
      await old(made);
      const save = held(made.saves);
      const term = await made.kernel.openTerminal(argv, { cwd: MOUNT, onData: () => {} });
      await save.started;
      await sleep(WAITS_MS);
      for (let i = 0; i < presses; i++) {
        term.write('\x03');
        await sleep(200);
      }
      const { status } = await within(
        term.exited.then((r) => (typeof r === 'number' ? { status: r } : r))
      );
      assert.equal(status, 130, who);
      assert.notEqual(made.disk.tree().f, 'new', who);
      save.end();
      await sleep(100);
      assert.equal(made.disk.tree().f, 'new', who);
    }
  });

  test(`the program that closes a shared descriptor last is the one that waits (${name}, #3102)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const made = await ready(t, options);
    await old(made);
    const script = [
      'exec 3> f',
      '(echo new >&3; read -t 1 < /dev/zero; sleep 0.5; exec 3>&-; echo child closed) &',
      'exec 3>&-',
      'echo parent closed',
      'wait',
    ].join('\n');
    const save = held(made.saves);
    let said = '';
    const running = made.kernel.run(['bash', '-c', script], {
      cwd: MOUNT,
      onStdout: (text) => {
        said += text;
      },
    });
    await Promise.race([save.started, running]);
    await sleep(WAITS_MS);
    assert.equal(said, 'parent closed\n');
    save.end();
    assert.equal((await running).stdout, 'parent closed\nchild closed\n');
    assert.equal(made.disk.tree().f, 'new\n');
  });

  for (const sessions of [true, false])
    test(`a package driver ${sessions ? 'with' : 'without'} sessions: a failed release is the closer's error (${name}, #3102)`, {
      ...TIMEOUT,
      skip,
    }, async (t) => {
      const kernel = await createNodeKernel({ root: memoryRoot(), ...options });
      t.after(() => kernel.terminate());
      await install(kernel, ...PACKAGES);
      await kernel.writeFile(`${MOUNT}/.keep`, '');
      const store = tmpfs();
      const written = new Set();
      let fails = false;
      const handlers = {
        ...store,
        write: (fh, ...rest) => {
          written.add(fh);
          return store.write(fh, ...rest);
        },
        release: async (fh, ...rest) => {
          await store.release(fh, ...rest);
          if (written.delete(fh) && fails)
            throw Object.assign(new Error('full'), { code: 'ENOSPC' });
        },
      };
      const capabilities = { ranges: true, sessions };
      await kernel.mount(
        inProcessMount({ type: 'pkg', source: 'none', target: MOUNT }, { capabilities, handlers })
      );
      await kernel.writeFile('/srv/new', 'new');
      await saysFull(kernel, (on) => {
        fails = on;
      });
    });

  test(`a linked folder: a release that fails on the host is the closer's error (${name}, #3102)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const host = memoryHost(serveHostfsPort, { ranges: true });
    t.after(() => host.close());
    const kernel = await createNodeKernel({
      root: memoryRoot(),
      ...options,
      hostfs: async () => host.grant(),
    });
    t.after(() => kernel.terminate());
    await install(kernel, ...PACKAGES);
    await kernel.writeFile(`${MOUNT}/.keep`, '');
    await kernel.mount({ type: 'hostfs', source: 'h', target: MOUNT });
    await kernel.writeFile('/srv/new', 'new');
    let fails = false;
    let wrote = false;
    host.during(async ({ op }) => {
      if (op === 'write') wrote = true;
      if (op !== 'release' || !wrote) return;
      wrote = false;
      if (fails) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    });
    await saysFull(kernel, (on) => {
      fails = on;
    });
  });
}

async function saysFull(kernel, fail) {
  for (const argv of [
    ['cp', '/srv/new', 'f'],
    ['python3', '-c', CLOSER],
  ]) {
    fail(true);
    const { status, stderr } = await kernel.run(argv, { cwd: MOUNT });
    fail(false);
    assert.notEqual(status, 0, argv[0]);
    assert.match(stderr, FULL, argv[0]);
    assert.equal((await kernel.run(argv, { cwd: MOUNT })).status, 0, argv[0]);
    assert.equal((await kernel.run(['cat', 'f'], { cwd: MOUNT })).stdout, 'new');
  }
}
