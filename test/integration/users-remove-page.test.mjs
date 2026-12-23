import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted } from './kernel.mjs';

const chrome = await launch();
after(() => chrome.close());

async function second(page) {
  const tab = await page.tab();
  await tab.goto('/');
  await tab.until(() => typeof window.boot === 'function');
  await tab.evaluate(() => window.boot({ network: false }));
  return tab;
}

const begin = (tab, user) =>
  tab.evaluate(
    (as) =>
      new Promise((resolve) => {
        const script = "trap '' TERM HUP INT; echo up; while :; do :; done";
        window.ends ??= {};
        window.kernel
          .run(['bash', '-c', script], { cwd: '/', user: as, onStdout: () => resolve() })
          .then((end) => {
            window.ends[as] = end.signal ?? end.status;
          });
      }),
    user
  );
const ends = (tab) => tab.evaluate(() => window.ends);
const add = (tab, name) => tab.evaluate((n) => window.kernel.users.add({ name: n }), name);

test('of two tabs on one origin, removing a user in one stops its programs in both, deletes its crontab and keeps its uid from both', async (t) => {
  const { page, run } = await booted(chrome, t, { network: false });
  assert.equal(await page.evaluate(() => window.kernel.supports('users-remove')), true);
  const { uid } = await add(page, 'cone');
  const script = "echo '* * * * * echo hi' | crontab -";
  assert.equal((await run(['bash', '-c', script], { cwd: '/', user: 'cone' })).status, 0);
  const other = await second(page);
  await begin(page, 'cone');
  await begin(other, 'cone');
  await begin(other, 'root');
  assert.equal(await page.evaluate(() => window.kernel.users.remove('cone')), true);
  await page.until(() => window.ends?.cone);
  await other.until(() => window.ends?.cone);
  assert.deepEqual(await ends(page), { cone: 'SIGKILL' });
  assert.deepEqual(await ends(other), { cone: 'SIGKILL' });
  assert.equal(
    await page.evaluate(() => window.opfs.exists('/var/spool/cron/crontabs/cone')),
    false
  );
  assert.equal((await add(other, 'cone')).uid, uid + 1);
  assert.equal((await add(page, 'dot')).uid, uid + 2);
});

test('while a kernel too old to stop programs shares the root, removing a user fails and changes nothing', async (t) => {
  const { page } = await booted(chrome, t, { network: false });
  await add(page, 'cone');
  await begin(page, 'cone');
  const removed = await page.evaluate(async () => {
    const { held } = await navigator.locks.query();
    const alive = held.find(({ name }) => name.startsWith('slicc-locks-alive:')).name;
    const older = alive.slice(0, alive.lastIndexOf(':') + 1) + crypto.randomUUID();
    const leave = Promise.withResolvers();
    await new Promise((resolve) => {
      navigator.locks.request(older, () => {
        resolve();
        return leave.promise;
      });
    });
    const refused = await window.kernel.users.remove('cone').catch((err) => err.code);
    const kept = (await window.kernel.users.list()).some(({ name }) => name === 'cone');
    const running = window.ends?.cone === undefined;
    leave.resolve();
    return { refused, kept, running, later: await window.kernel.users.remove('cone') };
  });
  assert.deepEqual(removed, { refused: 'EBUSY', kept: true, running: true, later: true });
});
