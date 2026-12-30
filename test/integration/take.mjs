import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { launch as start } from '@ai-ecoverse/slicc-shared-web/harness';

const OLD = 'https://registry.npmjs.org/@ai-ecoverse/slicc-kernel/-/slicc-kernel-1.228.0.tgz';
const COUNT = 48;
const AT_ONCE = 3;
const MINUTES = 20;
const ignore = () => undefined;
const ENDS = {
  closed: (tab) => tab.close(),
  reloaded: (tab) => tab.send('Page.reload'),
  crashed: (tab) => tab.send('Page.crash'),
};
const middle = (sorted, part) => sorted[Math.floor((sorted.length - 1) * part)];
const spread = (list) => {
  const sorted = list.filter((one) => one !== undefined).toSorted((x, y) => x - y);
  return [0, 0.01, 0.5, 0.99, 1].map((part) => Math.round(middle(sorted, part) * 10) / 10);
};

export function measured(how) {
  let chrome;
  let old;
  after(async () => {
    await chrome?.close();
    if (old) await rm(old, { recursive: true, force: true });
  });
  test(`Chrome: a kernel that takes over from a tab that is ${how}`, {
    timeout: 1_700_000,
  }, async (t) => {
    old = await mkdtemp(join(tmpdir(), 'slicc-old-kernel-'));
    await writeFile(join(old, 'k.tgz'), Buffer.from(await (await fetch(OLD)).arrayBuffer()));
    execFileSync('tar', ['-xzf', join(old, 'k.tgz'), '-C', old]);
    chrome = await start({
      roots: [
        ['/dist/', 'dist/'],
        ['/old/', join(old, 'package', 'dist')],
        ['/', 'test/integration/page/'],
      ],
      isolated: true,
      timeout: 60_000,
      coverage: [],
    });
    const page = await chrome.page(t);
    await page.goto('/take.html');
    let next = 0;
    const opened = async () => {
      const tab = await page.tab();
      await tab.goto('/take.html');
      await tab.until(() => window.ready === true);
      return tab;
    };
    async function round(build) {
      const id = `t${next++}`;
      const [ends, takes] = [await opened(), await opened()];
      try {
        await ends.evaluate((...args) => window.begin(...args), build, id, COUNT);
        await takes.evaluate((...args) => window.wait(...args), build, id, COUNT);
        await ends.evaluate((...args) => window.move(...args), id, COUNT);
        await sleep(Math.random() * 120);
        void Promise.resolve(ENDS[how](ends)).catch(ignore);
        return await takes.evaluate((one) => window.took(one), id);
      } catch (err) {
        const at = await Promise.all(
          [ends, takes].map((tab) => tab.evaluate(() => window.phase).catch(() => 'gone'))
        );
        throw new Error(`${build} ${at}: ${err.message}`);
      } finally {
        void ends.close().catch(ignore);
        void takes.close().catch(ignore);
      }
    }
    const got = { old: [], dist: [] };
    const failed = [];
    const until = Date.now() + MINUTES * 60_000;
    const works = await round('dist');
    console.log(`TAKE ${how} first ${JSON.stringify(works).slice(0, 300)}`);
    console.log(`TAKE ${how} first old ${JSON.stringify(await round('old')).slice(0, 300)}`);
    const line = async (from) => {
      for (let n = from; Date.now() < until; n++) {
        const build = n % 2 ? 'old' : 'dist';
        await round(build).then(
          (one) => got[build].push(one),
          (err) => failed.push(err.message)
        );
      }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, (_, i) => line(i)));
    for (const [build, rounds] of Object.entries(got)) {
      const cut = rounds.filter(({ moved }) => moved > 0 && moved < COUNT);
      const sum = {
        rounds: rounds.length,
        cut: cut.length,
        lookMs: spread(cut.map(({ look }) => look)),
        readyMs: spread(rounds.map(({ ready }) => ready)),
        wrongRounds: rounds.filter(({ first }) => first.length > 0).length,
        wrongFiles: rounds.reduce((all, { first }) => all + first.length, 0),
        wrongAfter: rounds.reduce((all, { second }) => all + second, 0),
        uids: [...new Set(rounds.flatMap(({ uids }) => uids))],
      };
      console.log(`TAKE ${how} ${build} ${JSON.stringify(sum)}`);
      for (const one of rounds.filter(({ first }) => first.length > 0).slice(0, 5))
        console.log(`TAKE ${how} ${build} one ${JSON.stringify(one).slice(0, 400)}`);
    }
    console.log(`TAKE ${how} failed ${failed.length} ${[...new Set(failed)].slice(0, 5)}`);
    assert.ok(got.dist.length > 10 && got.old.length > 10);
  });
}
