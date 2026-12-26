import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted } from './kernel.mjs';
import { peerTab } from './rename-tabs.mjs';

const chrome = await launch();
after(() => chrome.close());

const TIMEOUT = { timeout: 300_000 };

const cone = (tab, script) =>
  tab.evaluate(
    (s) =>
      window.kernel.run(['bash', '-c', s], { user: 'cone', cwd: '/home/cone' }).then(
        ({ status, stdout, stderr }) => ({ status, stdout, stderr }),
        (err) => err.code
      ),
    script
  );
const nproc = (tab) => tab.evaluate(() => window.kernel.users.nproc('cone'));
const setNproc = (tab, programs) =>
  tab.evaluate(
    (n) =>
      window.kernel.users.setNproc('cone', n).then(
        () => 'set',
        (err) => err.code
      ),
    programs
  );
const addCone = (tab) => tab.evaluate(() => window.kernel.users.add({ name: 'cone' }));

const starts = (tab, count) =>
  tab.evaluate((n) => {
    const script = 'trap "exit 0" TERM; echo up; while :; do :; done';
    const options = { user: 'cone', cwd: '/home/cone' };
    window.programs ??= [];
    return Promise.all(
      Array.from(
        { length: n },
        () =>
          new Promise((resolve) => {
            const terminal = window.kernel.openTerminal(['bash', '-c', script], {
              ...options,
              onData: () => resolve('up'),
            });
            terminal.then(
              (t) => window.programs.push(t),
              (err) => resolve(err.code)
            );
          })
      )
    );
  }, count);
const ends = (tab, count) =>
  tab.evaluate(async (n) => {
    const ended = window.programs.splice(0, n);
    for (const terminal of ended) terminal.signal('SIGKILL');
    await Promise.all(ended.map((terminal) => terminal.exited));
  }, count);
const up = (results) => results.filter((result) => result === 'up').length;

test(
  'two tabs share one ceiling: together they never start more, and each sees the same count',
  TIMEOUT,
  async (t) => {
    const { page } = await booted(chrome, t, { network: false });
    assert.equal(await page.evaluate(() => window.kernel.supports('user-nproc')), true);
    const other = await peerTab(page);
    await addCone(page);
    assert.equal(await nproc(other), undefined);
    assert.equal(up(await starts(other, 1)), 1);
    assert.equal(await setNproc(page, 3), 'set');
    for (const tab of [page, other]) assert.deepEqual(await nproc(tab), { limit: 3, used: 1 });

    const [a, b] = await Promise.all([starts(page, 4), starts(other, 4)]);
    assert.equal(up(a) + up(b), 2, JSON.stringify([a, b]));
    assert.equal([...a, ...b].filter((result) => result === 'EAGAIN').length, 6);
    for (const tab of [page, other]) {
      assert.deepEqual(await nproc(tab), { limit: 3, used: 3 });
      assert.equal(await cone(tab, 'true'), 'EAGAIN');
    }
    await ends(other, 1);
    const alone = await cone(page, '/usr/bin/true; :');
    assert.match(alone.stderr, /true: Resource temporarily unavailable/);
    assert.equal((await cone(other, 'exec /usr/bin/id -un')).stdout, 'cone\n');
    assert.deepEqual(await nproc(page), { limit: 3, used: 2 });
  }
);

test(
  'a tab that is closed gives its places back, and a reload keeps the ceiling',
  TIMEOUT,
  async (t) => {
    const { page } = await booted(chrome, t, { network: false });
    const other = await peerTab(page);
    await addCone(page);
    assert.equal(await setNproc(page, 2), 'set');
    assert.equal(up(await starts(other, 2)), 2);
    assert.equal(await cone(page, 'true'), 'EAGAIN');
    await other.close();
    await page.until(() => window.kernel.users.nproc('cone').then(({ used }) => used === 0));
    assert.equal((await cone(page, '/usr/bin/true')).status, 0);
    await page.goto('/');
    await page.until(() => typeof window.boot === 'function');
    await page.evaluate(() => window.boot({ network: false }));
    assert.deepEqual(await nproc(page), { limit: 2, used: 0 });
    assert.equal(up(await starts(page, 3)), 2);
  }
);

test(
  'while a kernel too old to count programs shares the root, setting a ceiling fails and changes nothing',
  TIMEOUT,
  async (t) => {
    const { page } = await booted(chrome, t, { network: false });
    await addCone(page);
    await page.evaluate(async () => {
      const { held } = await navigator.locks.query();
      const alive = held.find(({ name }) => name.startsWith('slicc-locks-alive:')).name;
      const older = alive.slice(0, alive.lastIndexOf(':') + 1) + crypto.randomUUID();
      const leave = Promise.withResolvers();
      window.leave = leave.resolve;
      await new Promise((resolve) => {
        navigator.locks.request(older, () => {
          resolve();
          return leave.promise;
        });
      });
    });
    assert.equal(await setNproc(page, 1), 'EBUSY');
    assert.equal(await nproc(page), undefined);
    assert.equal((await cone(page, '/usr/bin/true')).status, 0);
    await page.evaluate(() => window.leave());
    assert.equal(await setNproc(page, 1), 'set');
    assert.match((await cone(page, '/usr/bin/true; :')).stderr, /Resource temporarily unavailable/);
  }
);
