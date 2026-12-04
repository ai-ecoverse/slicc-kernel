import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, installPackage } from './kernel.mjs';
import { peerTab, sh } from './rename-tabs.mjs';

const chrome = await launch();
after(() => chrome.close());

const WRITER = [
  'import errno, json, os, sys, time',
  "os.chdir('/root/rc')",
  'def attempt(pw, fs):',
  '    try:',
  '        got = pw()',
  '    except OSError as e:',
  "        return 'pwrite', e.errno, None",
  '    try:',
  '        fs()',
  '    except OSError as e:',
  "        return 'fsync', e.errno, got",
  '    return None, None, got',
  'def control(pw, fs):',
  '    called = []',
  '    op, code, got = attempt(pw, lambda: (called.append(1), fs()))',
  "    return {'op': op, 'errno': code, 'name': errno.errorcode.get(code), 'wrote': got, 'fsync': bool(called)}",
  "probe = os.open('ctl', os.O_RDWR | os.O_CREAT, 0o600)",
  "ro = os.open('ctl', os.O_RDONLY)",
  "gone = os.open('ctl', os.O_RDONLY); os.close(gone)",
  "controls = [control(lambda: os.pwrite(ro, b'x', 0), lambda: os.fsync(ro)), control(lambda: os.pwrite(probe, b'x', 0), lambda: os.fsync(gone))]",
  "os.close(ro); os.close(probe); os.unlink('ctl')",
  "open('f', 'w').write('old')",
  "fd = os.open('f', os.O_RDWR)",
  "open('ready', 'w').close()",
  'def seen(i, op, code, got):',
  "    entry = {'i': i, 'op': op, 'errno': code, 'name': errno.errorcode.get(code), 'wrote': got, 't': round(time.monotonic() - t0, 4), 'wall': time.time()}",
  '    try:',
  "        entry['names'] = sorted(os.listdir('.'))",
  '    except OSError as e:',
  "        entry['names'] = e.errno",
  '    try:',
  '        st = os.fstat(fd)',
  "        entry['fstat'] = [st.st_ino, st.st_size, st.st_nlink]",
  '    except OSError as e:',
  "        entry['fstat'] = e.errno",
  '    return entry',
  "pw = lambda: os.pwrite(fd, b'x', 0)",
  'fs = lambda: os.fsync(fd)',
  'errs = {}; ops = {}; first = []; short = []; n = 0',
  't0 = time.monotonic(); start = time.time()',
  'end = time.time() + 40',
  'while time.time() < end:',
  '    op, code, got = attempt(pw, fs)',
  '    if op:',
  '        errs[code] = errs.get(code, 0) + 1',
  "        key = op + ':' + str(errno.errorcode.get(code, code))",
  '        ops[key] = ops.get(key, 0) + 1',
  '        if len(first) < 3: first.append(seen(n, op, code, got))',
  '    elif got != 1 and len(short) < 3:',
  '        short.append(seen(n, None, None, got))',
  '    n += 1',
  "    if os.path.exists('stop'): break",
  'print(n, errs)',
  'stopped = time.time()',
  'try:',
  '    st = os.fstat(fd)',
  "    final = {'fstat': [st.st_ino, st.st_size, st.st_nlink], 'bytes': os.pread(fd, 8, 0).decode('latin-1')}",
  'except OSError as e:',
  "    final = {'errno': e.errno}",
  "print('diag ' + json.dumps({'controls': controls, 'ops': ops, 'first': first, 'short': short, 'start': start, 'stopped': stopped, 'final': final}), file=sys.stderr)",
].join('\n');

const MOVER = [
  'cd /root/rc && m=()',
  'for i in $(seq 1 60); do a=$EPOCHREALTIME; mv f g; b=$EPOCHREALTIME; mv g f; m+=("$a $b $EPOCHREALTIME"); done',
  ': > stop',
  'printf "%s\\n" "${m[@]}" > /root/rc-moves 2> /dev/null',
  'echo moved',
].join('\n');

const settled = (run) =>
  Promise.resolve()
    .then(run)
    .then(
      (value) => ({ value }),
      (error) => ({ error: `${error?.name ?? 'Error'}: ${error?.message ?? error}` })
    );

const backed = (tab, path) =>
  settled(() =>
    tab.evaluate(async (p) => {
      try {
        const text = await window.opfs.read(p);
        return text === null ? { present: true, unreadable: true } : { present: true, text };
      } catch (error) {
        if (error?.name === 'NotFoundError') return { present: false };
        return { present: 'unknown', error: `${error?.name}: ${error?.message}` };
      }
    }, path)
  );

const listed = (tab, path) =>
  settled(() =>
    tab.evaluate(async (p) => {
      try {
        return { present: true, names: await window.opfs.list(p) };
      } catch (error) {
        if (error?.name === 'NotFoundError') return { present: false };
        return { present: 'unknown', error: `${error?.name}: ${error?.message}` };
      }
    }, path)
  );

const version = (name) =>
  settled(async () => {
    const lock = JSON.parse(
      await readFile(new URL('../../package-lock.json', import.meta.url), 'utf8')
    );
    const at = new URL(`../../node_modules/@ai-ecoverse/${name}/package.json`, import.meta.url);
    const installed = JSON.parse(await readFile(at, 'utf8')).version;
    return { installed, locked: lock.packages[`node_modules/@ai-ecoverse/${name}`]?.version };
  });

const rounds = (moves) =>
  moves
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split(' ').map(Number));

function during(rows, wall) {
  for (const [k, [a, b, c]] of rows.entries()) {
    if (wall < a) return { before: k + 1, gap: a - wall };
    if (wall <= b) return { round: k + 1, in: 'mv f g', a, b };
    if (wall <= c) return { round: k + 1, in: 'mv g f', b, c };
  }
  return rows.length ? { after: rows.length, gap: wall - rows.at(-1)[2] } : { rounds: 0 };
}

function split(stderr) {
  const lines = String(stderr ?? '').split('\n');
  const line = lines.find((l) => l.startsWith('diag '));
  const rest = lines.filter((l) => l !== line && l !== '').join('\n');
  if (!line) return { rest, diag: { error: 'no diag line' } };
  try {
    return { rest, diag: { value: JSON.parse(line.slice(5)) } };
  } catch (error) {
    return { rest, diag: { error: `${error.name}: ${error.message}` } };
  }
}

test("a program's writes through a descriptor follow another tab's plain moves of its file, 120 of them, with no errors (#1454, #1442)", {
  timeout: 600_000,
}, async (t) => {
  const { page } = await booted(chrome, t, { worker: '/rename/writer-worker.js' });
  await installPackage(page, 'wasm-coreutils');
  await installPackage(page, 'wasix-python', { skip: /^lib\/libpython[^/]*\.a$/ });
  const other = await peerTab(page, { worker: '/rename/mover-worker.js' });
  assert.equal(
    (await sh(page, 'rm -rf /root/rc /root/rc-moves && mkdir -p /root/rc && echo made')).stdout,
    'made\n'
  );
  await page.evaluate((script) => {
    window.writer = window.kernel.run(['python3', '-c', script], { cwd: '/' });
  }, WRITER);
  while (!(await page.evaluate(() => window.opfs.exists('root/rc/ready'))))
    await new Promise((resolve) => setTimeout(resolve, 20));
  const began = Date.now() / 1000;
  const mover = await sh(other, MOVER);
  const ended = Date.now() / 1000;
  console.log(`mover: ${JSON.stringify(mover)}`);
  const writer = await page.evaluate(() => window.writer);
  const { diag, rest } = split(writer.stderr);
  console.log(`writer: ${writer.stdout.trim()} ${rest.trim()}`);
  console.log(`writer diag: ${JSON.stringify(diag)}`);
  const f = await backed(page, 'root/rc/f');
  const g = await backed(page, 'root/rc/g');
  const names = await listed(page, 'root/rc');
  const moves = await backed(page, 'root/rc-moves');
  const rows =
    moves.value?.text === undefined ? undefined : await settled(() => rounds(moves.value.text));
  const placed = (entry) =>
    rows?.value
      ? { i: entry.i, during: during(rows.value, entry.wall) }
      : { i: entry.i, during: rows ?? { error: 'no moves file' } };
  const chromeVersion = await settled(() => page.evaluate(() => navigator.userAgent));
  const versions = {};
  for (const name of ['wasix-python', 'wasm-coreutils', 'wasm-bash'])
    versions[name] = await version(name);
  const failures = diag.value?.first ?? [];
  const shorts = diag.value?.short ?? [];
  console.log(
    `observations: ${JSON.stringify({
      mover: { status: mover.status, stderr: mover.stderr, began, ended },
      moves: moves.value?.present === true ? { rounds: rows?.value?.length ?? rows } : moves,
      first: failures.map(placed),
      short: shorts.map(placed),
      backing: { f, g, names },
      toolchain: { chrome: chromeVersion, ...versions },
    })}`
  );
  assert.equal(mover.stdout, 'moved\n');
  assert.match(writer.stdout, /^\d+ \{\}\n$/, 'the writer saw errors');
  assert.deepEqual(
    diag.value?.controls.map((c) => [c.op, c.fsync, c.wrote, typeof c.errno]),
    [
      ['pwrite', false, null, 'number'],
      ['fsync', true, 1, 'number'],
    ],
    'the attribution controls'
  );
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
