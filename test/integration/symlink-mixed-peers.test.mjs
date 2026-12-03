import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { directoryRef } from '../../src/fs/types.ts';
import { ROOT } from '../../src/kernel/cred.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

test('a portable publisher does not send link reservations to an older tab', {
  timeout: 15000,
}, async () => {
  const scope = crypto.randomUUID(),
    name = scope + ':watch',
    tab = crypto.randomUUID(),
    legacy = new BroadcastChannel(name),
    ready = Promise.withResolvers(),
    leave = Promise.withResolvers(),
    asked = [];
  const life = navigator.locks.request(name + ':' + tab, () => {
    ready.resolve();
    return leave.promise;
  });
  await ready.promise;
  legacy.onmessage = ({ data }) => {
    if (data.hello) legacy.postMessage({ here: tab, to: data.hello, renames: true, keeps: true });
    if (data.reserveLink) asked.push(data.reserveLink);
  };
  try {
    const root = memoryRoot();
    root.directoryIdAt = undefined;
    root.createExclusiveChild = undefined;
    const fs = new OpfsFs(root, new MemoryMeta(), scope);
    fs.trackOwners();
    await fs.peers().joined();
    assert.ok(fs.peers().crowded());
    await fs.mkdir('/pub');
    await fs.mkdir('/pub/docs');
    await fs.chmod('/pub/docs', 0o777);
    const ref = (await fs.stat('/pub/docs'))[directoryRef];
    const checkedAs = { cred: { ...ROOT, euid: 12, egid: 12 }, privateGroup: async () => false };
    await fs.symlink('guide', '/pub/docs/checked', undefined, { parent: ref, checkedAs });
    await fs.chmod('/pub', 0o777);
    await fs.symlink('guide', '/pub/docs/plain');
    await fs.symlink('guide', '/pub/docs/reported', undefined, {
      parent: ref,
      checkedAs: 'report',
    });
    await assert.rejects(
      fs.symlink('guide', '/pub/docs/denied', undefined, { parent: ref, checkedAs }),
      { code: 'EACCES' }
    );
    assert.deepEqual(await fs.readdir('/pub/docs'), ['checked', 'plain', 'reported']);
    assert.deepEqual(asked, []);
  } finally {
    leave.resolve();
    await life;
    legacy.close();
  }
});
