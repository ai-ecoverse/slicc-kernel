import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, installPackage } from './kernel.mjs';
import { observed, settled, split } from './move-diag-summary.mjs';
import { peerTab, sh } from './rename-tabs.mjs';

const chrome = await launch();
after(() => chrome.close());

const WRITER = [
  'import errno, json, os, sys, time',
  "os.chdir('/root/rc')",
  "open('f', 'w').write('old')",
  "fd = os.open('f', os.O_RDWR)",
  'w0 = time.time()',
  "open('ready', 'w').close()",
  'w1 = time.time(); m1 = time.monotonic()',
  'errs = {}; n = 0',
  "first = []; slow = []; most = {'pwrite': 0.0, 'fsync': 0.0}; reason = 'deadline'",
  'def seen(i, op, e, began, took):',
  "    entry = {'i': i, 'op': op, 'errno': e.errno, 'name': errno.errorcode.get(e.errno), 'since': round(began - m1, 4), 'took': round(took, 4), 'wall': time.time()}",
  "    for key, look in (('fd', lambda: os.readlink('/proc/self/fd/%d' % fd)), ('names', lambda: sorted(os.listdir('.')))):",
  '        try:',
  '            entry[key] = look()',
  '        except OSError as x:',
  '            entry[key] = x.errno',
  '    return entry',
  'end = time.time() + 40',
  'while time.time() < end:',
  "    op = 'pwrite'; a = time.monotonic(); b = a",
  '    try:',
  "        os.pwrite(fd, b'x', 0)",
  "        b = time.monotonic(); op = 'fsync'",
  '        os.fsync(fd)',
  '    except OSError as e:',
  '        c = time.monotonic()',
  '        errs[e.errno] = errs.get(e.errno, 0) + 1',
  "        began = a if op == 'pwrite' else b",
  '        if len(first) < 3: first.append(seen(n, op, e, began, c - began))',
  '    else:',
  '        c = time.monotonic()',
  "        for o, took, began in (('pwrite', b - a, a), ('fsync', c - b, b)):",
  '            if took > most[o]: most[o] = took',
  '            if took > 0.05 and len(slow) < 96: slow.append([n, o, round(took, 4), round(began - m1, 4)])',
  '    n += 1',
  "    if os.path.exists('stop'):",
  "        reason = 'stop'",
  '        break',
  'print(n, errs)',
  'w2 = time.time(); m2 = time.monotonic()',
  'try:',
  '    st = os.fstat(fd)',
  "    final = {'fstat': [st.st_ino, st.st_size, st.st_nlink], 'bytes': os.pread(fd, 8, 0).decode('latin-1')}",
  'except OSError as e:',
  "    final = {'errno': e.errno}",
  "print('diag ' + json.dumps({'ready': [w0, w1], 'clock': [w1, m1, w2, m2], 'reason': reason, 'first': first, 'slow': slow, 'most': most, 'final': final}), file=sys.stderr)",
].join('\n');

test("a program's writes through a descriptor follow another tab's plain moves of its file, 120 of them, with no errors (#1454, #1442)", {
  timeout: 600_000,
}, async (t) => {
  const { page } = await booted(chrome, t, { worker: '/rename/writer-worker.js' });
  await installPackage(page, 'wasm-coreutils');
  await installPackage(page, 'wasix-python', { skip: /^lib\/libpython[^/]*\.a$/ });
  const other = await peerTab(page, { worker: '/rename/mover-worker.js' });
  assert.equal(
    (await sh(page, 'rm -rf /root/rc && mkdir -p /root/rc && echo made')).stdout,
    'made\n'
  );
  await page.evaluate((script) => {
    window.writer = window.kernel.run(['python3', '-c', script], { cwd: '/' });
  }, WRITER);
  while (!(await page.evaluate(() => window.opfs.exists('root/rc/ready'))))
    await new Promise((resolve) => setTimeout(resolve, 20));
  const began = Date.now();
  const mover = await sh(
    other,
    'cd /root/rc && for i in $(seq 1 60); do mv f g; mv g f; done; : > stop; echo moved'
  );
  const ended = Date.now();
  const writer = await page.evaluate(() => window.writer);
  const { diag, rest } = split(writer.stderr);
  console.log(`writer: ${writer.stdout.trim()} ${rest.trim()}`);
  console.log(`mover: ${JSON.stringify(mover)}`);
  const n = Number(writer.stdout.split(' ')[0]);
  const noted = await settled(() => observed(page, other, { diag, began, ended, n }));
  if (noted.error) console.log(`move diag failed: ${noted.error}`);
  assert.equal(mover.stdout, 'moved\n');
  assert.match(writer.stdout, /^\d+ \{\}\n$/, 'the writer saw errors');
});

const steer = (tab, msg) =>
  tab.evaluate(
    (m) =>
      new Promise((resolve) => {
        const channel = new BroadcastChannel('pause-control');
        const seq = Math.random();
        channel.onmessage = ({ data }) => {
          if (data?.done !== seq) return;
          channel.close();
          resolve();
        };
        channel.postMessage({ id: 'w', seq, ...m });
      }),
    msg
  );

test("a descriptor's write after another tab moved its file waits for the move to arrive, even when it comes late (#1442)", {
  timeout: 600_000,
}, async (t) => {
  const { page } = await booted(chrome, t, { worker: '/rename/pause-worker.js?id=w' });
  await installPackage(page, 'wasm-coreutils');
  await installPackage(page, 'wasix-python', { skip: /^lib\/libpython[^/]*\.a$/ });
  const other = await peerTab(page);
  assert.equal(
    (await sh(page, 'rm -rf /root/rl && mkdir -p /root/rl && echo made')).stdout,
    'made\n'
  );
  const script = [
    'import os, time',
    "os.chdir('/root/rl')",
    "open('f', 'w').write('old')",
    "fd = os.open('f', os.O_RDWR)",
    "open('ready', 'w').close()",
    "while not os.path.exists('go'): time.sleep(0.01)",
    'try:',
    "    os.pwrite(fd, b'x', 0); os.fsync(fd)",
    "    print('wrote')",
    'except OSError as e:',
    "    print('errno', e.errno)",
  ].join('\n');
  await page.evaluate((s) => {
    window.writer = window.kernel.run(['python3', '-c', s], { cwd: '/' });
  }, script);
  while (!(await page.evaluate(() => window.opfs.exists('root/rl/ready'))))
    await new Promise((resolve) => setTimeout(resolve, 20));
  await steer(page, { set: { freeze: true } });
  assert.equal(
    (await sh(other, 'cd /root/rl && mv f g && : > go && echo moved')).stdout,
    'moved\n'
  );
  await new Promise((resolve) => setTimeout(resolve, 400));
  await steer(page, { thaw: true });
  const writer = await page.evaluate(() => window.writer);
  console.log(`late move: ${writer.stdout.trim()} ${writer.stderr.trim()}`);
  assert.equal(writer.stdout, 'wrote\n');
  assert.equal((await sh(other, 'cat /root/rl/g')).stdout, 'xld');
});
