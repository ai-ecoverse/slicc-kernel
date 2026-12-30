import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attachKernel, createNodeKernel } from '../../dist/node.js';
import { HOSTS, install } from './packages.mjs';

const PLAIN = 'echo "$(id -un): $*"\n';
const OWN = '/home/cone/plain';

for (const { name, options } of HOSTS.filter(({ js }) => js)) {
  const boot = async (t, users = 'enforce') => {
    const asked = [];
    const box = { approve: () => 'once' };
    const kernel = await createNodeKernel({
      ...options,
      users,
      approve: (req) => {
        asked.push(req);
        return box.approve(req);
      },
    });
    t.after(() => kernel.terminate());
    await install(kernel, 'wasm-bash', 'wasm-coreutils');
    await kernel.users.add({ name: 'cone', groups: ['sudo'] });
    await kernel.users.add({ name: 'eve' });
    for (const path of ['/opt/plain', '/usr/local/bin/plain', OWN])
      await kernel.writeFile(path, PLAIN, { mode: 0o755 });
    await kernel.writeFile('/opt/started', '#!/usr/bin/bash\n/opt/plain "$@"\n', { mode: 0o755 });
    const made = await kernel.run(['chown', 'cone', OWN], { cwd: '/' });
    assert.equal(made.status, 0, made.stderr);
    const as = (user) => (line) => kernel.run(['bash', '-c', line], { cwd: '/', user });
    return { kernel, asked, box, cone: as('cone'), eve: as('eve') };
  };
  const row = (title, run) => test(`${title} (${name}, #3193)`, { timeout: 120_000 }, run);

  row('sudo runs a script without #! with /bin/sh', async (t) => {
    const { kernel, asked, cone } = await boot(t);
    for (const path of ['/opt/plain', 'plain', OWN, '/opt/started']) {
      const { status, stdout, stderr } = await cone(`sudo ${path} a 'b c'`);
      assert.deepEqual([status, stdout, stderr], [0, 'root: a b c\n', ''], path);
      const real = path === 'plain' ? '/usr/local/bin/plain' : path;
      assert.deepEqual([asked.at(-1).path, asked.at(-1).argv.slice(1)], [real, ['a', 'b c']]);
    }
    await kernel.writeFile('/etc/sudoers.d/cone', 'cone (eve) Cmnd /opt/plain\n', { mode: 0o440 });
    const other = await cone('sudo -u eve /opt/plain a');
    assert.equal(other.stdout, 'eve: a\n', other.stderr);
  });

  row('the script is bound to its bytes, for a saved request too', async (t) => {
    const { kernel, asked, box, cone } = await boot(t);
    const client = await attachKernel(await kernel.connect(), { locks: null });
    t.after(() => client.close());
    box.approve = async () => {
      await client.fs.writeFile(OWN, 'echo changed\n');
      return 'once';
    };
    const refused = await cone(`sudo ${OWN} a`);
    assert.deepEqual([refused.status, refused.stdout], [1, '']);
    assert.match(refused.stderr, /changed since it was approved/);
    const req = asked.at(-1);
    assert.deepEqual(
      req.userWritable.map(({ path }) => path),
      [OWN]
    );
    await assert.rejects(client.sudoRun(req), { code: 'EPERM' });
    await client.fs.writeFile(OWN, PLAIN);
    const again = await client.sudoRun(req);
    assert.deepEqual(await again.ended, { status: 0 });
  });

  row("sudoers judges the script's own name, not sh", async (t) => {
    const { kernel, asked, eve } = await boot(t);
    const rule = async (line) =>
      kernel.writeFile('/etc/sudoers.d/eve', `${line}\n`, { mode: 0o440 });
    await rule('NOPASSWD eve (root) Cmnd /opt/plain a');
    const allowed = await eve('sudo /opt/plain a');
    assert.deepEqual([allowed.status, allowed.stdout], [0, 'root: a\n'], allowed.stderr);
    assert.match((await eve('sudo /opt/plain b')).stderr, /not allowed to run/);
    for (const shell of ['/bin/sh', '/usr/bin/sh', '/usr/bin/bash']) {
      await rule(`NOPASSWD eve (root) Cmnd ${shell}`);
      const refused = await eve('sudo /opt/plain a');
      assert.deepEqual([refused.status, refused.stdout], [1, '']);
      assert.match(refused.stderr, /not allowed to run \/opt\/plain a as root/);
    }
    assert.equal(asked.length, 0);
    const log = (await kernel.sudoAudit()).join('\n');
    assert.ok(log.includes('/opt/plain'));
    assert.ok(!/COMMAND=\S*sh\b/.test(log), log);
  });

  row('a program sudo has started still gets ENOEXEC for such a script', async (t) => {
    const { cone } = await boot(t);
    const { status, stderr } = await cone('sudo env /opt/plain a');
    assert.equal(status, 126);
    assert.match(stderr, /Exec format error/);
  });

  for (const users of ['off', 'report'])
    row(`users '${users}': sudo runs it with /bin/sh as the caller`, async (t) => {
      const { cone } = await boot(t, users);
      for (const path of ['/opt/plain', 'plain']) {
        const { status, stdout, stderr } = await cone(`sudo ${path} a 'b  c'`);
        assert.equal(status, 0, stderr);
        assert.match(stdout, /: a b {2}c\n$/);
      }
      assert.match((await cone('sudo nosuch')).stderr, /command not found/);
    });
}
