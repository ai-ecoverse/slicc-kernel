import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { launch } from './chrome.mjs';
import { booted } from './kernel.mjs';

const TIMEOUT = { timeout: 1_200_000 };
const QUOTA_AGES_MS = 31_000;
const KIB = 1024;

async function prepared(chrome, t) {
  const { page, bash } = await booted(chrome, t);
  const origin = await page.evaluate(() => location.origin);
  const set = (quotaSize) =>
    page.send('Storage.overrideQuotaForOrigin', { origin, ...(quotaSize && { quotaSize }) });
  const usage = () => page.evaluate(async () => (await navigator.storage.estimate()).usage);
  const leave = async (room) => set((await usage()) + room);
  const sh = (script) => bash(script, { cwd: '/tmp/q' });
  await bash('mkdir /tmp/q; cd /tmp/q; umask 077; echo text > key', { cwd: '/' });
  return { page, sh, set, leave, usage };
}

const TRIES = {
  copy: (name) => `cp key ${name}`,
  redirect: (name) => `umask 077; echo text > ${name}`,
};

async function kindOf(sh, name, first, script) {
  const seen = await sh(`stat -c %s ${name}`);
  const second = await sh(script);
  const now = (await sh(`stat -c %a ${name}; cat ${name}`)).stdout;
  if (first.status === 0) return 'A';
  if (seen.status !== 0) return second.status === 0 ? 'B' : 'F';
  if (second.status !== 0) return 'E';
  return now === '600\ntext\n' ? 'C' : 'D';
}

const counted = (kinds) => JSON.stringify(Object.groupBy(kinds, (kind) => kind.slice(-1)));

export const MEASURES = {
  async raw(chrome, t) {
    const { page, set, leave } = await prepared(chrome, t);
    await leave(4 * KIB);
    await sleep(QUOTA_AGES_MS);
    const said = [];
    for (let room = 0; room <= 1536; room += 32) {
      await leave(room);
      const got = await page.evaluate(async (name) => {
        const dir = await navigator.storage.getDirectory();
        const before = (await navigator.storage.estimate()).usage;
        const file = await dir.getFileHandle(name, { create: true }).then(
          () => 'y',
          (err) => err.name
        );
        const between = (await navigator.storage.estimate()).usage;
        window.rows ??= await new Promise((resolve, reject) => {
          const opening = indexedDB.open('rows');
          opening.onupgradeneeded = () => opening.result.createObjectStore('rows');
          opening.onsuccess = () => resolve(opening.result);
          opening.onerror = () => reject(opening.error);
        }).catch((err) => err.name);
        if (typeof window.rows === 'string') return [file, window.rows];
        const row = await new Promise((resolve) => {
          const tx = window.rows.transaction('rows', 'readwrite');
          tx.objectStore('rows').put({ path: `/tmp/q/${name}`, mode: 384, uid: 1000 }, name);
          tx.oncomplete = () => resolve('y');
          tx.onabort = () => resolve(tx.error?.name ?? 'abort');
        });
        const end = (await navigator.storage.estimate()).usage;
        return [file, row, between - before, end - between];
      }, `raw-${room}`);
      said.push(`${room} ${got.join(' ')}`);
    }
    await set();
    t.diagnostic(said.join('; '));
  },

  async steps(chrome, t) {
    const { sh, set, leave } = await prepared(chrome, t);
    for (const [what, script] of Object.entries(TRIES)) {
      await leave(4 * KIB);
      await sleep(QUOTA_AGES_MS);
      const first = new Map();
      for (let room = 0; room <= 3 * KIB; room += 64) {
        await leave(room);
        first.set(`${what}-${room}`, await sh(script(`${what}-${room}`)));
      }
      await set();
      const kinds = [];
      for (const [name, r] of first)
        kinds.push(`${name} ${await kindOf(sh, name, r, script(name))}`);
      t.diagnostic(counted(kinds));
    }
  },

  async filled(chrome, t) {
    const { sh, set, leave } = await prepared(chrome, t);
    const kinds = [];
    for (const wait of [0, QUOTA_AGES_MS])
      for (const size of [512, 1000, 4096, 10_000, 65_536, 'seq'])
        for (const [what, script] of Object.entries(TRIES)) {
          const name = `${what}-${wait}-${size}`;
          await leave(1024 * KIB);
          const fill =
            size === 'seq'
              ? 'seq 1 1000000 > big'
              : `dd if=/dev/zero of=big bs=${size} count=${Math.ceil((2048 * KIB) / size)}`;
          const filled = await sh(fill);
          assert.notEqual(filled.status, 0, filled.stderr);
          await sleep(wait);
          const first = await sh(script(name));
          assert.equal((await sh('rm big')).status, 0);
          kinds.push(`${name} ${await kindOf(sh, name, first, script(name))}`);
        }
    await set();
    t.diagnostic(counted(kinds));
  },

  async many(chrome, t) {
    const { sh, set, leave } = await prepared(chrome, t);
    for (const [what, script] of Object.entries(TRIES)) {
      await leave(4 * KIB);
      await sleep(QUOTA_AGES_MS);
      const last = [];
      for (let round = 0; round < 24; round++) {
        await leave(1536 + round * 97);
        const loop = `for i in {1..300}; do ( ${script(`${what}-${round}-$i`)} ) || { echo $i; break; }; done`;
        last.push(`${what}-${round}-${(await sh(loop)).stdout.trim()}`);
      }
      await set();
      const kinds = [];
      for (const name of last)
        kinds.push(`${name} ${await kindOf(sh, name, { status: 1 }, script(name))}`);
      t.diagnostic(counted(kinds));
    }
  },
};

export function measured(name) {
  test(`a small quota, measured: ${name}`, TIMEOUT, async (t) => {
    const chrome = await launch();
    after(() => chrome.close());
    await MEASURES[name](chrome, t);
  });
}
