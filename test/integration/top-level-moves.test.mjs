import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attachKernel, createNodeKernel } from '../../dist/node.js';
import { HOSTS, install, program } from './packages.mjs';

const RENAME = `export default async (ctx) => {
  const [from, to] = ctx.argv.slice(-2);
  await ctx.fs.rename(from, to);
}`;
const PYTHON = `import os, sys, threading
t = threading.Thread(target=lambda: os.rename(sys.argv[1], sys.argv[2]))
t.start()
t.join()`;

async function boot(t, { options, js }) {
  const kernel = await createNodeKernel({ users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasm-bash', 'wasm-coreutils', 'wasix-python');
  if (js) await program(kernel, 'jsrename', RENAME);
  await kernel.users.add({ name: 'cone' });
  const sh = async (script, more = {}) => {
    const r = await kernel.run(['bash', '-c', script], { cwd: '/', ...more });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  const out = async (script, more) => {
    const r = await sh(script, more);
    assert.deepEqual([r.status, r.stderr], [0, ''], script);
    return r.stdout;
  };
  const python = (from, to) => kernel.run(['python3', '-c', PYTHON, from, to], { cwd: '/' });
  const movers = [
    (from, to) => sh(`mv ${from} ${to}`),
    ...(js ? [(from, to) => sh(`jsrename ${from} ${to}`)] : []),
  ];
  const move = async (mover, from, to) => {
    const r = await mover(from, to);
    assert.deepEqual([r.status, r.stderr], [0, ''], `${from} ${to}`);
  };
  return { kernel, sh, out, movers, python, move };
}

for (const host of HOSTS) {
  const title = { timeout: 120_000, skip: host.skip };

  test(`mv renames an ordinary top-level folder (${host.name}, #2988)`, title, async (t) => {
    const { kernel, sh, out, movers, move } = await boot(t, host);
    await out('mkdir -p /one/in && echo text > /one/in/f && chmod 750 /one && chown cone /one');
    const look = (at) => out(`stat -c '%a %U' ${at}; cat ${at}/in/f; ls -A ${at}`);
    const before = await look('/one');
    let at = '/one';
    for (const [i, mover] of movers.entries()) {
      await move(mover, at, `/moved${i}`);
      assert.equal((await sh(`ls -d ${at}`)).stdout, '');
      at = `/moved${i}`;
      assert.equal(await look(at), before);
    }
    await out(`mkdir /empty && mv -T ${at} /empty && mkdir /into && mv /empty /into`);
    assert.equal(await look('/into/empty'), before);
    await out('mv /into/empty /one');
    assert.equal(await look('/one'), before);

    if (host.options.emscripten === 'kernel')
      assert.equal(
        await out(
          'ino=$(stat -c %i /one); cd /one/in; exec 5< f; mv /one /two; /bin/pwd; cat <&5 f; [ $ino = $(stat -c %i /two) ] && echo same'
        ),
        '/two/in\ntext\nsame\n'
      );
    else await out('mv /one /two');
    const full = await sh('mkdir -p /full/f && mv -T /two /full');
    assert.equal(full.status, 1);
    assert.match(full.stderr, /not empty/);
    assert.equal(await look('/two'), before);

    const denied = await sh('mv /two /three', { user: 'cone' });
    assert.equal(denied.status, 1);
    assert.match(denied.stderr, /Permission denied/);
    assert.equal(await look('/two'), before);

    await kernel.mount({ type: 'tmpfs', source: 'none', target: '/full/f' });
    for (const from of ['/full', '/full/f', '/dev', '/dev/shm']) {
      const busy = await sh(`mv ${from} /four`);
      assert.match(busy.stderr, /^mv: cannot move .*: Resource busy\n$/, from);
      assert.equal((await sh('ls -d /four')).stdout, '', from);
    }
  });

  test(
    `mv of a folder that has to stay in / fails and leaves every file in it (${host.name})`,
    title,
    async (t) => {
      const { sh, out } = await boot(t, host);
      await out(`for at in /home/cone/deep /home/plain /tmp/work /usr/local /dev/shm/in; do
      mkdir -p $at && echo "$at" > $at/file; done; echo top > /tmp/top; mkdir -p /srv /empty`);
      const list = () =>
        out(`ls -AR /home /tmp /usr /bin /dev/shm /srv /empty; ls /
        cat /home/*/file /home/cone/deep/file /tmp/*/file /tmp/top /usr/local/file /dev/shm/in/file`);
      const before = await list();
      for (const from of [
        '/home',
        '/tmp',
        '/usr',
        '/bin',
        '/dev',
        '/proc',
        '/sys',
        '/dev/shm',
        '/home/',
      ])
        for (const to of ['/moved', '/srv/moved', '/srv', '/dev/shm/moved']) {
          if (to.startsWith(from)) continue;
          const r = await sh(`mv ${from} ${to}`);
          assert.equal(r.status, 1, `${from} ${to}`);
          assert.match(r.stderr, /^mv: cannot move .*: Resource busy\n$/, `${from} ${to}`);
          assert.equal(await list(), before, `${from} ${to}`);
        }
      for (const to of ['/home', '/tmp', '/usr', '/bin'])
        assert.equal((await sh(`mv -T /empty ${to}`)).status, 1, to);
      await sh('mv /home /tmp/moved', { user: 'cone' });
      assert.equal(await list(), before);
      await out('mv /home/plain /srv/plain && mv /tmp/top /srv/top && mv /srv/plain /home/plain');
      assert.equal(await out('cat /home/plain/file /srv/top'), '/home/plain\ntop\n');
    }
  );

  test(
    `mv renames a top-level link, wherever it points (${host.name}, #2990)`,
    title,
    async (t) => {
      const { sh, out, python, move, ...made } = await boot(t, host);
      const movers = [...made.movers, python];
      await out('mkdir -p /srv/folder /other && echo kept > /srv/folder/f && echo kept > /other/f');
      const kept = () => out('cat /srv/folder/f /other/f; ls -A /srv/folder /other');
      const before = await kept();
      for (const [target, name] of [
        ['/srv/folder', 'folder'],
        ['other', 'relative'],
        ['/srv/folder/f', 'file'],
        ['/gone', 'dangling'],
        ['/proc/self', 'process'],
      ]) {
        const tops = [`/${name}`, `/${name}1`, `/srv/${name}2`, `/${name}3`, `/dev/shm/${name}4`];
        await out(`ln -s ${target} /${name}`);
        for (const [i, from] of tops.entries()) {
          const to = tops[i + 1] ?? `/${name}`;
          for (const mover of i === 0 ? movers : movers.slice(0, 1)) {
            const crossing = `${from}${to}`.includes('/dev/shm');
            await move(mover, from, to);
            assert.equal(await out(`readlink ${to}`), `${target}\n`);
            assert.equal((await sh(`ls -d ${from}`)).stdout, '', `${from} ${to}`);
            assert.equal(await kept(), before, `${from} ${to}`);
            if (crossing) continue;
            await move(mover, to, from);
          }
          if (!`${from}${to}`.includes('/dev/shm')) await out(`mv ${from} ${to}`);
        }
        await out(`rm /${name}`);
        assert.equal(await kept(), before, target);
      }
    }
  );

  test(
    `a top-level link to a folder is entered, listed, written and removed as a link (${host.name}, #2990)`,
    title,
    async (t) => {
      const { kernel, out } = await boot(t, host);
      await out('mkdir -p /srv/folder && ln -s /srv/folder /link');
      assert.equal(
        await out(
          'cd /link && /bin/pwd && echo new > f && mkdir d && ls /link/ && stat -c %F /link'
        ),
        '/srv/folder\nd\nf\nsymbolic link\n'
      );
      assert.equal(
        await out('rmdir /link/d && cat /srv/folder/f && rm /link && ls /srv/folder'),
        'new\nf\n'
      );

      const client = await attachKernel(await kernel.connect());
      await client.fs.rename('/home', '/srv/home');
      await client.fs.symlink('/srv/home', '/home');
      assert.equal(
        await out('cd && /bin/pwd && echo mine > ~/f && ls -A /home && cat /srv/home/cone/f', {
          user: 'cone',
        }),
        '/srv/home/cone\ncone\nmine\n'
      );
    }
  );
}
