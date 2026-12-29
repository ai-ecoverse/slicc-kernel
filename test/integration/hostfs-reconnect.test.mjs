import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openHostfs } from '../../src/mount/hostfs.ts';
import { driverClient } from './hostfs-memory-host.mjs';

const FIRST_MS = 20;
const ATTR = { kind: 'file', size: 4, mtime: 0, mode: 0o100644 };
const gone = () => Object.assign(new Error('the host is away'), { code: 'ENOTCONN' });
const past = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function mounted(t) {
  const connections = [];
  const connecting = [Promise.withResolvers(), Promise.withResolvers(), Promise.withResolvers()];
  const gates = [Promise.resolve()];
  const connect = async () => {
    const number = connections.length;
    const connection = { calls: 0, answer: async () => ATTR };
    connections.push(connection);
    connecting[number]?.resolve();
    await gates[number];
    return {
      capabilities: {},
      token: `t${number}`,
      maxIo: 1 << 20,
      gone: false,
      call: async () => {
        connection.calls++;
        return await connection.answer();
      },
      watch: (signal, _event, open) =>
        new Promise((resolve) => {
          connection.drop = resolve;
          if (signal.aborted) return resolve();
          signal.addEventListener('abort', resolve, { once: true });
          open();
        }),
    };
  };
  const driver = await openHostfs({ type: 'hostfs', source: 'p', target: '/mnt/p' }, connect, {
    backoffMs: [FIRST_MS, FIRST_MS],
  });
  t.after(() => driver.dispose());
  const client = driverClient(driver.port);
  await client.hello();
  const look = async () => (await client.ask({ op: 'getattr', path: '/f' })).errno;
  const back = async () => {
    while ((await look()) !== undefined) await past(1);
  };
  await past(FIRST_MS * 2);
  return { connections, connecting, gates, look, back };
}

test('a call that fails on the old connection of a linked folder while the kernel reconnects leaves the new one alone', {
  timeout: 30_000,
}, async (t) => {
  const { connections, connecting, gates, look, back } = await mounted(t);
  const gate = Promise.withResolvers();
  gates[1] = gate.promise;
  connections[0].answer = async () => {
    throw gone();
  };
  connections[0].drop();
  await connecting[1].promise;
  assert.equal(await look(), 'ENOMEDIUM');
  assert.equal(connections[0].calls, 1);
  gate.resolve();
  await back();
  assert.equal(connections.length, 2, 'the first reconnect stayed');
  assert.equal(connections[1].calls, 1);
});

test('a call that was under way on the old connection and fails after the reconnect leaves the new one alone', {
  timeout: 30_000,
}, async (t) => {
  const { connections, connecting, look, back } = await mounted(t);
  const late = Promise.withResolvers();
  connections[0].answer = () => late.promise;
  const stale = look();
  while (connections[0].calls === 0) await past(1);
  connections[0].drop();
  await connecting[1].promise;
  while (connections[1].drop === undefined) await past(1);
  late.reject(gone());
  assert.equal(await stale, 'ENOMEDIUM');
  assert.equal(await look(), undefined);
  await back();
  assert.equal(connections.length, 2);
});

test('a call that fails on the current connection still ends it at once, although its watch is open', {
  timeout: 30_000,
}, async (t) => {
  const { connections, connecting, look, back } = await mounted(t);
  connections[0].answer = async () => {
    throw gone();
  };
  assert.equal(await look(), 'ENOMEDIUM');
  await connecting[1].promise;
  await back();
  assert.equal(connections.length, 2);
  connections[1].answer = async () => {
    throw gone();
  };
  await past(FIRST_MS * 2);
  assert.equal(await look(), 'ENOMEDIUM');
  await connecting[2].promise;
  await back();
  assert.equal(connections.length, 3);
});
