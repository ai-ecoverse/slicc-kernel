import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, installPackage, ok } from './kernel.mjs';
import { PEER_WORKER, peerTab, sh } from './rename-tabs.mjs';

const chrome = await launch();
after(() => chrome.close());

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
        channel.postMessage({ id: 'h', seq, ...m });
      }),
    msg
  );

const HOLDER = (dir) =>
  [
    'import os, time',
    `fd = os.open('${dir}/f', os.O_RDWR)`,
    `open('${dir}/opened', 'w').close()`,
    `while not os.path.exists('${dir}/go'): time.sleep(0.02)`,
    'out = []',
    'try:',
    '    out.append(os.pread(fd, 16, 0).decode().strip())',
    '    os.ftruncate(fd, 0)',
    "    os.pwrite(fd, b'kept', 0)",
    '    os.fsync(fd)',
    '    out.append(os.pread(fd, 16, 0).decode().strip())',
    '    os.close(fd)',
    'except OSError as e:',
    "    out.append(f'errno {e.errno}')",
    "print(' '.join(out))",
  ].join('\n');

async function setup(t, dir) {
  const { page } = await booted(chrome, t, { worker: '/rename/pause-worker.js?id=h' });
  await installPackage(page, 'wasm-coreutils');
  await installPackage(page, 'wasix-python', { skip: /^lib\/libpython[^/]*\.a$/ });
  const other = await peerTab(page);
  assert.deepEqual(
    await sh(page, `rm -rf ${dir} && mkdir -p ${dir} && echo old > ${dir}/f && echo made`),
    ok('made\n')
  );
  await page.evaluate((s) => {
    window.holder = window.kernel.run(['python3', '-c', s], { cwd: '/' });
  }, HOLDER(dir));
  while (!(await page.evaluate((p) => window.opfs.exists(p), `${dir.slice(1)}/opened`)))
    await new Promise((resolve) => setTimeout(resolve, 20));
  return { page, other };
}

const kept = (page) =>
  page.evaluate(async () => {
    const top = await navigator.storage.getDirectory();
    const dir = await top.getDirectoryHandle('.slicc-unlinked').catch(() => undefined);
    if (!dir) return [];
    const out = [];
    for await (const [, handle] of dir.entries()) out.push(await (await handle.getFile()).text());
    return out;
  });

test("another tab's rm of a file this tab holds open keeps it for the descriptor, which writes it back without making the name again (#1409)", {
  timeout: 900_000,
}, async (t) => {
  const dir = '/root/pk1';
  const { page, other } = await setup(t, dir);
  assert.deepEqual(await sh(other, `rm ${dir}/f && echo removed`), ok('removed\n'));
  assert.deepEqual(await kept(page), ['old\n']);
  await sh(page, `: > ${dir}/go`);
  const r = await page.evaluate(() => window.holder);
  console.log(`live holder: ${r.stdout.trim()} ${r.stderr.trim()}`);
  assert.equal(r.stdout, 'old kept\n');
  assert.equal((await sh(other, `[ -e ${dir}/f ] && echo back || echo gone`)).stdout, 'gone\n');
});

test('an rm by another tab of a file a frozen tab holds open succeeds, keeps the file, and the thawed descriptor reads it (#1409)', {
  timeout: 900_000,
}, async (t) => {
  const dir = '/root/pk2';
  const { page, other } = await setup(t, dir);
  await steer(page, { set: { freeze: true } });
  assert.deepEqual(
    await sh(other, `rm ${dir}/f && [ ! -e ${dir}/f ] && echo removed`),
    ok('removed\n')
  );
  assert.deepEqual(await kept(other), ['old\n']);
  await steer(page, { thaw: true });
  await sh(page, `: > ${dir}/go`);
  const r = await page.evaluate(() => window.holder);
  assert.equal(r.stdout, 'old kept\n');
  assert.equal((await sh(other, `[ -e ${dir}/f ] && echo back || echo gone`)).stdout, 'gone\n');
});

test('a rename over a file a frozen tab holds open is EBUSY and changes nothing; unfrozen, it goes ahead and the descriptor keeps its file (#1409)', {
  timeout: 900_000,
}, async (t) => {
  const dir = '/root/pk3';
  const { page, other } = await setup(t, dir);
  await steer(page, { set: { freeze: true } });
  const busy = await sh(other, `cd ${dir} && echo NEW > h && mv h f; echo "rc=$?"; cat f h`);
  console.log(`frozen rename-over: ${JSON.stringify(busy)}`);
  assert.match(busy.stdout, /rc=1\nold\nNEW\n$/);
  await steer(page, { thaw: true });
  assert.deepEqual(await sh(other, `cd ${dir} && mv h f && cat f`), ok('NEW\n'));
  await sh(page, `: > ${dir}/go`);
  const r = await page.evaluate(() => window.holder);
  console.log(`thawed holder: ${r.stdout.trim()} ${r.stderr.trim()}`);
  assert.equal(r.stdout, 'old kept\n');
  assert.equal((await sh(other, `cat ${dir}/f`)).stdout, 'NEW\n');
});

test('a holder whose tab runs 4(a) only (holds without an instance) is never asked: rm and a rename over its file behave as before (#1607 review)', {
  timeout: 900_000,
}, async (t) => {
  const dir = '/root/pk4';
  const { page } = await booted(chrome, t, { worker: `${PEER_WORKER}?holds-only=1` });
  await installPackage(page, 'wasm-coreutils');
  await installPackage(page, 'wasix-python', { skip: /^lib\/libpython[^/]*\.a$/ });
  const sender = crypto.randomUUID();
  const other = await peerTab(page, { worker: `${PEER_WORKER}?sender=${sender}` });
  assert.deepEqual(
    await sh(
      page,
      `rm -rf ${dir} && mkdir -p ${dir} && echo old > ${dir}/f && echo old > ${dir}/f2 && echo made`
    ),
    ok('made\n')
  );
  await page.evaluate(
    (s) => {
      window.holder = window.kernel.run(['python3', '-c', s], { cwd: '/' });
    },
    HOLDER(dir).replace(
      `os.open('${dir}/f', os.O_RDWR)`,
      `os.open('${dir}/f', os.O_RDWR); fd2 = os.open('${dir}/f2', os.O_RDWR)`
    )
  );
  while (!(await page.evaluate((p) => window.opfs.exists(p), `${dir.slice(1)}/opened`)))
    await new Promise((resolve) => setTimeout(resolve, 20));
  for (;;) {
    const listed = (await sh(other, 'cat /proc/sys/kernel/slicc_peer_held')).stdout;
    if (listed.includes(`${dir}/f2`)) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.deepEqual(
    await sh(other, `rm ${dir}/f && test ! -e ${dir}/f && echo removed`),
    ok('removed\n')
  );
  assert.deepEqual(
    await sh(other, `cd ${dir} && echo NEW > h && mv h f2 && test ! -e h && cat f2`),
    ok('NEW\n')
  );
  const asks = await other.evaluate(
    (key) =>
      new Promise((resolve) => {
        const channel = new BroadcastChannel('rename-peer-control');
        const id = crypto.randomUUID();
        channel.onmessage = ({ data }) => {
          if (data?.done !== id) return;
          channel.close();
          resolve(data.keepAsks);
        };
        channel.postMessage({ keepBarrier: true, sender: key, id });
      }),
    sender
  );
  assert.equal(asks, 0, 'the 4(a) holder was asked to keep');
  assert.deepEqual(await kept(other), []);
  await sh(page, `: > ${dir}/go`);
  await page.evaluate(() => window.holder);
});

test("a holder's gate on a path opens when the tab that asked for it goes away before saying kept (#1607 review)", {
  timeout: 900_000,
}, async (t) => {
  const dir = '/root/pk5';
  const { page } = await booted(chrome, t);
  await installPackage(page, 'wasm-coreutils');
  await installPackage(page, 'wasix-python', { skip: /^lib\/libpython[^/]*\.a$/ });
  const other = await peerTab(page, { worker: '/rename/pause-worker.js?id=h' });
  assert.deepEqual(
    await sh(page, `rm -rf ${dir} && mkdir -p ${dir} && echo old > ${dir}/f && echo made`),
    ok('made\n')
  );
  await page.evaluate((s) => {
    window.holder = window.kernel.run(['python3', '-c', s], { cwd: '/' });
  }, HOLDER(dir));
  while (!(await page.evaluate((p) => window.opfs.exists(p), `${dir.slice(1)}/opened`)))
    await new Promise((resolve) => setTimeout(resolve, 20));
  for (;;) {
    const listed = (await sh(other, 'cat /proc/sys/kernel/slicc_peer_held')).stdout;
    if (listed.includes(`${dir}/f`)) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await steer(other, { set: { freeze: true } });
  await other.evaluate((d) => {
    window.removing = window.kernel.run(['bash', '-c', `rm ${d}/f`], { cwd: '/' });
  }, dir);
  await new Promise((resolve) => setTimeout(resolve, 300));
  await other.close();
  const t0 = Date.now();
  await sh(page, `: > ${dir}/go`);
  const r = await page.evaluate(() => window.holder);
  const took = Date.now() - t0;
  console.log(`gate after the asker left: ${took} ms; ${r.stdout.trim()} ${r.stderr.trim()}`);
  assert.ok(took < 8000, `the holder waited ${took} ms`);
  assert.equal(r.stdout, 'old kept\n');
});

test('a rename onto, or a removal of the directory of, a file another tab holds open that fails leaves the file where it was (#1607 review)', {
  timeout: 900_000,
}, async (t) => {
  const dir = '/root/pk6';
  const { page, other } = await setup(t, dir);
  for (;;) {
    const listed = (await sh(other, 'cat /proc/sys/kernel/slicc_peer_held')).stdout;
    if (listed.includes(`${dir}/f`)) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const tries = await sh(
    other,
    [
      `mv ${dir}/missing ${dir}/f; echo "mv=$?"`,
      `rmdir ${dir}; echo "rmdir=$?"`,
      `mkdir -p /root/pk6e && python3 -c "import os; os.rename('/root/pk6e', '${dir}')" 2> /dev/null; echo "dir=$?"`,
      `cat ${dir}/f`,
    ].join('; ')
  );
  console.log(`failed ops: ${JSON.stringify(tries)}`);
  assert.match(tries.stdout, /mv=1\nrmdir=1\ndir=1\nold\n$/);
  assert.deepEqual(await kept(other), []);
  await sh(page, `: > ${dir}/go`);
  const r = await page.evaluate(() => window.holder);
  assert.equal(r.stdout, 'old kept\n');
  assert.equal((await sh(other, `cat ${dir}/f`)).stdout, 'kept');
});

test('a file held before another tab joins is kept for its holder when that tab removes it (#1522)', {
  timeout: 900_000,
}, async (t) => {
  const dir = '/root/pk7';
  const { page } = await booted(chrome, t);
  await installPackage(page, 'wasm-coreutils');
  await installPackage(page, 'wasix-python', { skip: /^lib\/libpython[^/]*\.a$/ });
  assert.deepEqual(
    await sh(page, `rm -rf ${dir} && mkdir -p ${dir} && echo old > ${dir}/f && echo made`),
    ok('made\n')
  );
  await page.evaluate((s) => {
    window.holder = window.kernel.run(['python3', '-c', s], { cwd: '/' });
  }, HOLDER(dir));
  while (!(await page.evaluate((p) => window.opfs.exists(p), `${dir.slice(1)}/opened`)))
    await new Promise((resolve) => setTimeout(resolve, 20));
  const other = await peerTab(page);
  let listed = '';
  for (let i = 0; i < 200 && !listed.includes(`${dir}/f`); i++) {
    listed = (await sh(other, 'cat /proc/sys/kernel/slicc_peer_held')).stdout;
    if (!listed.includes(`${dir}/f`)) await new Promise((resolve) => setTimeout(resolve, 25));
  }
  console.log(`joined peer sees: ${JSON.stringify(listed)}`);
  assert.deepEqual(await sh(other, `rm ${dir}/f && echo removed`), ok('removed\n'));
  assert.deepEqual(await kept(other), ['old\n']);
  await sh(page, `: > ${dir}/go`);
  const r = await page.evaluate(() => window.holder);
  console.log(`held before the join: ${r.stdout.trim()} ${r.stderr.trim()}`);
  assert.equal(r.stdout, 'old kept\n');
});

test('two renames over a held file from another tab whose requests overlap at the holder both go ahead, without waiting out the gate cap (#1608)', {
  timeout: 900_000,
}, async (t) => {
  const dir = '/root/pk8';
  const { page, other } = await setup(t, dir);
  for (;;) {
    const listed = (await sh(other, 'cat /proc/sys/kernel/slicc_peer_held')).stdout;
    if (listed.includes(`${dir}/f`)) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await steer(page, { set: { freeze: true } });
  await page.evaluate(() => {
    window.keepings = 0;
    const channel = new BroadcastChannel('pause-control');
    channel.onmessage = ({ data }) => {
      if (data?.id === 'h' && data.keepings !== undefined) window.keepings = data.keepings;
    };
  });
  const both = other.evaluate(
    (d) =>
      window.kernel.run(
        [
          'bash',
          '-c',
          `cd ${d} && echo A > a && echo B > b && { mv a f & p1=$!; mv b f & p2=$!; wait $p1; r1=$?; wait $p2; r2=$?; echo "r1=$r1 r2=$r2"; cat f; }`,
        ],
        { cwd: '/' }
      ),
    dir
  );
  while ((await page.evaluate(() => window.keepings)) < 2)
    await new Promise((resolve) => setTimeout(resolve, 20));
  const t0 = Date.now();
  await steer(page, { thaw: true });
  const r = await both;
  const took = Date.now() - t0;
  const out = typeof r.stdout === 'string' ? r.stdout : new TextDecoder().decode(r.stdout);
  const err = typeof r.stderr === 'string' ? r.stderr : new TextDecoder().decode(r.stderr);
  console.log(`two renames over: ${took} ms ${JSON.stringify(out)} ${JSON.stringify(err)}`);
  assert.match(out, /^r1=0 r2=0\n[AB]\n$/, err);
  assert.ok(took < 8000, `the renames took ${took} ms`);
  await sh(page, `: > ${dir}/go`);
  const h = await page.evaluate(() => window.holder);
  assert.equal(h.stdout, 'old kept\n');
});

test('while a rename over a file that another tab holds waits for that tab, a program here still reads the file it has open', {
  timeout: 900_000,
}, async (t) => {
  const dir = '/root/pk9';
  const { page, other } = await setup(t, dir);
  while (!(await sh(other, 'cat /proc/sys/kernel/slicc_peer_held')).stdout.includes(`${dir}/f`))
    await new Promise((resolve) => setTimeout(resolve, 20));
  await steer(page, { set: { freeze: true } });
  const script = `cd ${dir} && echo A > a && exec 3< f && { mv a f; echo "rc=$?" > moved; } & cd ${dir}; exec 3< f; sleep 0.5; read -r x <&3; [ -e moved ] && x="late $x"; echo "$x" > read; wait; cat moved read f`;
  const both = other.evaluate((s) => window.kernel.run(['bash', '-c', s], { cwd: '/' }), script);
  const there = () => other.evaluate((p) => window.opfs.exists(p), `${dir.slice(1)}/read`);
  const until = Date.now() + 8000;
  while (Date.now() < until && !(await there())) await new Promise((r) => setTimeout(r, 20));
  const early = await there();
  await steer(page, { thaw: true });
  const r = await both;
  assert.deepEqual([early, r.stdout, r.stderr], [true, 'rc=0\nold\nA\n', '']);
  await sh(page, `: > ${dir}/go`);
  assert.equal((await page.evaluate(() => window.holder)).stdout, 'old kept\n');
});

for (const occupy of [false, true]) {
  test(`a rename over another tab's held file that fails after the file was set aside ${occupy ? 'leaves it kept for the holder when its name was taken meanwhile' : 'puts it back, and the holder reads it there'} (#1608 d, guard)`, {
    timeout: 900_000,
  }, async (t) => {
    const dir = `/root/pkr${occupy ? 'o' : ''}`;
    const { page } = await booted(chrome, t);
    await installPackage(page, 'wasm-coreutils');
    await installPackage(page, 'wasix-python', { skip: /^lib\/libpython[^/]*\.a$/ });
    const other = await peerTab(page, {
      worker: `/rename/faulty-rm-worker.js?stuck=a${occupy ? `&occupy=${dir}/f` : ''}`,
    });
    assert.deepEqual(
      await sh(page, `rm -rf ${dir} && mkdir -p ${dir} && echo old > ${dir}/f && echo made`),
      ok('made\n')
    );
    await page.evaluate((s) => {
      window.holder = window.kernel.run(['python3', '-c', s], { cwd: '/' });
    }, HOLDER(dir));
    while (!(await page.evaluate((p) => window.opfs.exists(p), `${dir.slice(1)}/opened`)))
      await new Promise((resolve) => setTimeout(resolve, 20));
    for (;;) {
      const listed = (await sh(other, 'cat /proc/sys/kernel/slicc_peer_held')).stdout;
      if (listed.includes(`${dir}/f`)) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const mv = await sh(other, `cd ${dir} && echo A > a && mv a f; echo "rc=$?"; cat f`);
    console.log(`failed mv${occupy ? ' (name taken)' : ''}: ${JSON.stringify(mv)}`);
    assert.match(mv.stdout, occupy ? /rc=1\nNEW$/ : /rc=1\nold\n$/);
    await sh(page, `: > ${dir}/go`);
    const r = await page.evaluate(() => window.holder);
    console.log(`holder: ${r.stdout.trim()} ${r.stderr.trim()}`);
    assert.equal(r.stdout, 'old kept\n');
    if (!occupy) assert.equal((await sh(other, `cat ${dir}/f`)).stdout, 'kept');
  });
}

const KERNEL_HOLDER = (dir) =>
  [
    'import os, time',
    `fd = os.open('${dir}/f', os.O_RDWR)`,
    "os.system('true')",
    `open('${dir}/opened', 'w').close()`,
    `while not os.path.exists('${dir}/go'): time.sleep(0.02)`,
    'try:',
    '    print(os.pread(fd, 16, 0).decode().strip())',
    'except OSError as e:',
    "    print(f'errno {e.errno}')",
  ].join('\n');

for (const [name, early] of [
  ['while the root is shared', true],
  ['before another tab joins', false],
]) {
  test(`a file held through a kernel descriptor ${name} is kept for it when another tab removes it (#1608 a)`, {
    timeout: 900_000,
  }, async (t) => {
    const dir = `/root/pk9${early ? 'a' : 'b'}`;
    const { page } = await booted(chrome, t);
    await installPackage(page, 'wasm-coreutils');
    await installPackage(page, 'wasix-python', { skip: /^lib\/libpython[^/]*\.a$/ });
    let other = early ? await peerTab(page) : undefined;
    assert.deepEqual(
      await sh(page, `rm -rf ${dir} && mkdir -p ${dir} && echo old > ${dir}/f && echo made`),
      ok('made\n')
    );
    await page.evaluate((s) => {
      window.holder = window.kernel.run(['python3', '-c', s], { cwd: '/' });
    }, KERNEL_HOLDER(dir));
    while (!(await page.evaluate((p) => window.opfs.exists(p), `${dir.slice(1)}/opened`)))
      await new Promise((resolve) => setTimeout(resolve, 20));
    other ??= await peerTab(page);
    let listed = '';
    for (let i = 0; i < 200 && !listed.includes(`${dir}/f`); i++) {
      listed = (await sh(other, 'cat /proc/sys/kernel/slicc_peer_held')).stdout;
      if (!listed.includes(`${dir}/f`)) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.deepEqual(await sh(other, `rm ${dir}/f && echo removed`), ok('removed\n'));
    await sh(page, `: > ${dir}/go`);
    const r = await page.evaluate(() => window.holder);
    console.log(
      `kernel holder ${name}: listed ${JSON.stringify(listed)}; ${r.stdout.trim()} ${r.stderr.trim()}`
    );
    assert.equal(r.stdout, 'old\n');
  });
}

test('a file held through a kernel descriptor follows its rename for the hold, so another tab removing it at the new name keeps it (#1652 review)', {
  timeout: 900_000,
}, async (t) => {
  const dir = '/root/pk9r';
  const { page } = await booted(chrome, t);
  await installPackage(page, 'wasm-coreutils');
  await installPackage(page, 'wasix-python', { skip: /^lib\/libpython[^/]*\.a$/ });
  const other = await peerTab(page);
  assert.deepEqual(
    await sh(page, `rm -rf ${dir} && mkdir -p ${dir} && echo old > ${dir}/f && echo made`),
    ok('made\n')
  );
  await page.evaluate((s) => {
    window.holder = window.kernel.run(['python3', '-c', s], { cwd: '/' });
  }, KERNEL_HOLDER(dir));
  while (!(await page.evaluate((p) => window.opfs.exists(p), `${dir.slice(1)}/opened`)))
    await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(await sh(page, `mv ${dir}/f ${dir}/g && echo moved`), ok('moved\n'));
  let listed = '';
  for (let i = 0; i < 200 && !listed.includes(`${dir}/g`); i++) {
    listed = (await sh(other, 'cat /proc/sys/kernel/slicc_peer_held')).stdout;
    if (!listed.includes(`${dir}/g`)) await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(listed.includes(`${dir}/g`) && !listed.includes(`${dir}/f`), listed);
  assert.deepEqual(await sh(other, `rm ${dir}/g && echo removed`), ok('removed\n'));
  await sh(page, `: > ${dir}/go`);
  const r = await page.evaluate(() => window.holder);
  console.log(`kernel holder after a rename: ${r.stdout.trim()} ${r.stderr.trim()}`);
  assert.equal(r.stdout, 'old\n');
});

test("a JS program's file held through the kernel follows the program's own rename for the hold, with no other process running (#1652 review)", {
  timeout: 900_000,
}, async (t) => {
  const dir = '/root/pkjs';
  const { page } = await booted(chrome, t);
  await installPackage(page, 'wasm-coreutils');
  const other = await peerTab(page);
  assert.deepEqual(
    await sh(page, `rm -rf ${dir} && mkdir -p ${dir} && echo old > ${dir}/f && echo made`),
    ok('made\n')
  );
  await page.evaluate((d) => {
    window.holder = window.kernel.run(['jstest', 'holdrename', d], { cwd: '/' });
  }, dir);
  while (!(await page.evaluate((p) => window.opfs.exists(p), `${dir.slice(1)}/opened`)))
    await new Promise((resolve) => setTimeout(resolve, 20));
  await page.evaluate((p) => window.opfs.write(p, ''), `${dir.slice(1)}/go1`);
  while (!(await page.evaluate((p) => window.opfs.exists(p), `${dir.slice(1)}/renamed`)))
    await new Promise((resolve) => setTimeout(resolve, 20));
  let listed = '';
  for (let i = 0; i < 200 && !listed.includes(`${dir}/g`); i++) {
    listed = (await sh(other, 'cat /proc/sys/kernel/slicc_peer_held')).stdout;
    if (!listed.includes(`${dir}/g`)) await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(listed.includes(`${dir}/g`) && !listed.includes(`${dir}/f`), listed);
  assert.deepEqual(await sh(other, `rm ${dir}/g && echo removed`), ok('removed\n'));
  await page.evaluate((p) => window.opfs.write(p, ''), `${dir.slice(1)}/go2`);
  const r = await page.evaluate(() => window.holder);
  const out = typeof r.stdout === 'string' ? r.stdout : new TextDecoder().decode(r.stdout);
  console.log(`js holder after its own rename: ${out.trim()}`);
  assert.equal(out, 'old\n');
});
