import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { launch } from './chrome.mjs';
import { booted } from './kernel.mjs';

const chrome = await launch();
after(() => chrome.close());

const FROZEN_MS = 32_000;

async function kernelTab() {
  const relay = new SharedWorker('/port-relay.js').port;
  const give = (name, port) => relay.postMessage({ name }, [port]);
  const hostfs = async () => {
    const { port1, port2 } = new MessageChannel();
    give('host', port2);
    return { port: port1, token: 'host', capabilities: {} };
  };
  await window.kernel.run(['mkdir', '-p', '/mnt/linked', '/mnt/picked'], { cwd: '/' });
  await window.kernel.terminate();
  await window.secondKernel({ hostfs }, 'owner');
  await window.owner.mount({ type: 'hostfs', source: 'project', target: '/mnt/linked' });
  await window.owner.mount({ type: 'fsa', source: 'none', target: '/mnt/picked' });
  const root = await navigator.storage.getDirectory();
  const folder = await root.getDirectoryHandle('picked-folder', { create: true });
  await window.owner.insert('/mnt/picked', folder);
  give('client', await window.owner.connect());
}

async function otherTab() {
  const { attachKernel, serveHostfsPort } = await import('/dist/index.js');
  const relay = new SharedWorker('/port-relay.js').port;
  const take = (name) =>
    new Promise((resolve) => {
      relay.addEventListener('message', ({ data, ports: [port] }) => {
        if (data.name === name) resolve(port);
      });
      relay.start();
      relay.postMessage({ name });
    });
  const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const text = new TextEncoder().encode('from the computer');
  const answers = {
    stat: ({ path }) =>
      path === '' || path === '/'
        ? { kind: 'directory', size: 0, mtime: 0, mode: 0o40755 }
        : { kind: 'file', size: text.length, mtime: Date.now(), mode: 0o100644 },
    list: () => ({ entries: [{ name: 'f', kind: 'file' }] }),
    open: () => ({ fh: 1 }),
    release: () => ({}),
    statfs: () => ({ bsize: 4096, blocks: 1, bfree: 1 }),
  };
  const refuse = (op) => {
    throw Object.assign(new Error(op), { code: 'EINVAL' });
  };
  serveHostfsPort(await take('host'), {
    capabilities: {},
    token: 'host',
    maxIo: 1024,
    call: async (op, body = {}) => (answers[op] ?? (() => refuse(op)))(body),
    read: async (_fh, offset, size) => {
      await later(300);
      return text.slice(offset, offset + size);
    },
    write: async () => refuse('write'),
    watch: (signal, _event, opened) =>
      new Promise((resolve) => {
        signal.addEventListener('abort', resolve, { once: true });
        opened();
      }),
  });
  const client = await attachKernel(await take('client'));
  const decoded = async (path) => new TextDecoder().decode(await client.fs.readFile(path));
  const calls = {
    linked: async () => {
      const read = await decoded('/mnt/linked/f');
      if (read !== 'from the computer') throw new Error(`read ${read}`);
    },
    picked: async (turn) => {
      await client.fs.writeFile('/mnt/picked/f', `turn ${turn}`);
      const read = await decoded('/mnt/picked/f');
      if (read !== `turn ${turn}`) throw new Error(`read ${read} in turn ${turn}`);
    },
  };
  const seen = { linked: { turns: 0, longest: 0 }, picked: { turns: 0, longest: 0 } };
  window.seen = seen;
  window.stop = false;
  window.ended = Promise.all(
    Object.entries(calls).map(async ([name, call]) => {
      while (!window.stop && !seen[name].failed) {
        const began = performance.now();
        await call(++seen[name].turns).catch((err) => {
          seen[name].failed = String(err);
        });
        seen[name].longest = Math.max(seen[name].longest, performance.now() - began);
      }
    })
  ).then(async () => ({ seen, mounts: await client.mounts() }));
}

test('a picked and a linked folder go on for a client in another tab after the tab of the kernel was frozen for 32 seconds (#3142)', {
  timeout: 300_000,
}, async (t) => {
  const { page: owner } = await booted(chrome, t);
  const other = await chrome.page(t);
  await other.goto('/');
  const opening = other.evaluate(otherTab);
  await owner.evaluate(kernelTab);
  await opening;
  await other.until(() => Object.values(window.seen).every(({ turns }) => turns > 3));
  await owner.send('Page.setWebLifecycleState', { state: 'frozen' });
  await sleep(FROZEN_MS);
  const [linked, picked] = await other.evaluate(() =>
    Object.values(window.seen).map(({ turns }) => turns)
  );
  await owner.send('Page.setWebLifecycleState', { state: 'active' });
  await other.until(
    (before) =>
      Object.values(window.seen).every(({ turns, failed }, i) => failed || turns > before[i] + 3),
    [linked, picked]
  );
  const { seen, mounts } = await other.evaluate(() => {
    window.stop = true;
    return window.ended;
  });
  console.log(`calls: ${JSON.stringify(seen)}`);
  for (const [name, { failed, longest }] of Object.entries(seen)) {
    assert.equal(failed, undefined, name);
    assert.ok(longest > FROZEN_MS - 2000, `${name}: ${longest} ms`);
    assert.equal(mounts.find(({ target }) => target === `/mnt/${name}`).state, 'ok', name);
  }
});
