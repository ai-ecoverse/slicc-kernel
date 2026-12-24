import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted } from './kernel.mjs';
import { peerTab, sh } from './rename-tabs.mjs';

const chrome = await launch();
after(() => chrome.close());

const TIMEOUT = { timeout: 180_000 };

const as = async (tab, script) =>
  (
    await tab.evaluate(
      (s) => window.kernel.run(['bash', '-c', s], { user: 'cone', cwd: '/' }),
      script
    )
  ).stdout;

test(
  "in OPFS a home outside /home is the user's with the mode asked for, and setHome in one tab counts in both and after a reload",
  TIMEOUT,
  async (t) => {
    const { page } = await booted(chrome, t, { network: false });
    const supports = await page.evaluate(() =>
      ['users-home', 'users-set-home'].map((name) => window.kernel.supports(name))
    );
    assert.deepEqual(supports, [true, true]);
    const other = await peerTab(page);
    await page.evaluate(() =>
      window.kernel.users.add({ name: 'cone', home: '/srv/a/cone', homeMode: 0o710 })
    );
    const stat = "stat -c '%U:%G %a' /srv /srv/a /srv/a/cone";
    for (const tab of [page, other]) {
      assert.equal((await sh(tab, stat)).stdout, 'root:root 755\nroot:root 755\ncone:cone 710\n');
      assert.equal(await as(tab, 'echo ~'), '/srv/a/cone\n');
    }
    const { home } = await page.evaluate(() => window.kernel.users.setHome('cone', '/srv/b'));
    assert.equal(home, '/srv/b');
    const shown =
      'echo ~; while IFS=: read -r u x x x x h x; do [ $u != cone ] || echo $h; done < /etc/passwd; echo $PNPM_HOME';
    const now = '/srv/b\n/srv/b\n/srv/b/.local/share/pnpm\n';
    for (const tab of [page, other]) assert.equal(await as(tab, shown), now);
    await page.goto('/');
    await page.until(() => typeof window.boot === 'function');
    await page.evaluate(() => window.boot({ network: false }));
    assert.equal(await as(page, shown), now);
  }
);
