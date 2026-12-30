import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { launch } from './chrome.mjs';

const LANES = [5, 20, 60];
const AT_ONCE = 4;
const TIMEOUT = { timeout: 1_560_000 };
const ignore = () => undefined;
const ENDS = {
  closed: (tab) => tab.close(),
  crashed: (tab) => tab.send('Page.crash'),
  reloaded: (tab) => tab.send('Page.reload'),
};
const FINE = {
  'removes its folder': ['NotFoundError'],
};

async function opened(page) {
  const tab = await page.tab();
  await tab.goto('/late-over.html');
  await tab.until(() => window.ready === true);
  return tab;
}

export function measured(how, minutes) {
  let chrome;
  after(() => chrome?.close());
  test(
    `Chrome: what a write does whose tab is ${how}, when another tab has changed the name`,
    TIMEOUT,
    async (t) => {
      chrome = await launch([], { timeout: 40_000 });
      const page = await chrome.page(t);
      await page.goto('/late-over.html');
      await page.until(() => window.ready === true);
      const home = how === 'worker' ? await opened(page) : undefined;
      let next = 0;

      async function round(lanes, by, control) {
        const id = `o${next++}`;
        const tab = home ?? (await opened(page));
        const failed = (what) => (err) => {
          throw new Error(`${what} ${by} ${lanes}: ${err.message}`);
        };
        await tab
          .evaluate((...args) => window.start(...args), id, lanes, by, control)
          .catch(failed('start'));
        await page.evaluate((one) => window.watch(one), id).catch(failed('watch'));
        await sleep(control ? 300 : Math.random() * 40);
        if (home) await tab.evaluate((one) => window.stop(one), id);
        else void Promise.resolve(ENDS[control ? 'closed' : how](tab)).catch(ignore);
        const got = await page.evaluate((one) => window.watched(one), id).catch(failed('watched'));
        if (!home) void tab.close().catch(ignore);
        return { ...got, by, lanes };
      }

      const sums = new Map();
      const note = ({ files, by }, load) => {
        for (const { what, at, failed, refused, seen } of files) {
          const key = `${load} ${by} | ${what}`;
          const sum = sums.get(key) ?? {
            files: 0,
            failed: 0,
            waited: 0,
            late: 0,
            partly: 0,
            ms: [],
            ats: [],
            refused: {},
            one: [],
          };
          sums.set(key, sum);
          sum.files++;
          for (const name of refused) sum.refused[name] = (sum.refused[name] ?? 0) + 1;
          if (refused.length > 0) sum.waited++;
          if (failed) {
            sum.failed++;
            continue;
          }
          sum.ats.push(at);
          const fine = FINE[what] ?? ['new'];
          const bad = seen.filter(({ is }) => !fine.includes(is));
          const old = bad.filter(({ is }) => is === 'old' || is === 'mixed');
          if (old.length > 0) {
            sum.late++;
            sum.ms.push(old[0].at);
          } else if (bad.length > 0) sum.partly++;
          if (bad.length > 0 && sum.one.length < 6) sum.one.push({ at, seen: seen.slice(0, 5) });
        }
      };

      const control = await round(20, 'stream', true);
      const seen = control.files.filter(
        ({ failed, seen: list }) => failed || list.some(({ is }) => is === 'old')
      );
      console.log(`OVER ${how} control: ${seen.length} of ${control.files.length}`);

      const failures = [];
      for (const load of ['quiet', 'busy']) {
        const busy = load === 'busy' ? await opened(page) : undefined;
        await busy?.evaluate(() => window.busy());
        const ends = Date.now() + (minutes * 60_000) / 2;
        let n = 0;
        let rounds = 0;
        const line = async () => {
          while (Date.now() < ends) {
            const by = n % 3 === 2 ? 'handle' : 'stream';
            await round(LANES[Math.floor(n++ / 3) % LANES.length], by, false).then(
              (got) => {
                rounds++;
                note(got, load);
              },
              (err) => failures.push(err.message)
            );
          }
        };
        await Promise.all(Array.from({ length: AT_ONCE }, line));
        await busy?.close();
        console.log(`OVER ${how} ${load} rounds ${rounds}`);
        assert.ok(rounds > 10);
      }
      for (const [key, { ms, ats, one, ...sum }] of sums) {
        const sorted = ats.toSorted((x, y) => x - y);
        const acted = [0, 0.5, 0.99, 1].map(
          (part) => sorted[Math.floor((sorted.length - 1) * part)]
        );
        const latest = ms.toSorted((x, y) => y - x).slice(0, 5);
        console.log(`OVER ${how} ${key} ${JSON.stringify({ ...sum, acted, latest })}`);
        for (const each of one) console.log(`OVER ${how} ${key} one ${JSON.stringify(each)}`);
      }
      console.log(`OVER ${how} failed ${failures.length} ${[...new Set(failures)].slice(0, 5)}`);
    }
  );
}
