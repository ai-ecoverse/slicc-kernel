import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { ROOT, userCred } from '../../src/kernel/cred.ts';
import { Launcher } from '../../src/launcher.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { messageWasm } from './cf/message-wasm.mjs';

function setup(t, users = 'off') {
  const fs = new OpfsFs(memoryRoot());
  const l = new Launcher({
    fs,
    users,
    createWorker: () => assert.fail('the stale executable must not start'),
  });
  t.after(() => l.unmountAll());
  return { fs, l };
}

test('exec refuses a new root mounted after resolving the proc link but before opening the image', async (t) => {
  const { fs, l } = setup(t);
  const path = '/tool.wasm';
  await fs.writeFile(path, messageWasm('first').head);
  await fs.chmod(path, 0o755);
  const key = l.cacheKey.bind(l);
  let switched = false;
  t.mock.method(l, 'cacheKey', async (p, ...args) => {
    if (p === path && !switched) {
      switched = true;
      await l.mount({ type: 'tmpfs', source: 'tmpfs', target: '/' });
      await l.fs.writeFile(path, messageWasm('other').head);
      await l.fs.chmod(path, 0o755);
    }
    return key(p, ...args);
  });
  await assert.rejects(l.run(['/proc/self/root/tool.wasm']), { code: 'ENOENT' });
  assert.equal(switched, true);
});

test('an exec planner without a caller pid checks a proc root against its actual viewer', async (t) => {
  const { l } = setup(t, 'enforce');
  const cred = userCred(23, 24);
  const id = await l.heldRoot();
  assert.ok(id);
  t.mock.method(l, 'list', () => [{ pid: 81, tid: 81, cred, root: { id }, dumpable: false }]);
  const path = '/proc/81/root/tool.wasm';
  const guard = (viewer) => l.execGuard(viewer, 0);
  assert.equal((await l.execFile(path, '/', guard(ROOT))).file, '/tool.wasm');
  await assert.rejects(l.execFile(path, '/', guard(cred)), { code: 'EACCES' });
});

test('exec planning uses the target credentials of a sudo grant, not the visible caller entry (#2276)', async (t) => {
  const { l } = setup(t, 'enforce');
  const id = await l.heldRoot();
  const caller = userCred(23, 24);
  const target = { pid: 82, tid: 82, cred: ROOT, root: { id }, dumpable: false };
  let processCred = caller;
  t.mock.method(l, 'list', () => [{ ...target, pid: 81, tid: 81, cred: processCred }, target]);
  const exec = (as, pid = 82) =>
    l.execFile(`/proc/${pid}/root/tool.wasm`, '/', l.execGuard(as, 81), 81);
  assert.equal((await exec(ROOT)).file, '/tool.wasm');
  assert.equal((await exec(caller, 81)).file, '/tool.wasm');
  processCred = ROOT;
  await assert.rejects(exec(caller), { code: 'EACCES' });
  await assert.rejects(exec(caller, 81), { code: 'EACCES' });
});

test('loss and re-grant of the same FSA folder preserve device and directory identity', async (t) => {
  const { l } = setup(t);
  const { source } = await l.mount({ type: 'fsa', source: 'drive', target: '/' });
  const folder = memoryRoot();
  let granted = true;
  folder.queryPermission = async () => (granted ? 'granted' : 'denied');
  const read = folder.getFileHandle.bind(folder);
  t.mock.method(folder, 'getFileHandle', (...args) => {
    if (!granted) throw new DOMException('permission lost', 'NotAllowedError');
    return read(...args);
  });
  await l.insert('/', folder, source);
  const first = await l.heldRoot();
  granted = false;
  await assert.rejects(l.fs.stat('/missing'), { code: 'ENOMEDIUM' });
  granted = true;
  await l.insert('/', folder, source);
  assert.equal(await l.heldRoot(), first);
  const alias = new Proxy(folder, {});
  folder.isSameEntry = async (other) => other === alias;
  await l.insert('/', alias, source);
  assert.equal(await l.heldRoot(), first);
});

test('inserting different FSA media at the same root invalidates its old process-root identity', async (t) => {
  const { l } = setup(t);
  const { source } = await l.mount({ type: 'fsa', source: 'test', target: '/' });
  await l.insert('/', memoryRoot(), source);
  const first = await l.heldRoot();
  assert.ok(first);
  await l.insert('/', memoryRoot(), source);
  l.processRoots.set(81, first);
  t.mock.method(l, 'list', () => [{ pid: 81, tid: 81, ...l.procRoot(81, true) }]);
  await assert.rejects(l.execFile('/proc/81/root/tool.wasm', '/', undefined, 81), {
    code: 'ENOENT',
  });
  const second = await l.heldRoot();
  assert.ok(second);
  assert.notEqual(first, second);
});
