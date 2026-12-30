import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { launch } from './chrome.mjs';

const LANES = [1, 8, 64, 1];
const AT_ONCE = 4;
const TIMEOUT = { timeout: 1_560_000 };
const ignore = () => undefined;

const ENDS = {
  closed: (tab) => tab.close(),
  crashed: (tab) => tab.send('Page.crash'),
  reloaded: (tab) => tab.send('Page.reload'),
};

async function opened(page) {
  const tab = await page.tab();
  await tab.goto('/late-write.html');
  await tab.until(() => window.ready === true);
  return tab;
}

const middle = (sorted, part) => sorted[Math.floor((sorted.length - 1) * part)];

export function measured(how, minutes) {
  let chrome;
  after(() => chrome?.close());
  test(`Chrome: when a write lands whose tab is ${how}`, TIMEOUT, async (t) => {
    chrome = await launch();
    const page = await chrome.page(t);
    await page.goto('/late-write.html');
    await page.until(() => window.ready === true);
    const agent = await page.evaluate(() => navigator.userAgent);
    console.log(`WRITE ${how} ${agent}`);
    const home = how === 'worker' ? await opened(page) : undefined;
    let next = 0;

    async function round(lanes, control) {
      const id = `m${next++}`;
      const tab = home ?? (await opened(page));
      await tab.evaluate((...args) => window.start(...args), id, lanes, control);
      await page.evaluate((one) => window.watch(one), id);
      await sleep(control ? 300 : Math.random() * 40);
      let ended = { flying: 0, errors: [] };
      if (home) ended = await tab.evaluate((one) => window.stop(one), id);
      else void Promise.resolve(ENDS[control ? 'closed' : how](tab)).catch(ignore);
      const got = await page.evaluate((one) => window.watched(one), id);
      if (!home) void tab.close().catch(ignore);
      return { ...got, ...ended, lanes };
    }

    const control = await round(8, true);
    console.log(`WRITE ${how} control: ${control.late.length} seen, ${control.looks} looks`);
    assert.ok(control.late.length > 0, 'a move after the lock is seen');

    for (const load of ['quiet', 'busy']) {
      const busy = load === 'busy' ? await opened(page) : undefined;
      await busy?.evaluate(() => window.busy());
      const ends = Date.now() + (minutes * 60_000) / 2;
      const rounds = [];
      const failed = [];
      const line = async () => {
        while (Date.now() < ends)
          await round(LANES[rounds.length % LANES.length], false).then(
            (got) => rounds.push(got),
            (err) => failed.push(err.message)
          );
      };
      await Promise.all(Array.from({ length: AT_ONCE }, line));
      for (const lanes of new Set(LANES)) {
        const some = rounds.filter((one) => one.lanes === lanes);
        const all = some.flatMap((one, i) => one.late.map((each) => ({ ...each, round: i })));
        const late = all.filter((one) => !one.made);
        const by = late.map((one) => one.by).toSorted((x, y) => x - y);
        const firsts = some.map((one) => one.first).toSorted((x, y) => x - y);
        const sum = {
          rounds: some.length,
          tries: some.length * lanes,
          flying: some.reduce((all, one) => all + one.flying, 0),
          late: late.length,
          made: all.length - late.length,
          lateRounds: new Set(late.map((one) => one.round)).size,
          lateMs: by.length ? [by[0], middle(by, 0.5), middle(by, 0.99), by.at(-1)] : [],
          afterFirstLook: late.filter((one) => one.look > 2).length,
          firstLookMs: [middle(firsts, 0.5), firsts.at(-1)],
          looks: middle(
            some.map((one) => one.looks).toSorted((x, y) => x - y),
            0.5
          ),
          errors: [...new Set(some.flatMap((one) => one.errors))],
          twice: some.reduce((all, one) => all + one.twice.length, 0),
        };
        console.log(`WRITE ${how} ${load} lanes=${lanes} ${JSON.stringify(sum)}`);
        const seen = new Map(late.toSorted((x, y) => x.by - y.by).map((one) => [one.round, one]));
        const last = [...seen.values()].toSorted((x, y) => y.by - x.by).slice(0, 40);
        for (const one of last) console.log(`WRITE ${how} ${load} one ${JSON.stringify(one)}`);
      }
      console.log(
        `WRITE ${how} ${load} failed ${failed.length} ${[...new Set(failed)].slice(0, 5)}`
      );
      assert.ok(rounds.length > 20, `${rounds.length} rounds`);
      await busy?.close();
    }
  });
}
