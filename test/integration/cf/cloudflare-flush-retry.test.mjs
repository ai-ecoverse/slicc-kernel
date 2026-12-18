import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { client, skipLocally, startDev, until } from './cloudflare-fixture/dev.mjs';
import { bundledProcess } from './cloudflare-fixture/process-bundle.mjs';

const config = fileURLToPath(new URL('./cloudflare-fixture/wrangler.json', import.meta.url));

test('a Durable Object lands a write whose flush failed once, with no further write or flush', async (t) => {
  const dev = await startDev(config);
  if (skipLocally(t, dev.skip)) return;
  try {
    const call = client(dev);
    assert.equal(
      (await call('/kernel/boot', { process: await bundledProcess(), persist: true })).status,
      200
    );
    assert.deepEqual(
      await call('/kernel/file-write', { path: '/root/before.txt', data: 'kept\n' }),
      {
        status: 200,
        ok: true,
      }
    );
    assert.deepEqual(await call('/kernel/flush-fault', { times: 1 }), { status: 200, ok: true });
    const failed = await call('/kernel/file-write', { path: '/root/retried.txt', data: 'one\n' });
    assert.equal(failed.code, 'EIO');
    assert.match(failed.thrown, /durability not confirmed.*SQLITE_IOERR/);
    const stored = await until(
      async () => {
        const { files } = await call('/kernel/stored', { name: 'retried.txt' });
        return files.length > 0 && files;
      },
      { timeoutMs: 10_000 }
    );
    assert.deepEqual(stored, [{ size: 4, text: 'one\n' }]);
    assert.deepEqual((await call('/kernel/stored', { name: 'before.txt' })).files, [
      { size: 5, text: 'kept\n' },
    ]);
  } finally {
    await dev.stop();
  }
});

test("a client's request whose flush fails rejects at once with EIO, and its write lands later", async (t) => {
  const dev = await startDev(config);
  if (skipLocally(t, dev.skip)) return;
  try {
    const call = client(dev);
    assert.equal(
      (await call('/kernel/boot', { process: await bundledProcess(), persist: true })).status,
      200
    );
    assert.deepEqual(await call('/kernel/flush-fault', { times: 1 }), { status: 200, ok: true });
    const failed = await call('/kernel/client-write', {
      path: '/root/appended.txt',
      data: 'one\n',
      waitMs: 10_000,
    });
    assert.equal(failed.timeout, undefined, 'the client was never answered');
    assert.equal(failed.code, 'EIO');
    assert.match(failed.error, /durability not confirmed.*SQLITE_IOERR/);
    const stored = await until(
      async () => {
        const { files } = await call('/kernel/stored', { name: 'appended.txt' });
        return files.length > 0 && files;
      },
      { timeoutMs: 10_000 }
    );
    assert.deepEqual(stored, [{ size: 4, text: 'one\n' }]);
  } finally {
    await dev.stop();
  }
});
