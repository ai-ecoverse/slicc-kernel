import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { launch } from './chrome.mjs';
import { booted } from './kernel.mjs';
import { peerTab } from './rename-tabs.mjs';

const chrome = await launch();
after(() => chrome.close());

const TIMEOUT = { timeout: 300_000 };
const HOME = '/home/cone';
const LIMIT = 20_000;

const sh = (tab, script) =>
  tab.evaluate(
    (s, cwd) => window.kernel.run(['bash', '-c', s], { user: 'cone', cwd }),
    script,
    HOME
  );
const quota = (tab) => tab.evaluate(() => window.kernel.users.quota('cone'));
const setQuota = (tab, bytes) =>
  tab.evaluate((n) => window.kernel.users.setQuota('cone', n), bytes);

async function limited(page) {
  await page.evaluate(() => window.kernel.users.add({ name: 'cone' }));
  await setQuota(page, 0);
  const { used } = await quota(page);
  await setQuota(page, used + LIMIT);
  return used;
}

const race = (tag) =>
  `for i in $(seq 30); do head -c 900 /dev/zero > ${tag}$i 2>/dev/null || rm ${tag}$i; done`;

for (const holdFiles of [false, true])
  test(
    `two tabs never both pass a user's ceiling, and a removed file makes room in both (holdFiles: ${holdFiles})`,
    TIMEOUT,
    async (t) => {
      const { page } = await booted(chrome, t, holdFiles ? { holdFiles } : {});
      assert.equal(await page.evaluate(() => window.kernel.supports('user-quota')), true);
      const other = await peerTab(page, { holdFiles });
      const base = await limited(page);
      assert.deepEqual(await quota(other), { limit: base + LIMIT, used: base });
      const [a, b] = await Promise.all([sh(page, race('a')), sh(other, race('b'))]);
      const kept = Number((await sh(page, 'ls -d a* b* | wc -l')).stdout);
      assert.equal(kept, Math.floor(LIMIT / 900), JSON.stringify([a, b]));
      assert.deepEqual(await quota(other), { limit: base + LIMIT, used: base + kept * 900 });
      const over = await sh(other, 'dd if=/dev/zero of=big bs=1000 count=9');
      assert.match(over.stderr, /uota exceeded/);
      assert.equal((await sh(other, 'rm -f big a* b*')).status, 0);
      const fits = await sh(page, `head -c ${LIMIT} /dev/zero > whole && stat -c %s whole`);
      assert.equal(fits.stdout, `${LIMIT}\n`, fits.stderr);
      assert.equal((await quota(other)).used, base + LIMIT);
    }
  );

test(
  'a tab that goes away while it writes leaves no space lost, and a reload keeps the ceiling',
  TIMEOUT,
  async (t) => {
    const { page } = await booted(chrome, t);
    const other = await peerTab(page);
    const base = await limited(page);
    await other.evaluate((cwd) => {
      const script = 'while :; do head -c 700 /dev/zero > loop; rm loop; done';
      void window.kernel.run(['bash', '-c', script], { user: 'cone', cwd });
    }, HOME);
    await sleep(500);
    await other.evaluate(() => window.kernel.terminate());
    await sh(page, 'until rm -f loop && [ ! -e loop ]; do :; done');
    const fits = await sh(page, `head -c ${LIMIT} /dev/zero > whole && stat -c %s whole`);
    assert.equal(fits.stdout, `${LIMIT}\n`, fits.stderr);
    await page.goto('/');
    await page.until(() => typeof window.boot === 'function');
    await page.evaluate(() => window.boot({}));
    assert.match((await sh(page, 'echo x > more')).stderr, /uota exceeded/);
    assert.deepEqual(await quota(page), { limit: base + LIMIT, used: base + LIMIT });
  }
);
