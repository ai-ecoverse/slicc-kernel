import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, installPackage, ok } from './kernel.mjs';

const chrome = await launch();
after(() => chrome.close());

const FILES = 260;
const ROUNDS = 12;
const HOGS = 4;

const WRITER = [
  'import os, shutil',
  'D = "/root/st"',
  `for r in range(1, ${ROUNDS} + 1):`,
  '    s = f"{D}/.stage{r}"',
  '    os.makedirs(f"{s}/lib")',
  `    for i in range(${FILES}):`,
  '        with open(f"{s}/lib/f{i}.js", "w") as f: f.write(f"v{r} {i}\\n" * 4)',
  '    with open(f"{s}/package.json", "w") as f: f.write("{}\\n")',
  '    if os.path.exists(f"{D}/big"): os.rename(f"{D}/big", f"{D}/.old{r}")',
  '    os.rename(s, f"{D}/big")',
  '    if os.path.exists(f"{D}/.old{r}"): shutil.rmtree(f"{D}/.old{r}")',
  'open(f"{D}/stop", "w").close()',
].join('\n');

const SAMPLE = [
  'shopt -s nullglob',
  'torn=0',
  'tag() { local v=; { read -r v < big/lib/f0.js; } 2>/dev/null; printf -v "$1" %s "$v"; }',
  'list() { files=(big/lib/*); c=${#files[@]}; }',
  'probe() { if [ -e big/package.json ]; then p=1; else p=0; fi; }',
  'judge() {',
  `  if [ $c -ne 0 ] && [ $c -ne ${FILES} ]; then echo "partial $c package.json=$p"`,
  '  elif [ -n "$a" ] && [ "$a" = "$b" ]; then',
  `    if [ $c -ne ${FILES} ] || [ $p -eq 0 ]; then echo "partial $c package.json=$p in $a"; fi`,
  '  elif [ $c -ne 0 ] && [ $p -eq 0 ]; then torn=$((torn+1))',
  '  fi',
  '}',
].join('\n');

const POLLER = [
  'cd /root/st',
  SAMPLE,
  'n=0',
  'while [ ! -e stop ]; do',
  '  if [ -d big ]; then',
  '    tag a; list; probe; tag b; judge',
  '    n=$((n+1))',
  '  fi',
  'done',
  'echo "samples $n torn $torn"',
].join('\n');

const tree = (dir, round) =>
  `mkdir -p ${dir}/lib && for i in {0..${FILES - 1}}; do echo "v${round} $i" > ${dir}/lib/f$i.js; done && echo '{}' > ${dir}/package.json`;

test('on the OPFS root a directory staged and renamed into place is never seen half there (#1122)', {
  timeout: 1_500_000,
}, async (t) => {
  const { page, bash } = await booted(chrome, t, { users: 'enforce' });
  await installPackage(page, 'wasm-coreutils');
  await installPackage(page, 'wasix-python', { skip: /^lib\/libpython[^/]*\.a$/ });
  await bash('mkdir -p /root/st', { cwd: '/' });
  await page.evaluate((text) => window.opfs.write('root/stw.py', text), WRITER);
  await page.evaluate((n) => {
    const spin = 'const end = Date.now() + 900000; while (Date.now() < end);';
    const url = URL.createObjectURL(new Blob([spin]));
    window.hogs = Array.from({ length: n }, () => new Worker(url));
  }, HOGS);
  const out = await page.run(
    {
      marker: () => window.__stage,
      quietMs: 60_000,
      maxMs: 1_200_000,
      label: 'the stage renames',
    },
    async (s) => {
      const poll = setInterval(async () => {
        const top = await window.opfs.list('root/st').catch(() => []);
        const files = await Promise.all(
          top.map((name) => window.opfs.list(`root/st/${name}/lib`).catch(() => []))
        );
        window.__stage = `${top.join(',')} ${files.map((f) => f.length).join(',')}`;
      }, 1000);
      const r = await window.kernel.run(['bash', '-c', s], { cwd: '/' });
      clearInterval(poll);
      return r.stdout + r.stderr;
    },
    `(python3 /root/stw.py; echo "writer $?" > /tmp/stage-writer) &\n${POLLER}\nwait\ncat /tmp/stage-writer`
  );
  await page.evaluate(() => {
    for (const hog of window.hogs) hog.terminate();
  });
  const lines = out.trim().split('\n');
  console.log(`stage renames: ${lines.at(-2)}`);
  assert.equal(lines.at(-1), 'writer 0', out.slice(-2000));
  assert.match(lines.at(-2), /^samples [1-9]\d* torn \d+$/, out.slice(-2000));
  assert.deepEqual(lines.slice(0, -2), [], `samples that were half there:\n${out.slice(0, 2000)}`);
});

test('the stage-rename poller flags a tree half there in one listing or one tree, and not a sample whose reads fall on either side of a rename (#2459)', {
  timeout: 600_000,
}, async (t) => {
  const { page, bash } = await booted(chrome, t, { users: 'enforce' });
  await installPackage(page, 'wasm-coreutils');
  const script = [
    'mkdir -p /root/sv && cd /root/sv',
    SAMPLE,
    tree('big', 1),
    tree('.stage2', 2),
    'tag a; list; mv big .old2; probe; mv .stage2 big; tag b; judge',
    'echo "renamed in before the second read: $c $p [$a] [$b]"',
    'tag a; list; mv big .old3; probe; tag b; mv .old2 big; judge',
    'echo "gone at the second read: $c $p [$a] [$b]"',
    'echo "torn $torn"',
    'rm big/package.json',
    'tag a; list; probe; tag b; judge',
    'rm big/lib/f1[3-9]?.js big/lib/f2??.js',
    'tag a; list; probe; tag b; judge',
    "echo '{}' > big/package.json",
    'tag a; list; probe; tag b; judge',
    `for i in {130..${FILES - 1}}; do echo "v1 $i" > big/lib/f$i.js; done`,
    'tag a; list; probe; tag b; judge',
    'echo "torn $torn"',
  ].join('\n');
  assert.deepEqual(
    await bash(script, { cwd: '/' }),
    ok(
      [
        `renamed in before the second read: ${FILES} 0 [v1 0] [v2 0]`,
        `gone at the second read: ${FILES} 0 [v2 0] []`,
        'torn 2',
        `partial ${FILES} package.json=0 in v1 0`,
        'partial 130 package.json=0',
        'partial 130 package.json=1',
        'torn 2',
        '',
      ].join('\n')
    )
  );
});
