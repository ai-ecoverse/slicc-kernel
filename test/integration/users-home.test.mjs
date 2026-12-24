import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import wabtInit from 'wabt';
import { attachKernel, createKernel } from '../../dist/index.js';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';
import { fakeCronClock } from '../../dist/testing.js';
import { MemoryMeta } from '../../src/fs/meta.ts';

const TIMEOUT = { timeout: 120_000 };
const JSPI = typeof WebAssembly.Suspending === 'function';
const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);

const JS = `export default async function main(ctx) {
  await ctx.write(1, ctx.env.HOME + '\\n');
}`;

const WASI = `(module
  (import "wasi_snapshot_preview1" "environ_get" (func $get (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "environ_sizes_get" (func $sizes (param i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (memory (export "memory") 1)
  (func (export "_start")
    (drop (call $sizes (i32.const 0) (i32.const 12)))
    (drop (call $get (i32.const 1024) (i32.const 8192)))
    (i32.store (i32.const 8) (i32.const 8192))
    (drop (call $write (i32.const 1) (i32.const 8) (i32.const 1) (i32.const 4)))))`;

async function boot(t, options = {}, root = memoryRoot()) {
  const kernel = await createNodeKernel({ root, ...options });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) {
    const base = fileURLToPath(new URL(`${name}/`, modules));
    for (const entry of await readdir(base, { recursive: true, withFileTypes: true })) {
      const file = join(entry.parentPath, entry.name);
      if (entry.isFile())
        await kernel.writeFile(
          `/node_modules/@ai-ecoverse/${name}/${relative(base, file)}`,
          await readFile(file)
        );
    }
  }
  const commands = {
    jshome: { abi: 'js', module: 'home.mjs' },
    wasihome: { abi: 'wasi', wasm: 'home.wasm' },
  };
  const wabt = await wabtInit();
  const { buffer } = wabt.parseWat('home.wat', WASI).toBinary({});
  await kernel.writeFile(
    '/node_modules/homes/package.json',
    JSON.stringify({ slicc: { commands } })
  );
  await kernel.writeFile('/node_modules/homes/home.mjs', JS);
  await kernel.writeFile('/node_modules/homes/home.wasm', buffer);
  return kernel;
}

async function sh(on, script, options = {}) {
  const r = await on.run(['bash', '-c', script], { cwd: '/', ...options });
  assert.equal(r.stderr, '');
  return r.stdout.trimEnd();
}

const modes = (kernel, ...paths) => sh(kernel, `stat -c '%U:%G %a' ${paths.join(' ')}`);
const code = (expected) => (err) => {
  assert.equal(err.code, expected, err.stack);
  return true;
};

for (const users of ['enforce', 'report'])
  test(
    `a home outside /home is the new user's, with the mode asked for (users: '${users}')`,
    TIMEOUT,
    async (t) => {
      const kernel = await boot(t, { users });
      assert.equal(kernel.supports('users-home'), true);
      await kernel.users.add({ name: 'plain', home: '/srv/a/plain' });
      await kernel.users.add({ name: 'asked', home: '/srv/a/asked', homeMode: 0o751 });
      await kernel.users.add({ name: 'scoop-x', home: '/srv/a/scoop' });
      await kernel.users.add({ name: 'shared', home: '/srv/a/shared', homeGroup: 'users' });
      await kernel.users.add({
        name: 'umask',
        home: '/srv/a/umask',
        homeMode: 0o755,
        umask: 0o077,
      });
      assert.equal(
        await modes(kernel, '/srv', '/srv/a', '/srv/a/{plain,asked,scoop,shared,umask}'),
        [
          'root:root 755',
          'root:root 755',
          'plain:plain 700',
          'asked:asked 751',
          'scoop-x:scoop-x 750',
          'shared:users 2750',
          'umask:umask 755',
        ].join('\n')
      );
      const mine = { user: 'plain', cwd: '/srv/a/plain' };
      assert.equal(
        await sh(kernel, 'echo hi > ~/f; stat -c "%U %n" ~/f', mine),
        'plain /srv/a/plain/f'
      );
      await kernel.writeFile('/srv/a/plain/page', 'x');
      assert.equal(await modes(kernel, '/srv/a/plain/page'), 'plain:plain 644');
      if (users === 'enforce') {
        const other = await kernel.run(['ls', '/srv/a/plain'], { user: 'asked', cwd: '/' });
        assert.match(other.stderr, /Permission denied/);
      }
    }
  );

for (const home of ['/home/cone', '/srv/cone'])
  test(
    `${home} is the user's with the mode asked for from the moment it is there`,
    TIMEOUT,
    async (t) => {
      const seen = new Set();
      class Watched extends MemoryMeta {
        async look() {
          const [entry] = await this.get([home]);
          if (entry) seen.add(JSON.stringify([entry.uid, entry.gid, entry.mode]));
        }
        async update(path, change) {
          await super.update(path, change);
          await this.look();
        }
      }
      const kernel = await createNodeKernel({ root: memoryRoot(), meta: new Watched() });
      t.after(() => kernel.terminate());
      const { uid, gid } = await kernel.users.add({ name: 'cone', home, homeMode: 0o710 });
      assert.deepEqual([...seen], [JSON.stringify([uid, gid, 0o710])]);
    }
  );

test(
  'folders above a new home stay as they are, and a setgid one changes nothing in what was asked',
  TIMEOUT,
  async (t) => {
    const kernel = await boot(t);
    await kernel.users.add({ name: 'dot' });
    await sh(kernel, 'mkdir -m 711 /srv; mkdir -m 2775 /srv/team; chown dot:users /srv/team');
    await kernel.users.add({ name: 'cone', home: '/srv/team/in/cone', homeMode: 0o750 });
    assert.equal(
      await modes(kernel, '/srv', '/srv/team', '/srv/team/in', '/srv/team/in/cone'),
      'root:root 711\ndot:users 2775\nroot:root 755\ncone:cone 750'
    );
    await sh(kernel, 'mkdir /disk; ln -s /disk /link');
    await kernel.users.add({ name: 'far', home: '/link/far', homeMode: 0o711 });
    assert.equal(
      await modes(kernel, '/link', '/disk', '/disk/far'),
      'root:root 777\nroot:root 755\nfar:far 711'
    );
    await sh(kernel, 'mkdir -p /mnt/t');
    await kernel.mount({ type: 'tmpfs', source: 'none', target: '/mnt/t' });
    await kernel.users.add({ name: 'ram', home: '/mnt/t/in/ram', homeMode: 0o710 });
    assert.equal(await modes(kernel, '/mnt/t/in', '/mnt/t/in/ram'), 'root:root 755\nram:ram 710');
  }
);

test(
  'a folder outside /home that was already there is given only with homeMode or homeGroup, without what is in it',
  TIMEOUT,
  async (t) => {
    const kernel = await boot(t);
    await sh(
      kernel,
      'mkdir -p /srv/{kept,given,group,old}; for d in /srv/*; do echo x > $d/f; done'
    );
    await sh(kernel, 'mkdir /srv/real; ln -s /srv/real /srv/link');
    await kernel.users.add({ name: 'kept', home: '/srv/kept' });
    await kernel.users.add({ name: 'given', home: '/srv/given', homeMode: 0o700 });
    await kernel.users.add({ name: 'group', home: '/srv/group', homeGroup: 'users' });
    await kernel.users.add({ name: 'link', home: '/srv/link', homeMode: 0o700 });
    await kernel.users.add({ name: 'old', home: '/srv/old' });
    assert.equal(await modes(kernel, '/srv/old'), 'root:root 755');
    await kernel.users.add({ name: 'old', homeMode: 0o711 });
    assert.equal(
      await modes(kernel, '/srv/{kept,given,group,real,old}', '/srv/{given,old}/f'),
      [
        'root:root 755',
        'given:given 700',
        'group:users 2750',
        'root:root 755',
        'old:old 711',
        'root:root 644',
        'root:root 644',
      ].join('\n')
    );
    await assert.rejects(kernel.users.add({ name: 'file', home: '/srv/kept/f' }), code('ENOTDIR'));
    assert.equal(
      (await kernel.users.list()).some(({ name }) => name === 'file'),
      false
    );
  }
);

const SYSTEM = '/ /home /etc /usr /bin /lib /root /tmp /var /proc /dev /sys'.split(' ');

test(
  'a system folder is never given to a user, with homeMode or homeGroup, for a new user or one already there',
  TIMEOUT,
  async (t) => {
    const kernel = await boot(t);
    await sh(kernel, 'mkdir -p /lib');
    const look = () => sh(kernel, `stat -c '%n %U:%G %a' ${SYSTEM.join(' ')}`);
    const before = await look();
    for (const line of before.split('\n')) assert.match(line, / root:root /);
    await kernel.users.add({ name: 'mover' });
    for (const [n, home] of SYSTEM.entries()) {
      await kernel.users.add({ name: `mode${n}`, home, homeMode: 0o755 });
      await kernel.users.add({ name: `mode${n}`, homeMode: 0o700 });
      await kernel.users.add({ name: `group${n}`, home: `/srv/..${home}/`, homeGroup: 'users' });
      await kernel.users.setHome('mover', home);
      await kernel.users.add({ name: 'mover', homeMode: 0o700 });
    }
    assert.equal(await look(), before);
    for (const [home, script] of [
      ['/etc', 'mv /etc/passwd /etc/p2'],
      ['/home', 'mv /home/mover /home/gone'],
    ]) {
      const user = `mode${SYSTEM.indexOf(home)}`;
      const moved = await kernel.run(['bash', '-c', script], { user, cwd: '/' });
      assert.match(moved.stderr, /Permission denied/);
    }
    await sh(kernel, 'rm -r /var');
    await kernel.users.add({ name: 'late', home: '/var', homeMode: 0o700 });
    assert.equal(await modes(kernel, '/var'), 'root:root 755');
  }
);

test(
  "another account's home, or a folder with one in it, is never given to a user, also under /home or through a symlink",
  TIMEOUT,
  async (t) => {
    const kernel = await boot(t);
    await kernel.users.add({ name: 'cone' });
    await kernel.users.add({ name: 'far', home: '/srv/a/far', homeMode: 0o700 });
    await sh(kernel, 'mkdir -p /disk/b; ln -s /disk /link; ln -s / /top');
    await kernel.users.add({ name: 'linked', home: '/link/b/linked', homeMode: 0o700 });
    const homes = [
      '/home/cone',
      '/srv/a/far',
      '/srv/a',
      '/srv',
      '/disk/b/linked',
      '/disk/b',
      '/disk',
    ];
    const before = await modes(kernel, ...homes);
    await kernel.users.add({ name: 'mover' });
    for (const [n, home] of homes.entries()) {
      await kernel.users.add({ name: `plain${n}`, home });
      await kernel.users.add({ name: `mode${n}`, home, homeMode: 0o755 });
      await kernel.users.add({ name: `mode${n}`, homeMode: 0o711 });
      await kernel.users.add({ name: `group${n}`, home: `${home}/`, homeGroup: 'users' });
      await kernel.users.setHome('mover', home);
      await kernel.users.add({ name: 'mover', homeMode: 0o711 });
    }
    assert.equal(await modes(kernel, ...homes), before);
    const move = ['bash', '-c', 'mv /srv/a/far /srv/a/gone'];
    const moved = await kernel.run(move, { user: `mode${homes.indexOf('/srv/a')}`, cwd: '/' });
    assert.match(moved.stderr, /Permission denied/);

    await kernel.users.setHome('mover', '/opt/x/mover');
    await kernel.users.add({ name: 'early', home: '/opt/x/mover', homeMode: 0o700 });
    await kernel.users.add({ name: 'above', home: '/opt', homeMode: 0o700 });
    await sh(kernel, 'rm -r /var');
    await kernel.users.add({ name: 'top', home: '/top/var', homeMode: 0o700 });
    assert.equal(
      await modes(kernel, '/opt/x/mover', '/opt', '/var'),
      'root:root 755\nroot:root 755\nroot:root 755'
    );
  }
);

test(
  'a user keeps the folder it has when another home is made in it, and one next to other homes is given',
  TIMEOUT,
  async (t) => {
    const kernel = await boot(t);
    await sh(kernel, 'mkdir -p /var/guests/{one,on}; echo x > /var/guests/on/f');
    await kernel.users.add({ name: 'one', home: '/var/guests/one', homeMode: 0o700 });
    await kernel.users.add({ name: 'on', home: '/var/guests/on', homeMode: 0o700 });
    await kernel.users.add({ name: 'cone' });
    await kernel.users.add({ name: 'inner', home: '/home/cone/inner', homeMode: 0o700 });
    await kernel.users.add({ name: 'below', home: '/var/guests/one/below', homeMode: 0o700 });
    await kernel.users.add({ name: 'cone', homeMode: 0o711 });
    await kernel.users.add({ name: 'one', homeMode: 0o711 });
    assert.equal(
      await modes(kernel, '/var/guests/{one,on,one/below}', '/home/cone', '/home/cone/inner'),
      'one:one 711\non:on 700\nbelow:below 700\ncone:cone 711\ninner:inner 700'
    );
    await kernel.users.setHome('one', '/var/guests/moved');
    await kernel.users.remove('below', { keepHome: true });
    await kernel.users.add({ name: 'next', home: '/var/guests/one', homeMode: 0o700 });
    assert.equal(await modes(kernel, '/var/guests/one'), 'next:next 700');
  }
);

test(
  'a folder below a system folder is given with homeMode, also when it has files',
  TIMEOUT,
  async (t) => {
    const kernel = await boot(t);
    await sh(kernel, 'mkdir -p /var/homes/cone/sub; echo x > /var/homes/cone/f');
    await kernel.users.add({ name: 'cone', home: '/var/homes/cone', homeMode: 0o700 });
    await kernel.users.add({ name: 'dot', home: '/var/homes/dot', homeMode: 0o700 });
    assert.equal(
      await modes(kernel, '/var', '/var/homes', '/var/homes/{cone,dot,cone/sub,cone/f}'),
      [
        'root:root 755',
        'root:root 755',
        'cone:cone 700',
        'dot:dot 700',
        'root:root 755',
        'root:root 644',
      ].join('\n')
    );
    assert.equal(await sh(kernel, 'cat ~/f; echo y > ~/g; cat ~/g', { user: 'cone' }), 'x\ny');
  }
);

for (const [host, options] of [
  ['', {}],
  [" with emscripten: 'kernel'", { emscripten: 'kernel' }],
  [' in the async host', { blocking: 'async', emscripten: 'kernel' }],
  [" with users: 'off'", { users: 'off' }],
])
  test(`after setHome a new program has the new home, and a running one keeps its own${host}`, {
    ...TIMEOUT,
    skip: options.blocking === 'async' && !JSPI,
  }, async (t) => {
    const kernel = await boot(t, options);
    assert.equal(kernel.supports('users-set-home'), true);
    assert.equal(kernel.supports('users-home'), options.users !== 'off');
    const before = await kernel.users.add({ name: 'cone' });
    await kernel.writeFile('/home/cone/kept', 'x');
    const client = await attachKernel(await kernel.connect({ user: 'cone' }));
    t.after(() => client.close());
    const homes = async (on, how) => {
      const env = await on.run(['wasihome'], { cwd: '/', ...how });
      const said = [
        await sh(on, 'echo $HOME; echo ~; echo $PNPM_HOME; printenv HOME', how),
        /(?:^|\0)HOME=([^\0]*)/.exec(env.stdout)?.[1],
      ];
      if (options.blocking !== 'async')
        said.push((await on.run(['jshome'], { cwd: '/', ...how })).stdout.trim());
      return new Set(said.join('\n').split('\n'));
    };
    const up = Promise.withResolvers();
    const running = kernel.run(
      ['bash', '-c', 'echo up; until [ -e /tmp/go ]; do :; done; echo ~'],
      { cwd: '/', user: 'cone', onStdout: () => up.resolve() }
    );
    await up.promise;
    const at = (home) => new Set([home, `${home}/.local/share/pnpm`]);
    for (const [on, how] of [
      [kernel, { user: 'cone' }],
      [client, {}],
    ])
      assert.deepEqual(await homes(on, how), at('/home/cone'));
    const passwd = await sh(kernel, 'cat /etc/passwd');
    const after = await kernel.users.setHome('cone', '/srv/x/../cone/');
    assert.deepEqual(after, { ...before, home: '/srv/cone' });
    for (const [on, how] of [
      [kernel, { user: 'cone' }],
      [client, {}],
    ])
      assert.deepEqual(await homes(on, how), at('/srv/cone'));
    assert.equal(
      await sh(kernel, 'cat /etc/passwd', { user: 'cone' }),
      passwd.replace(':/home/cone:', ':/srv/cone:')
    );
    assert.equal(await sh(kernel, 'echo /srv* /home/cone/*'), '/srv* /home/cone/kept');
    await kernel.writeFile('/tmp/go', '');
    assert.equal((await running).stdout, 'up\n/home/cone\n');
  });

test(
  'setHome: a terminal, sudo and cron use the new home, and so does a kernel that boots later',
  TIMEOUT,
  async (t) => {
    const root = memoryRoot();
    const clock = fakeCronClock(Date.UTC(2026, 0, 1, 10, 0, 30));
    const kernel = await boot(t, { cron: { clock } }, root);
    await kernel.users.add({ name: 'cone', groups: ['sudo'] });
    await kernel.users.add({ name: 'dot' });
    await kernel.writeFile('/etc/sudoers.d/dot', 'NOPASSWD dot (cone) Cmnd *\n', { mode: 0o440 });
    await kernel.users.setHome('cone', '/srv/cone');
    let shown = '';
    const terminal = await kernel.openTerminal(['printenv', 'HOME'], {
      cwd: '/',
      user: 'cone',
      onData: (bytes) => {
        shown += new TextDecoder().decode(bytes);
      },
    });
    await terminal.exited;
    assert.equal(shown.trim(), '/srv/cone');
    assert.equal(await sh(kernel, 'sudo -u cone printenv HOME', { user: 'dot' }), '/srv/cone');
    await sh(kernel, "echo '* * * * * printenv HOME > /tmp/cron' | crontab -", { user: 'cone' });
    await delay(150);
    await clock.flush();
    clock.advance(60_000);
    assert.equal(
      await sh(kernel, 'until [ -s /tmp/cron ]; do sleep 0.05; done; cat /tmp/cron'),
      '/srv/cone'
    );
    kernel.terminate();
    const later = await createNodeKernel({ root });
    t.after(() => later.terminate());
    assert.equal((await later.users.list()).find(({ name }) => name === 'cone').home, '/srv/cone');
    assert.equal(await sh(later, 'echo ~', { user: 'cone' }), '/srv/cone');
  }
);

test(
  'setHome after the page moved the folder: files and pnpm commands are found there, and users.add makes a folder that is missing',
  TIMEOUT,
  async (t) => {
    const kernel = await boot(t);
    await kernel.users.add({ name: 'cone' });
    const tool = '.local/share/pnpm/global/5/g1/node_modules/own-tool';
    const manifest = { slicc: { abi: 'js', commands: { owntool: { module: 'tool.mjs' } } } };
    await kernel.writeFile(
      `/home/cone/${tool}/package.json`,
      JSON.stringify({ name: 'own-tool', version: '1.0.0', ...manifest })
    );
    await kernel.writeFile(`/home/cone/${tool}/tool.mjs`, JS);
    assert.equal(await sh(kernel, 'owntool', { user: 'cone' }), '/home/cone');
    await sh(kernel, 'mkdir /srv; mv /home/cone /srv/cone');
    await kernel.users.setHome('cone', '/srv/cone');
    assert.equal(await sh(kernel, 'owntool; echo x > ~/f', { user: 'cone' }), '/srv/cone');
    await kernel.users.setHome('cone', '/var/lib/x/cone');
    assert.equal(await sh(kernel, 'ls -d /var/lib/x /srv/cone/f 2>/dev/null || :'), '/srv/cone/f');
    await kernel.users.add({ name: 'cone', homeMode: 0o711 });
    assert.equal(
      await modes(kernel, '/var/lib/x', '/var/lib/x/cone'),
      'root:root 755\ncone:cone 711'
    );
  }
);

test(
  'setHome refuses a path that is no home, an unknown user and a system account',
  TIMEOUT,
  async (t) => {
    const kernel = await boot(t);
    await kernel.users.add({ name: 'cone' });
    const passwd = await sh(kernel, 'cat /etc/passwd');
    for (const path of [undefined, '', 'srv', '/srv:x', '/srv\nroot2:x:0:0::/:'])
      await assert.rejects(kernel.users.setHome('cone', path), code('EINVAL'), String(path));
    await assert.rejects(kernel.users.setHome('who', '/srv'), code('ENOENT'));
    for (const name of ['root', 'nobody'])
      await assert.rejects(kernel.users.setHome(name, '/srv'), code('EPERM'));
    assert.equal(await sh(kernel, 'cat /etc/passwd'), passwd);
  }
);

test('a page whose worker is older refuses to set a home', async (t) => {
  const sent = [];
  class OldWorker extends EventTarget {
    postMessage(message) {
      sent.push(message.op);
      const data = { id: message.id, result: true, capabilities: ['users-remove', 'user-quota'] };
      queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data })));
    }
    terminate() {}
  }
  const before = [globalThis.Worker, globalThis.crossOriginIsolated];
  Object.assign(globalThis, { Worker: OldWorker, crossOriginIsolated: true });
  t.after(() => {
    [globalThis.Worker, globalThis.crossOriginIsolated] = before;
  });
  const kernel = await createKernel({ workerUrl: 'https://example.com/kernel-worker.js' });
  assert.equal(kernel.supports('users-home'), false);
  assert.equal(kernel.supports('users-set-home'), false);
  await assert.rejects(kernel.users.setHome('cone', '/srv/cone'), code('ENOSYS'));
  assert.deepEqual(sent, ['init']);
});
