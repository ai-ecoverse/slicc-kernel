import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, installPackage, ok } from './kernel.mjs';
import { peerTab, RMTREE, sh } from './rename-tabs.mjs';

const chrome = await launch();
after(() => chrome.close());

test('a directory fd keeps its zero-link inode after another tab removes and replaces its directory', {
  timeout: 120_000,
}, async (t) => {
  const { page, bash } = await booted(chrome, t);
  await installPackage(page, 'wasix-python', { skip: /^lib\/libpython[^/]*\.a$/ });
  const other = await peerTab(page);
  assert.deepEqual(await sh(other, RMTREE), ok('installed\n'));
  assert.deepEqual(
    await bash('mkdir -p /tmp/fd-peer/held /tmp/fd-peer/tree/sub', { cwd: '/' }),
    ok()
  );
  const probe = [
    'import errno,os,time',
    "fd=os.open('held',os.O_RDONLY|os.O_DIRECTORY)",
    'ino=os.fstat(fd).st_ino',
    "sub=os.open('tree/sub',os.O_RDONLY|os.O_DIRECTORY)",
    "os.chdir('tree/sub')",
    "print('ready',flush=True)",
    'end=time.monotonic()+30',
    "while not os.path.exists('/tmp/fd-peer/done') and time.monotonic()<end: time.sleep(0.02)",
    "assert os.path.exists('/tmp/fd-peer/done')",
    'while True:',
    '    try:',
    '        st=os.fstat(fd)',
    '        if st.st_nlink==0 and os.fstat(sub).st_nlink==0: break',
    '    except OSError as e:',
    '        if e.errno not in (errno.EAGAIN,errno.ENOENT): raise',
    "    if time.monotonic()>=end: raise RuntimeError('no notification for the held inode')",
    '    time.sleep(0.02)',
    "print(st.st_ino==ino,st.st_nlink,os.stat('/tmp/fd-peer/held').st_ino!=ino)",
    'for held in [fd,sub]:',
    '    try: print(os.listdir(held))',
    '    except OSError as e: print(errno.errorcode[e.errno])',
    "for action in [lambda:os.listdir('.'),lambda:open('new','w')]:",
    '    try: print(action())',
    '    except OSError as e: print(errno.errorcode[e.errno])',
  ].join('\n');
  const ready = await page.evaluate(async (code) => {
    const gate = Promise.withResolvers();
    let output = '';
    window.peerHeldFd = window.kernel.run(['python3', '-c', code], {
      cwd: '/tmp/fd-peer',
      onStdout: (s) => {
        output += s;
        if (output.includes('ready\n')) gate.resolve(true);
      },
    });
    return Promise.race([gate.promise, window.peerHeldFd.then(() => false)]);
  }, probe);
  assert.equal(ready, true);
  assert.deepEqual(
    await sh(
      other,
      'cd /tmp/fd-peer && rmdir held && mkdir held && : > held/new && rmtree /tmp/fd-peer/tree && : > done'
    ),
    ok()
  );
  assert.deepEqual(
    await page.evaluate(() => window.peerHeldFd),
    ok('ready\nTrue 0 True\nENOENT\nENOENT\nENOENT\nENOENT\n')
  );
});

for (const [name, replace] of [
  ['rm -r d; mv n d', 'mkdir /t/n && touch /t/n/x && rm -r /t/d && mv /t/n /t/d'],
  ['rm -r d; mkdir d', 'rm -r /t/d && mkdir /t/d && touch /t/d/x'],
]) {
  test(`on the OPFS root, a wasip1 program keeps a cwd that another tab replaces by "${name}" as the removed directory (#1164)`, async (t) => {
    const { page, bash } = await booted(chrome, t);
    await page.evaluate(
      (n) => window.copyTree('fixtures/heldcwd/', 'node_modules/heldcwd/', n),
      ['package.json', 'bin/heldcwd.wasm']
    );
    assert.deepEqual(
      await bash('rm -rf /t && mkdir -p /t/d /t/s && touch /t/d/old', { cwd: '/' }),
      ok()
    );
    const out = await page.evaluate(async (script) => {
      await window.secondKernel({});
      const held = window.kernel.run(
        [
          'bash',
          '-c',
          'cd /t/d && { until [ -e /t/s/go ]; do sleep 0.05; done; echo; } | heldcwd > /t/s/out; cd /; cat /t/s/out',
        ],
        { cwd: '/' }
      );
      const end = Date.now() + 60_000;
      while (Date.now() < end) {
        const r = await window.second.run(['bash', '-c', 'test -s /t/s/out'], { cwd: '/' });
        if (r.status === 0) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const replaced = await window.second.run(['bash', '-c', `${script} && touch /t/s/go`], {
        cwd: '/',
      });
      return { replaced, held: await held };
    }, replace);
    assert.equal(out.replaced.status, 0, out.replaced.stderr);
    assert.equal(
      out.held.stdout,
      'before [old]\nafter error entity not found\ncreate NotFound\nstat NotFound\nparent [d,s]\n',
      out.held.stderr
    );
  });
}

test('on the OPFS root, bash keeps a cwd that another tab replaces: ls fails, a glob matches nothing, and cd .. reaches the new one (#1164)', async (t) => {
  const { page, bash } = await booted(chrome, t);
  assert.deepEqual(
    await bash('rm -rf /t && mkdir -p /t/d /t/s && touch /t/d/old', { cwd: '/' }),
    ok()
  );
  const out = await page.evaluate(async () => {
    await window.secondKernel({});
    const held = window.kernel.run(
      [
        'bash',
        '-c',
        'cd /t/d && touch /t/s/ready && until [ -e /t/s/go ]; do sleep 0.05; done; ls; echo "ls=$?"; echo *; cd .. && ls d',
      ],
      { cwd: '/' }
    );
    const end = Date.now() + 60_000;
    while (Date.now() < end) {
      const r = await window.second.run(['bash', '-c', 'test -e /t/s/ready'], { cwd: '/' });
      if (r.status === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const replaced = await window.second.run(
      ['bash', '-c', 'mkdir /t/n && touch /t/n/x && rm -r /t/d && mv /t/n /t/d && touch /t/s/go'],
      { cwd: '/' }
    );
    return { replaced, held: await held };
  });
  assert.equal(out.replaced.status, 0, out.replaced.stderr);
  assert.equal(out.held.stdout, 'ls=2\n*\nx\n', out.held.stderr);
});
