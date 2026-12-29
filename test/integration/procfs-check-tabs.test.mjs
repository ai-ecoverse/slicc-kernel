import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, installPackage, ok } from './kernel.mjs';

const chrome = await launch();
after(() => chrome.close());

const programClock = (page, change) =>
  page.evaluate(async (c) => {
    const control = new BroadcastChannel('notice-caches-program-clock');
    const id = Math.random();
    const done = new Promise((resolve) => {
      control.onmessage = ({ data }) => data.done === id && resolve();
    });
    control.postMessage({ ...c, id });
    await done;
    control.close();
  }, change);

const probe = (page, change = {}) =>
  page.evaluate(async (c) => {
    const control = new BroadcastChannel('procfs-check');
    const id = Math.random();
    const done = new Promise((resolve) => {
      control.onmessage = ({ data }) => data.done === id && resolve(data);
    });
    control.postMessage({ ...c, id });
    const { tops, heard } = await done;
    control.close();
    return { tops, heard };
  }, change);

const kernelOf = (page, name) => (script) =>
  page.evaluate((n, s) => window[n].run(['bash', '-c', s], { cwd: '/' }), name, script);

const calls = async (sh) =>
  Number((await sh('read -r n < /proc/sys/kernel/slicc_fs_calls; echo $n')).stdout);

const AT_ONCE = 100;
const PHYSICAL = 'PHYSICAL\n';
const KERNEL_WINDOW_MS = 101;

const CHECK = [
  'import errno, os, sys, time',
  "link, direct, write = sys.argv[1], sys.argv[2], sys.argv[3] == '1'",
  'def look(p):',
  '    try:',
  '        return str(os.stat(p).st_size)',
  '    except OSError as e:',
  '        return errno.errorcode[e.errno]',
  "print('top-ready', flush=True)",
  'sys.stdin.readline()',
  'm0 = time.monotonic()',
  'os.stat(os.path.dirname(link))',
  'm1 = time.monotonic()',
  "print('top-filled', flush=True)",
  'sys.stdin.readline()',
  'm2 = time.monotonic()',
  'seen = look(link)',
  "refused = '-'",
  'if write:',
  '    try:',
  "        open(link, 'a').close()",
  "        refused = 'wrote'",
  '    except OSError as e:',
  '        refused = errno.errorcode[e.errno]',
  "shown = 'direct' if seen == look(direct) else seen",
  "print('top-result', m0 == m1, round((m2 - m1) * 1000), shown, refused, flush=True)",
].join('\n');

const WINDOWS = [
  [50, 0, `${PHYSICAL.length} -`],
  [101, 1, 'direct EROFS'],
];

const PROC = {
  setup: 'rm -rf /tmp/pq && mkdir -p /tmp/pq && ln -s /proc/version /tmp/pq/l',
  link: '/tmp/pq/l',
  direct: '/proc/version',
  at: ['proc', 'version'],
};

const SYS = {
  setup: 'rm -rf /tmp/sq && mkdir -p /tmp/sq && ln -s /sys/class/tty/x /tmp/sq/l',
  link: '/tmp/sq/l',
  direct: '/sys/class/tty/x',
  at: ['sys', 'class', 'tty', 'x'],
};

const terminal = (page, argv) =>
  page.evaluate(async (v) => {
    const decoder = new TextDecoder();
    const waits = new Set();
    const tty = { out: '', over: false };
    const wake = () => {
      for (const look of [...waits]) look();
    };
    tty.term = await window.a.openTerminal(v, {
      cwd: '/',
      onData: (bytes) => {
        tty.out += decoder.decode(bytes, { stream: true });
        wake();
      },
    });
    tty.ended = tty.term.ended.finally(() => {
      tty.over = true;
      wake();
    });
    tty.line = (tag) =>
      new Promise((resolve) => {
        const look = () => {
          const lines = tty.out.split('\n').slice(0, -1);
          const hit = lines.find((line) => line.startsWith(tag));
          if (hit === undefined && !tty.over) return;
          waits.delete(look);
          resolve(
            hit === undefined
              ? `ended before ${tag}: ${JSON.stringify(tty.out)}`
              : hit.slice(tag.length).trim()
          );
        };
        waits.add(look);
        look();
      });
    window.tty = tty;
  }, argv);

async function appears(t, { setup, link, direct, at }, ms, expected) {
  const { page, bash } = await booted(chrome, t);
  await installPackage(page, 'wasix-python', { skip: /^lib\/libpython[^/]*\.a$/ });
  assert.deepEqual(await bash(setup, { cwd: '/' }), ok());
  await page.evaluate(async () => {
    await window.secondKernel(
      { worker: new URL('/notice/procfs-check-worker.js', location.href) },
      'a'
    );
    await window.secondKernel({ worker: new URL('/notice/deaf-worker.js', location.href) }, 'b');
  });
  assert.deepEqual(await kernelOf(page, 'a')('cat /proc/sys/kernel/slicc_shared_root'), ok('1\n'));
  await terminal(page, ['python3', '-c', CHECK, link, direct, ms > 100 ? '1' : '0']);
  const line = (tag) => page.evaluate((g) => window.tty.line(g), tag);
  const go = () => page.evaluate(() => window.tty.term.write('go\r'));
  assert.equal(await line('top-ready'), '');
  const ready = await probe(page);
  await programClock(page, { freeze: true });
  await programClock(page, { advance: 101 });
  await go();
  assert.equal(await line('top-filled'), '');
  const filled = await probe(page);
  await page.evaluate(
    async (p, s) => {
      let dir = await navigator.storage.getDirectory();
      for (const name of p.slice(0, -1)) dir = await dir.getDirectoryHandle(name, { create: true });
      const w = await (await dir.getFileHandle(p.at(-1), { create: true })).createWritable();
      await w.write(s);
      await w.close();
    },
    at,
    PHYSICAL
  );
  await probe(page, { skip: KERNEL_WINDOW_MS });
  await programClock(page, { advance: ms });
  await go();
  const result = await line('top-result');
  const checked = await probe(page);
  const { status } = await page.evaluate(() => window.tty.ended);
  assert.deepEqual(
    {
      status,
      result,
      fill: filled.tops - ready.tops,
      heard: checked.heard - ready.heard,
      check: checked.tops - filled.tops,
    },
    { status: 0, result: expected.result, fill: 1, heard: 0, check: expected.check }
  );
  await page.evaluate(
    async (top) => (await navigator.storage.getDirectory()).removeEntry(top, { recursive: true }),
    at[0]
  );
}

for (const [ms, check, seen] of WINDOWS) {
  test(`with another kernel on the root, a physical /proc that appears is taken into account ${ms} ms of the program's clock later: never more than 100 ms (#1017)`, (t) =>
    appears(t, PROC, ms, { check, result: `True ${ms} ${seen}` }));
}

test('with an idle peer on the root, pnpm installing a package of many files asks the kernel again only as time passes, at most twice in 100 ms (#1017)', async (t) => {
  const { page, bash } = await booted(chrome, t);
  for (const name of ['wasm-coreutils', 'wasm-tar', 'wasm-tls-engine', 'wasi-pnpm']) {
    await installPackage(page, name);
  }
  const dir = await mkdtemp(join(tmpdir(), 'slicc-procgate-'));
  await mkdir(join(dir, 'package'));
  await writeFile(join(dir, 'package', 'package.json'), '{"name":"many","version":"1.0.0"}');
  for (let d = 1; d <= 6; d++) {
    await mkdir(join(dir, 'package', `d${d}`));
    for (let f = 1; f <= 40; f++) {
      await writeFile(
        join(dir, 'package', `d${d}`, `f${f}.js`),
        `export const v = ${d * 100 + f};\n`
      );
    }
  }
  execFileSync('tar', ['czf', join(dir, 'many.tgz'), '-C', dir, 'package'], {
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
  const bytes = (await readFile(join(dir, 'many.tgz'))).toString('base64');
  await rm(dir, { recursive: true, force: true });
  await page.evaluate(
    (b) =>
      window.opfs.write(
        'srv/many.tgz',
        Uint8Array.from(atob(b), (c) => c.charCodeAt(0))
      ),
    bytes
  );
  const sh = kernelOf(page, 'kernel');
  const add = async (n) => {
    const before = await calls(sh);
    const began = performance.now();
    const r = await bash(
      `rm -rf /home/g${n} /home/gs${n} && mkdir -p /home/g${n} && cd /home/g${n} && echo '{}' > package.json && pnpm add file:/srv/many.tgz --store-dir /home/gs${n} >/dev/null 2>&1; echo "rc=$?"; ls -d node_modules/many/d*/f*.js | wc -l`,
      { cwd: '/' }
    );
    const ms = Math.round(performance.now() - began);
    assert.deepEqual(r, ok('rc=0\n240\n'));
    return { made: (await calls(sh)) - before, ms };
  };
  const alone = await add(1);
  await page.evaluate(() => window.secondKernel({}));
  assert.deepEqual(await sh('cat /proc/sys/kernel/slicc_shared_root'), ok('1\n'));
  const peered = await add(2);
  const limit = Math.min(AT_ONCE + (2 * peered.ms) / 100, alone.made / 3);
  const said = `alone ${alone.made} in ${alone.ms} ms, with a peer ${peered.made} in ${peered.ms} ms`;
  console.log(`kernel calls for 240 files: ${said}, ${Math.round(limit)} more allowed`);
  assert.ok(alone.made > 0, 'the kernel counts its calls');
  assert.ok(peered.made - alone.made <= limit, said);
});

for (const [ms, check, seen] of WINDOWS) {
  test(`with another kernel on the root, a physical /sys that appears is taken into account ${ms} ms of the program's clock later: never more than 100 ms, as for /proc (#2500)`, (t) =>
    appears(t, SYS, ms, { check, result: `True ${ms} ${seen}` }));
}
