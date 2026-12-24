import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted } from './kernel.mjs';

const chrome = await launch();
after(() => chrome.close());

const TIMEOUT = { timeout: 300_000 };
const MIB = 1024 * 1024;
const BLOCK = 64 * 1024;
const NO_SPACE = /No space left on device/;

const GROW = `export default async function main(ctx) {
  const [, how, path] = ctx.argv;
  const said = [];
  const tried = async (what, op) => {
    try { await op(); said.push(what); } catch (err) { said.push(what + ' ' + err.code); }
  };
  const flags = { write: true, create: true };
  const file = how === 'sync' ? ctx.sync.open(path, flags) : await ctx.open(path, flags);
  let at = 0;
  await tried('write', async () => {
    const bytes = new Uint8Array(${BLOCK}).fill(7);
    while (at < ${16 * MIB}) at += await file.write(at, bytes);
  });
  await tried('sync', () => file.sync());
  await tried('close', () => file.close());
  await ctx.write(1, JSON.stringify({ said: said.join(', '), at, size: (await ctx.fs.stat(path)).size }));
}`;

async function limits(page) {
  const origin = await page.evaluate(() => location.origin);
  const set = (quotaSize) =>
    page.send('Storage.overrideQuotaForOrigin', { origin, ...(quotaSize && { quotaSize }) });
  return {
    off: () => set(),
    leave: async (room) =>
      set((await page.evaluate(async () => (await navigator.storage.estimate()).usage)) + room),
    full: () => set(1),
  };
}

for (const holdFiles of [false, true])
  test(
    `in OPFS the write that does not fit gets ENOSPC, and a file has exactly what was reported stored (holdFiles: ${holdFiles})`,
    TIMEOUT,
    async (t) => {
      const { page, bash, run } = await booted(chrome, t, { holdFiles });
      const disk = await limits(page);
      const sh = async (script) => {
        const r = await bash(script, { cwd: '/tmp' });
        t.diagnostic(`${script}: ${JSON.stringify(r)}`);
        return r;
      };
      await page.evaluate(async (source) => {
        await window.opfs.write(
          'node_modules/grow/package.json',
          JSON.stringify({
            name: 'grow',
            slicc: { commands: { grow: { abi: 'js', module: 'main.mjs' } } },
          })
        );
        await window.opfs.write('node_modules/grow/main.mjs', source);
      }, GROW);
      assert.equal((await sh('echo kept > old')).status, 0);

      await disk.leave(4 * MIB);
      for (const how of [`of=big bs=${BLOCK}`, `bs=${BLOCK} > big`]) {
        const dd = await sh(`dd if=/dev/zero count=256 ${how}`);
        assert.match(dd.stderr, NO_SPACE, how);
        const stored = Number(/^(\d+)\+0 records out$/m.exec(dd.stderr)?.[1]) * BLOCK;
        assert.ok(stored > 0 && stored <= 5 * MIB, dd.stderr);
        assert.equal((await sh('stat -c %s big')).stdout, `${stored}\n`, dd.stderr);
        assert.equal((await sh('rm big')).status, 0);
      }
      const cut = await sh('truncate -s 64M cut');
      assert.equal(cut.status, 1);
      assert.match(cut.stderr, NO_SPACE);
      assert.equal((await sh('stat -c %s cut; rm cut')).stdout, '0\n');
      for (const how of ['async', 'sync']) {
        const js = await run(['grow', how, '/tmp/js'], { cwd: '/' });
        t.diagnostic(`grow ${how}: ${JSON.stringify(js)}`);
        const { said, at, size } = JSON.parse(js.stdout);
        assert.deepEqual([said, size], ['write ENOSPC, sync, close', at], js.stderr);
        assert.equal((await sh('rm js')).status, 0);
      }

      await disk.full();
      for (const script of [
        'echo hello > new',
        'echo hello >> new',
        'echo more >> old',
        'cp old new',
      ]) {
        const r = await sh(script);
        assert.equal(r.status, 1, `${script}: ${r.stderr}`);
        assert.match(r.stderr, NO_SPACE, script);
      }
      assert.equal((await sh('cat old')).stdout, 'kept\n');

      await disk.off();
      assert.deepEqual(
        [(await sh('echo hello > new; cat new; sync new')).stdout, (await sh('ls -a /')).status],
        ['hello\n', 0]
      );
    }
  );

test(
  'with room to spare a program that writes a little at a time still stores a lot at once',
  TIMEOUT,
  async (t) => {
    const { page, bash, list } = await booted(chrome, t, { worker: '/store-count-worker.js' });
    const crashed = '.slicc-room-00000000-0000-4000-8000-000000000001';
    await page.evaluate((name) => window.opfs.write(name, ''), crashed);
    const mine = await bash('echo mine > .slicc-room; ls -A', { cwd: '/' });
    assert.deepEqual(
      mine.stdout.split('\n').filter((name) => name.includes('room')),
      ['.slicc-room'],
      mine.stderr
    );
    const wrote = await bash(
      'dd if=/dev/zero of=many bs=1000 count=4000; seq 1 200000 > lines; stat -c %s many lines',
      { cwd: '/tmp' }
    );
    assert.equal(wrote.stdout, '4000000\n1288895\n', wrote.stderr);
    const stores = await page.evaluate(
      () =>
        new Promise((resolve) => {
          const counts = new BroadcastChannel('store-count');
          counts.onmessage = ({ data }) => resolve(data);
          counts.postMessage('');
        })
    );
    t.diagnostic(`writes that reached OPFS: ${JSON.stringify(stores)}`);
    assert.ok(stores.many < 1000, `${stores.many} of 4000 writes`);
    assert.ok(stores.lines < 400, `${stores.lines} of 1259 writes`);
    assert.deepEqual(
      (await list('')).filter((name) => name.startsWith('.slicc-room')),
      ['.slicc-room']
    );
    assert.equal((await bash('cat .slicc-room', { cwd: '/' })).stdout, 'mine\n');
  }
);
