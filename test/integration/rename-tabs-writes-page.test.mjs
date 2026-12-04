import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { launch } from './chrome.mjs';
import { booted, installPackage, ok } from './kernel.mjs';
import {
  acks,
  kernelIn,
  PEER_WORKER,
  peerTab,
  sh,
  steer,
  tree,
  whole,
  wholeAs,
} from './rename-tabs.mjs';

import { killed, listen, probeCount, probed, probeWorker } from './survivor-probes.mjs';
import { survivorView } from './survivor-view.mjs';

const chrome = await launch();
after(() => chrome.close());

const FILES = 120;
const BIG = 400;
const KILLS = Number(process.env.RENAME_KILLS ?? 8);

const WRITER = (dir) =>
  [
    'import os',
    `fd = os.open('${dir}/a/log', os.O_WRONLY | os.O_CREAT | os.O_APPEND)`,
    'n = 0',
    "pad = 'x' * 65536",
    'end = None',
    'try:',
    '    while n < 4000:',
    "        os.write(fd, f'{n} {pad}\\n'.encode())",
    '        n += 1',
    `        if end is None and os.path.exists('${dir}/moved'): end = n + 200`,
    '        if end is not None and n >= end: break',
    "    print(n, 'ok')",
    'except OSError as e:',
    "    print(n, 'errno', e.errno)",
  ].join('\n');

async function written(page, other, dir) {
  await sh(page, `rm -f ${dir}/moved`);
  assert.deepEqual(await sh(page, tree(dir, FILES)), ok('made\n'));
  await other.evaluate((s) => {
    window.writeRun = window.kernel.run(['python3', '-c', s], { cwd: '/' });
  }, WRITER(dir));
  for (;;) {
    const r = await sh(page, `[ -s ${dir}/a/log ] && echo yes || echo no`);
    if (r.stdout === 'yes\n') break;
  }
  const began = performance.now();
  const moved = await sh(page, `mv ${dir}/a ${dir}/b 2>&1; echo "mv $?"; : > ${dir}/moved`);
  const took = performance.now() - began;
  const wrote = await other.evaluate(() => window.writeRun);
  assert.equal(wrote.status, 0, wrote.stderr);
  const [n, outcome, errno] = wrote.stdout.trim().split(' ');
  const where = moved.stdout.startsWith('mv 0') ? 'b' : 'a';
  const r = await sh(
    page,
    `cd ${dir} && wc -l < ${where}/log; cut -d' ' -f1 ${where}/log | sort -n -u | wc -l; tail -1 ${where}/log | cut -d' ' -f1; [ -e ${where === 'b' ? 'a' : 'b'} ] && echo both || echo one`
  );
  const lines = r.stdout.trim().split('\n');
  assert.deepEqual(
    lines,
    [n, n, String(Number(n) - 1), 'one'],
    `every write that returned success is at ${where}/log: ${JSON.stringify({ moved, wrote })}`
  );
  assert.ok(outcome === 'ok' || (outcome === 'errno' && errno === '44'), wrote.stdout);
  const seen = await sh(other, whole(dir));
  assert.ok(wholeAs(FILES)(seen.stdout), seen.stdout);
  return { moved: moved.stdout, took, outcome };
}

test("a peer tab's writes through an open descriptor are never lost silently while its directory is renamed, also when the peer is slow or stuck (#1140)", {
  timeout: 1_500_000,
}, async (t) => {
  const { page } = await booted(chrome, t);
  await installPackage(page, 'wasm-coreutils');
  await installPackage(page, 'wasix-python', { skip: /^lib\/libpython[^/]*\.a$/ });
  const other = await peerTab(page, { worker: PEER_WORKER });
  const plain = await written(page, other, '/root/rw1');
  assert.match(plain.moved, /^mv 0/);
  await steer(other, { noticeDelay: 1500 });
  const slow = await written(page, other, '/root/rw2');
  assert.match(slow.moved, /^mv 0/);
  const waited = await acks(page);
  assert.ok(waited.most >= 1400, JSON.stringify(waited));
  assert.equal(waited.busy, 0);
  await steer(other, { noticeDelay: 600_000 });
  const stuck = await written(page, other, '/root/rw3');
  assert.match(stuck.moved, /Resource busy[\s\S]*mv 1/, stuck.moved);
  assert.ok(stuck.took >= 9000, `${stuck.took} ms`);
  assert.equal((await acks(page)).busy, 1);
  console.log(`acks: ${JSON.stringify(await acks(page))}`);
});

test('a kernel killed in the middle of a directory rename leaves every file exactly once, for the surviving tab, a tab that boots meanwhile and after a reboot (#1140)', {
  timeout: 1_500_000,
}, async (t) => {
  const dir = '/root/rk';
  const key = crypto.randomUUID();
  const { page } = await booted(chrome, t, {
    users: 'enforce',
    worker: probeWorker('survivor', key, dir),
  });
  await listen(page, key);
  await installPackage(page, 'wasm-coreutils');
  const other = await peerTab(page, { name: 'k', worker: probeWorker('mover', key, dir) });
  const third = await page.tab();
  await third.goto('/');
  await third.until(() => typeof window.boot === 'function');
  const marked = `chmod 640 ${dir}/a/lib/f1 && stat -c '%a %u' ${dir}/a/lib/f1 && stat -c %i ${dir}/a`;
  assert.deepEqual(await sh(page, tree(dir, BIG)), ok('made\n'));
  const began = performance.now();
  assert.equal((await sh(other, `mv ${dir}/a ${dir}/b && echo moved`, 'k')).stdout, 'moved\n');
  const full = performance.now() - began;
  console.log(`a whole rename of ${BIG} files takes ${Math.round(full)} ms`);
  for (let round = 0; round < KILLS; round++) {
    const from = await probeCount(page);
    assert.deepEqual(await sh(page, tree(dir, BIG)), ok('made\n'));
    const before = (await sh(page, marked)).stdout;
    await other.evaluate((d) => {
      window.mv = window.k.run(['mv', `${d}/a`, `${d}/b`], { cwd: '/' }).catch(() => null);
    }, dir);
    await sleep(Math.round(((round + 0.5) / KILLS) * full));
    const at = await killed(other);
    const booting = kernelIn(third, { name: `k${round}`, worker: probeWorker('peer', key, dir) });
    const survivor = await sh(page, whole(dir));
    if (!wholeAs(BIG)(survivor.stdout)) {
      const physical = await survivorView(page, dir, BIG).catch((e) => ({
        inspectionError: e.message,
      }));
      const probes = await probed(page, from, {
        dir,
        at,
        name: `round-${round}`,
        wait: 2000,
        lines: 160,
      }).catch((e) => ({ probeError: e.message }));
      assert.fail(
        'survivor, round ' + round + ': ' + JSON.stringify({ survivor, physical, probes })
      );
    }
    await booting;
    const meanwhile = await sh(third, whole(dir), `k${round}`);
    assert.ok(wholeAs(BIG)(meanwhile.stdout), `third tab, round ${round}: ${meanwhile.stdout}`);
    await third.evaluate((n) => window[n].terminate(), `k${round}`);
    await kernelIn(other, { name: 'k', worker: probeWorker('mover', key, dir) });
    const rebooted = await sh(other, whole(dir), 'k');
    assert.ok(wholeAs(BIG)(rebooted.stdout), `after a reboot, round ${round}: ${rebooted.stdout}`);
    const name = rebooted.stdout.trim()[0];
    assert.deepEqual(
      await sh(other, `stat -c '%a %u' ${dir}/${name}/lib/f1 && stat -c %i ${dir}/${name}`, 'k'),
      ok(before),
      `round ${round}`
    );
    const seen = await probed(page, from, {
      dir,
      at,
      name: `round-${round}`,
      roles: ['survivor', 'peer'],
    }).catch((e) => ({ probeError: e.message }));
    t.diagnostic(`round ${round}: ${JSON.stringify(seen)}`);
  }
});
