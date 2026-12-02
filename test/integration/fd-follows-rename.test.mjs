import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { written } from './fd-follows-rename.mjs';
import { booted, installPackage, ok } from './kernel.mjs';
import { sh } from './rename-tabs.mjs';

const chrome = await launch();
after(() => chrome.close());

test("a program's open file follows a rename of its directory by another process in the same kernel (#1257)", {
  timeout: 1_500_000,
}, async (t) => {
  const { page } = await booted(chrome, t);
  await installPackage(page, 'wasm-coreutils');
  await installPackage(page, 'wasix-python', { skip: /^lib\/libpython[^/]*\.a$/ });
  for (let round = 0; round < 6; round++) {
    const dir = `/root/fd1-${round}`;
    await written(page, page, {
      dir,
      file: `${dir}/a/log`,
      from: `${dir}/a`,
      to: `${dir}/b`,
      renamed: `${dir}/b/log`,
    });
  }
});

test("a program's open file follows a rename of the file itself by another process (#1257)", {
  timeout: 1_500_000,
}, async (t) => {
  const { page } = await booted(chrome, t);
  await installPackage(page, 'wasm-coreutils');
  await installPackage(page, 'wasix-python', { skip: /^lib\/libpython[^/]*\.a$/ });
  for (let round = 0; round < 6; round++) {
    const dir = `/root/fd2-${round}`;
    await written(page, page, {
      dir,
      file: `${dir}/a/f`,
      from: `${dir}/a/f`,
      to: `${dir}/a/g`,
      renamed: `${dir}/a/g`,
    });
  }
});

test("an Emscripten program's open file follows a rename of its directory by another process (#1257)", {
  timeout: 1_500_000,
}, async (t) => {
  const { page } = await booted(chrome, t);
  await installPackage(page, 'wasm-coreutils');
  const dir = '/root/fd3';
  assert.deepEqual(await sh(page, `mkdir -p ${dir}/a && echo made`), ok('made\n'));
  await page.evaluate((d) => {
    window.teeRun = window.kernel.run(
      [
        'bash',
        '-c',
        `n=0; while [ $n -lt 400 ]; do echo $n; n=$((n+1)); [ $n -eq 50 ] && until [ -e ${d}/moved ]; do :; done; done | tee -a ${d}/a/log > /dev/null; echo tee $?`,
      ],
      { cwd: '/' }
    );
  }, dir);
  for (;;) {
    const r = await sh(page, `[ -s ${dir}/a/log ] && echo yes || echo no`);
    if (r.stdout === 'yes\n') break;
  }
  assert.deepEqual(
    await sh(page, `mv ${dir}/a ${dir}/b && : > ${dir}/moved && echo moved`),
    ok('moved\n')
  );
  const teed = await page.evaluate(() => window.teeRun);
  assert.deepEqual(teed, ok('tee 0\n'));
  assert.deepEqual(
    await sh(
      page,
      `wc -l < ${dir}/b/log; tail -1 ${dir}/b/log; [ -e ${dir}/a ] && echo old || echo gone`
    ),
    ok('400\n399\ngone\n')
  );
});

test('renames by one program while it holds files open cost it no extra kernel calls, and /t/ab is not moved by /t/a (#1257)', {
  timeout: 1_500_000,
}, async (t) => {
  const { page } = await booted(chrome, t);
  await installPackage(page, 'wasm-coreutils');
  await installPackage(page, 'wasix-python', { skip: /^lib\/libpython[^/]*\.a$/ });
  const script = [
    'import os',
    "os.makedirs('/root/fd5/t/a', exist_ok=True)",
    "os.makedirs('/root/fd5/t/ab', exist_ok=True)",
    "held = open('/root/fd5/t/ab/held', 'a')",
    "calls = lambda: int(open('/proc/sys/kernel/slicc_fs_calls').read())",
    'before = calls()',
    'for i in range(200):',
    "    open(f'/root/fd5/t/a/x{i}', 'w').close()",
    "    os.rename(f'/root/fd5/t/a/x{i}', f'/root/fd5/t/a/y{i}')",
    "    held.write(f'{i}\\n'); held.flush()",
    'used = calls() - before',
    'held.close()',
    'print(used)',
  ].join('\n');
  const r = await page.evaluate(
    (s) => window.kernel.run(['python3', '-c', s], { cwd: '/' }),
    script
  );
  assert.equal(r.status, 0, r.stderr);
  const used = Number(r.stdout);
  console.log(`kernel calls for 200 creates, renames and appends: ${used}`);
  assert.deepEqual(
    await sh(page, 'wc -l < /root/fd5/t/ab/held; ls /root/fd5/t/a | wc -l'),
    ok('200\n200\n')
  );
  assert.ok(used < 200 * 7.5, `${used} kernel calls, where main makes 1405`);
});
