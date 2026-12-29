import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { launch } from './chrome.mjs';
import { booted, installPackage, ok } from './kernel.mjs';
import { peerTab, sh } from './rename-tabs.mjs';

const chrome = await launch();
after(() => chrome.close());

const N = 200;
const appender = (tag) =>
  [
    'import os',
    "f = '/root/ap/log'",
    "while not os.path.exists('/root/ap/go'): pass",
    'fd = os.open(f, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)',
    'ok = 0',
    `for n in range(${N}):`,
    `    os.write(fd, b'${tag}%d\\n' % n); os.fsync(fd); ok += 1`,
    'os.close(fd)',
    'print(ok)',
  ].join('\n');

test('O_APPEND writes from two tabs to one file all land, as two processes on one Linux file (#1520)', {
  timeout: 600_000,
}, async (t) => {
  const { page } = await booted(chrome, t);
  await installPackage(page, 'wasix-python', { skip: /^lib\/libpython[^/]*\.a$/ });
  await installPackage(page, 'wasm-coreutils');
  const other = await peerTab(page);
  assert.deepEqual(
    await sh(page, 'rm -rf /root/ap && mkdir -p /root/ap && echo made'),
    ok('made\n')
  );
  for (const [tab, tag] of [
    [page, 'x'],
    [other, 'y'],
  ]) {
    await tab.evaluate(
      ([s, g]) => {
        window[`append_${g}`] = window.kernel.run(['python3', '-c', s], { cwd: '/' });
      },
      [appender(tag), tag]
    );
  }
  await sleep(2000);
  await sh(page, ': > /root/ap/go');
  const x = await page.evaluate(() => window.append_x);
  const y = await other.evaluate(() => window.append_y);
  assert.deepEqual([x.stdout, y.stdout], [`${N}\n`, `${N}\n`], JSON.stringify([x, y]));
  const counted = await page.evaluate(
    (s) => window.kernel.run(['python3', '-c', s], { cwd: '/' }),
    "lines = open('/root/ap/log').read().splitlines(); print(sum(l.startswith('x') for l in lines), sum(l.startswith('y') for l in lines), len(lines))"
  );
  assert.deepEqual(counted, ok(`${N} ${N} ${2 * N}\n`));
});

const JSAPP = [
  'mkdir -p /node_modules/jsapp',
  `echo '{"name":"jsapp","slicc":{"commands":{"jsapp":{"abi":"js","module":"main.mjs"}}}}' > /node_modules/jsapp/package.json`,
  "cat > /node_modules/jsapp/main.mjs <<'EOF'",
  'export default async function main(ctx) {',
  '  const [, tag, n, stamp] = ctx.argv;',
  "  while (!(await ctx.fs.exists('/root/ap/go'))) await new Promise((r) => setTimeout(r, 5));",
  "  const f = await ctx.open('/root/ap/log', { write: true, append: true, create: true });",
  '  let ok = 0;',
  '  const first = Date.now();',
  '  for (let i = 0; i < Number(n); i++) {',
  '    await f.write(0, new TextEncoder().encode(`${tag}${i}\\n`));',
  '    await f.sync();',
  '    ok++;',
  '  }',
  '  await f.close();',
  '  await ctx.write(1, stamp ? `${ok} ${first}\\n` : `${ok}\\n`);',
  '  return 0;',
  '}',
  'EOF',
  'echo installed',
].join('\n');

test('O_APPEND writes from a JS program in one tab and a WASI program in another all land (#1520)', {
  timeout: 600_000,
}, async (t) => {
  const { page } = await booted(chrome, t);
  await installPackage(page, 'wasix-python', { skip: /^lib\/libpython[^/]*\.a$/ });
  await installPackage(page, 'wasm-coreutils');
  const other = await peerTab(page);
  assert.deepEqual(await sh(other, JSAPP), ok('installed\n'));
  assert.deepEqual(
    await sh(page, 'rm -rf /root/ap && mkdir -p /root/ap && echo made'),
    ok('made\n')
  );
  await page.evaluate((s) => {
    window.append_x = window.kernel.run(['python3', '-c', s], { cwd: '/' });
  }, appender('x'));
  await other.evaluate((n) => {
    window.append_y = window.kernel.run(['jsapp', 'y', String(n)], { cwd: '/' });
  }, N);
  await sleep(2000);
  await sh(page, ': > /root/ap/go');
  const x = await page.evaluate(() => window.append_x);
  const y = await other.evaluate(() => window.append_y);
  assert.deepEqual([x.stdout, y.stdout], [`${N}\n`, `${N}\n`], JSON.stringify([x, y]));
  const counted = await page.evaluate(
    (s) => window.kernel.run(['python3', '-c', s], { cwd: '/' }),
    "lines = open('/root/ap/log').read().splitlines(); print(sum(l.startswith('x') for l in lines), sum(l.startswith('y') for l in lines), len(lines))"
  );
  assert.deepEqual(counted, ok(`${N} ${N} ${2 * N}\n`));
});

async function racedCreate(t, prelude) {
  const { page, exists } = await booted(chrome, t, {
    worker: '/create-hold-worker.js?name=new.log',
  });
  await installPackage(page, 'wasix-python', { skip: /^lib\/libpython[^/]*\.a$/ });
  const other = await peerTab(page);
  assert.deepEqual(
    await sh(page, 'rm -rf /root/ap && mkdir -p /root/ap && echo made'),
    ok('made\n')
  );
  const maker = [
    'import os, threading',
    ...prelude,
    "fd = os.open('/root/ap/new.log', os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)",
    "os.write(fd, b'x\\n')",
    'os.close(fd)',
    "print('opened')",
  ].join('\n');
  await page.evaluate((s) => {
    window.making = window.kernel.run(['python3', '-c', s], { cwd: '/' });
  }, maker);
  for (let i = 0; !(await exists('/root/ap/new.log')); i++) {
    if (i === 1200) throw new Error('the O_CREAT never made /root/ap/new.log in OPFS');
    await sleep(50);
  }
  assert.deepEqual(
    await sh(other, 'echo y >> /root/ap/new.log && echo appended'),
    ok('appended\n')
  );
  const made = await page.evaluate(() => window.making);
  assert.deepEqual(made, ok('opened\n'), JSON.stringify(made));
  assert.deepEqual(await sh(page, 'cat /root/ap/new.log'), ok('y\nx\n'));
}

test(
  'a record another tab appends while this tab is making the file with O_CREAT is kept, since O_CREAT without O_TRUNC never truncates (#1627)',
  {
    timeout: 600_000,
  },
  (t) => racedCreate(t, [])
);

test(
  'a record another tab appends while a threaded program in this tab is making the file with O_CREAT, through a descriptor the kernel holds, is kept (#1627)',
  {
    timeout: 600_000,
  },
  (t) => racedCreate(t, ['t = threading.Thread(target=lambda: None)', 't.start()', 't.join()'])
);

const SLOW_HEAD = '/slow-head-worker.js?name=log';
const ONCE =
  'a tab appending while another tab truncates once and pwrites in the middle keeps every record after the truncation, with no hole (#1520)';

async function truncatedOnce(t, holdFiles) {
  const worker = SLOW_HEAD;
  const { page } = await booted(chrome, t, { worker, holdFiles });
  await installPackage(page, 'wasix-python', { skip: /^lib\/libpython[^/]*\.a$/ });
  await installPackage(page, 'wasm-coreutils');
  const other = await peerTab(page, { worker, holdFiles });
  assert.deepEqual(
    await sh(page, 'rm -rf /root/ap && mkdir -p /root/ap && : > /root/ap/log && echo made'),
    ok('made\n')
  );
  const cutter = [
    'import os, time',
    "while not os.path.exists('/root/ap/go'): pass",
    "fd = os.open('/root/ap/log', os.O_RDWR)",
    'time.sleep(0.3)',
    'os.ftruncate(fd, 0); os.fsync(fd)',
    'for _ in range(50):',
    '    head = os.pread(fd, 1, 0)',
    '    if head: os.pwrite(fd, head, 0); os.fsync(fd)',
    'os.close(fd)',
    "print('cut')",
  ].join('\n');
  await page.evaluate((s) => {
    window.append_x = window.kernel.run(['python3', '-c', s], { cwd: '/' });
  }, appender('x'));
  await other.evaluate((s) => {
    window.cut = window.kernel.run(['python3', '-c', s], { cwd: '/' });
  }, cutter);
  await sleep(2000);
  await sh(page, ': > /root/ap/go');
  const x = await page.evaluate(() => window.append_x);
  const cut = await other.evaluate(() => window.cut);
  assert.deepEqual([x.stdout, cut.stdout], [`${N}\n`, 'cut\n'], JSON.stringify([x, cut]));
  const check = [
    "data = open('/root/ap/log', 'rb').read()",
    "assert b'\\0' not in data, 'a hole'",
    'ns = [int(l[1:]) for l in data.decode().splitlines()]',
    `assert ns == list(range(ns[0], ${N})) if ns else True, ns[:5]`,
    "print('ok', len(ns))",
  ].join('\n');
  const checked = await page.evaluate(
    (s) => window.kernel.run(['python3', '-c', s], { cwd: '/' }),
    check
  );
  assert.match(checked.stdout, /^ok \d+\n$/, JSON.stringify(checked));
}

for (const [name, holdFiles] of [
  [ONCE, false],
  [`${ONCE}, with holdFiles`, true],
])
  test(name, { timeout: 600_000 }, (t) => truncatedOnce(t, holdFiles));

test('a tab that reads a file by name or copies it while another tab writes past its end gets the finished write, not zeros', {
  timeout: 600_000,
}, async (t) => {
  const { page } = await booted(chrome, t, { worker: `${SLOW_HEAD}&halves&ms=3000` });
  await installPackage(page, 'wasix-python', { skip: /^lib\/libpython[^/]*\.a$/ });
  await installPackage(page, 'wasm-coreutils');
  await page.evaluate(
    (n) => window.copyTree('fixtures/copytest/', 'node_modules/copytest/', n),
    ['package.json', 'bin/copytest.wasm']
  );
  const other = await peerTab(page);
  const made = await sh(other, 'rm -rf /root/ap && mkdir -p /root/ap && : > /root/ap/log');
  assert.deepEqual(made, ok());
  const read = other.evaluate(async () => {
    const { fs } = await window.attachKernel(await window.kernel.connect());
    for (;;) {
      const text = await fs.readText('/root/ap/log');
      if (text) return text;
    }
  });
  const copied = sh(
    other,
    'cd /root/ap; until [ -s log ]; do :; done; copytest copy log copied 644 0; cat copied'
  );
  const writer = [
    'import os',
    "fd = os.open('/root/ap/log', os.O_WRONLY)",
    "os.pwrite(fd, b'record\\n', 0)",
    'os.close(fd)',
  ].join('\n');
  const wrote = await page.evaluate(
    (s) => window.kernel.run(['python3', '-c', s], { cwd: '/' }),
    writer
  );
  assert.deepEqual(wrote, ok());
  assert.equal(await read, 'record\n');
  assert.deepEqual(await copied, ok('copy copied: ok\nrecord\n'));
});

const ROUNDS = 40;
const rewriter = [
  'import os',
  "fd = os.open('/root/ap/log', os.O_RDWR)",
  "while not os.path.exists('/root/ap/reading'): pass",
  `for _ in range(${ROUNDS}):`,
  '    os.ftruncate(fd, 0)',
  "    os.pwrite(fd, b'record\\n', 0)",
  '    os.fsync(fd)',
  'os.close(fd)',
  "open('/root/ap/done', 'w').close()",
].join('\n');
const rereader = [
  'import os, collections',
  'seen = collections.Counter()',
  "open('/root/ap/reading', 'w').close()",
  "while not os.path.exists('/root/ap/done'):",
  "    with open('/root/ap/log', 'rb') as f: seen[f.read()] += 1",
  "print(sorted(b for b in seen if b not in (b'', b'record\\n')), seen[b'record\\n'] > 0)",
].join('\n');

for (const holdFiles of [false, true])
  test(`with one tab open, a program that reads a file while another program empties it and writes it again gets nothing or the record, never zeros${holdFiles ? ', with holdFiles' : ''}`, {
    timeout: 600_000,
  }, async (t) => {
    const { page } = await booted(chrome, t, { worker: SLOW_HEAD, holdFiles });
    await installPackage(page, 'wasix-python', { skip: /^lib\/libpython[^/]*\.a$/ });
    await installPackage(page, 'wasm-coreutils');
    assert.deepEqual(
      await sh(page, 'rm -rf /root/ap && mkdir -p /root/ap && : > /root/ap/log'),
      ok()
    );
    const python = (source) =>
      page.evaluate((s) => window.kernel.run(['python3', '-c', s], { cwd: '/' }), source);
    const [wrote, read] = await Promise.all([python(rewriter), python(rereader)]);
    assert.deepEqual(wrote, ok());
    assert.deepEqual(read, ok('[] True\n'));
  });

test('a tab that joins while another tab is slow writing back its appends keeps every record of both exactly once (#1546 guard)', {
  timeout: 600_000,
}, async (t) => {
  const { page } = await booted(chrome, t, { worker: '/slow-flush-worker.js?ms=20000&name=log' });
  await installPackage(page, 'wasix-python', { skip: /^lib\/libpython[^/]*\.a$/ });
  await installPackage(page, 'wasm-coreutils');
  assert.deepEqual(
    await sh(page, 'rm -rf /root/ap && mkdir -p /root/ap && : > /root/ap/go && echo made'),
    ok('made\n')
  );
  assert.deepEqual(await sh(page, JSAPP), ok('installed\n'));
  const holder = [
    'import os, time',
    "fd = os.open('/root/ap/log', os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)",
    'for n in range(200):',
    "    os.write(fd, b'x%d\\n' % n)",
    'start = time.time()',
    'while time.time() - start < 40: pass',
    'os.close(fd)',
    "print('held')",
  ].join('\n');
  await page.evaluate((s) => {
    window.holder = window.kernel.run(['python3', '-c', s], { cwd: '/' });
  }, holder);
  await sleep(4000);
  const other = await peerTab(page, { wait: false });
  const y = await other.evaluate(() =>
    window.kernel.run(['jsapp', 'y', '50', 'stamp'], { cwd: '/' })
  );
  assert.equal(y.stdout.trim().split(' ')[0], '50', JSON.stringify(y));
  assert.equal((await page.evaluate(() => window.holder)).stdout, 'held\n');
  const counted = await page.evaluate(
    (s) => window.kernel.run(['python3', '-c', s], { cwd: '/' }),
    "lines = open('/root/ap/log').read().splitlines(); print(len(set(l for l in lines if l.startswith('x'))), sum(l.startswith('x') for l in lines), sum(l.startswith('y') for l in lines), len(lines))"
  );
  assert.deepEqual(counted, ok('200 200 50 250\n'));
});

async function duringPhase(operation, label) {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(label)), 60000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test('a tab whose flushing peer dies before answering still appends, once that peer is gone (#1556, #1557)', {
  timeout: 600_000,
}, async (t) => {
  const events = 'flush-death-' + crypto.randomUUID();
  const worker = '/slow-flush-worker.js?events=' + events;
  const { page, bash } = await booted(chrome, t, { worker: worker + '&name=log&ms=600000' });
  await installPackage(page, 'wasm-coreutils');
  assert.deepEqual(
    await bash('rm -rf /root/ap && mkdir -p /root/ap && : > /root/ap/go', { cwd: '/' }),
    ok()
  );
  assert.deepEqual(await sh(page, JSAPP), ok('installed\n'));
  await duringPhase(
    page.evaluate(async (key) => {
      await window.opfs.write('root/ap/log', 'a\n');
      const bus = new BroadcastChannel(key);
      const stalled = Promise.withResolvers();
      const killed = Promise.withResolvers();
      window.flushingPeerDeath = killed.promise;
      bus.onmessage = ({ data }) => {
        if (data.start) stalled.resolve();
        if (data.flushing) {
          bus.close();
          killed.resolve(window.kernel.terminate());
        }
      };
      const writing = window.kernel.run(['jsapp', 'x', '1'], { cwd: '/' }).then((result) => {
        throw new Error('holder exited before its write stalled: ' + JSON.stringify(result));
      });
      await Promise.race([stalled.promise, writing]);
    }, events),
    'the holder never entered the stalled OPFS write'
  );
  const other = await duringPhase(
    peerTab(page, { worker: worker + '&observe', wait: false }),
    'the joiner did not boot after the holder was stalled'
  );
  await duringPhase(
    page.evaluate(() => window.flushingPeerDeath),
    'the joiner did not observe the pending flush'
  );
  const y = await duringPhase(
    other.evaluate(() => window.kernel.run(['jsapp', 'y', '3'], { cwd: '/' })),
    'the append never ran after its flushing peer died'
  );
  assert.deepEqual(y, ok('3\n'));
  assert.equal(await other.evaluate(() => window.opfs.read('root/ap/log')), 'a\ny0\ny1\ny2\n');
});
