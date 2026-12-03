import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted } from './kernel.mjs';
import { tab } from './locks-tabs.mjs';

const chrome = await launch();
after(() => chrome.close());

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(sh, path, ms) {
  for (let waited = 0; waited < ms; waited += 50) {
    if ((await sh(`test -e ${path}`)).status === 0) return true;
    await delay(50);
  }
  return false;
}

test('a signal ends a flock() or F_SETLKW that a tab was blocked in when it became the leader (FixLeadSignals, docs/models/LockService.tla)', {
  timeout: 180_000,
}, async (t) => {
  const first = await booted(chrome, t);
  await first.page.evaluate(
    (n) => window.copyTree('fixtures/flocktest/', 'node_modules/flocktest/', n),
    ['package.json', 'bin/flocktest.wasm']
  );
  const second = await tab(first.page);
  await second.sh('rm -f g.* && : > g.lock && : > h.lock');
  const run = second.sh(
    [
      'flocktest open 0 rw g.lock flock 0 ex open 1 rw h.lock fcntl 1 w touch g.held await g.go &',
      'flocktest await g.held trap open 0 rw g.lock flock 0 ex say flocked &',
      'f=$!',
      'flocktest await g.held trap open 0 rw h.lock fcntlw 0 w say fcntled &',
      'r=$!',
      'flocktest await g.kill',
      'kill -USR1 $f',
      'kill -USR1 $r',
      'wait $f $r',
      'touch g.done',
      'wait',
    ].join('\n')
  );
  assert.ok(await until(second.sh, 'g.held', 20_000), 'the holder never took its locks');
  await delay(1000);
  await first.page.close();
  await delay(2000);
  await second.sh('touch g.kill');
  const interrupted = await until(second.sh, 'g.done', 5000);
  await second.sh('touch g.go');
  const out = await run;
  assert.deepEqual(out.stdout.split('\n').filter(Boolean).sort(), [
    'fcntl ok',
    'fcntled',
    'fcntlw EINTR',
    'flock EINTR',
    'flock ok',
    'flocked',
  ]);
  assert.ok(interrupted, 'the signals ended the waits before the holder let go');
});
