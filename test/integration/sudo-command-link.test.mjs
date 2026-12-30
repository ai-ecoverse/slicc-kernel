import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attachKernel, createNodeKernel } from '../../dist/node.js';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { HOSTS, install } from './packages.mjs';

const HOME = '/home/cone';
const OWN = `${HOME}/.local/share/pnpm/global/5/g1/node_modules/own`;
const SETUP = `mkdir -p ~/bin && cd ~/bin
ln -s /usr/bin/good command; ln -s /usr/bin folder; ln -s /usr/bin/../bin dots; ln -s ~/.local/share/pnpm/bin mine
script() { printf "#!$2\\n" > $1; chmod 755 $1; }
script linked '/home/cone/bin/command x'
script infolder '/home/cone/bin/folder/good x'
script middle '/home/cone/bin/command m'
script chain '/home/cone/bin/middle o'
ln -s middle tomiddle
script tochain '/home/cone/bin/tomiddle o'
script othermiddle '/usr/bin/evil m'
mkdir evils && ln -s /usr/bin/evil evils/good`;

const CASES = {
  command: { file: 'command', link: 'command', to: '/usr/bin/evil', says: 'good y' },
  folder: { file: 'folder/good', link: 'folder', to: `${HOME}/bin/evils`, says: 'good y' },
  interpreter: { file: 'linked', link: 'command', to: '/usr/bin/evil', says: 'good x @ y' },
  'folder of an interpreter': {
    file: 'infolder',
    link: 'folder',
    to: `${HOME}/bin/evils`,
    says: 'good x @ y',
  },
  'interpreter in the middle of a chain': {
    file: 'chain',
    link: 'command',
    to: '/usr/bin/evil',
    says: 'good m @ o @ y',
  },
  'script in the middle of a chain': {
    file: 'tochain',
    link: 'tomiddle',
    to: 'othermiddle',
    says: 'good m @ o @ y',
  },
};
const STEP = 23;
const CHANGED = / changed since it was approved\n$/;
const spoken = (text) => text.replaceAll(/\/dev\/fd\/\d+/g, '@');

for (const { name, options } of HOSTS.filter(({ js }) => js)) {
  const row = (title, run) => test(`${title} (${name}, #3010)`, { timeout: 170_000 }, run);
  const boot = async (t, more = {}) => {
    const asked = [];
    const box = { approve: () => 'deny' };
    const meta = new MemoryMeta();
    const get = meta.get.bind(meta);
    meta.get = async (paths) => {
      await box.onRead?.(paths);
      return get(paths);
    };
    const kernel = await createNodeKernel({
      ...options,
      ...more,
      meta,
      users: 'enforce',
      approve: (req) => {
        asked.push(req);
        return box.approve(req);
      },
    });
    t.after(() => kernel.terminate());
    await install(kernel, 'wasm-bash', 'wasm-coreutils');
    await kernel.users.add({ name: 'cone', groups: ['sudo'], umask: 0o022 });
    const command = async (at, called) => {
      const slicc = { commands: { [called]: { script: 'run.sh' } } };
      await kernel.writeFile(`${at}/package.json`, JSON.stringify({ name: called, slicc }));
      const text = `#!/usr/bin/bash\necho ${called} "$*"\n`;
      await kernel.writeFile(`${at}/run.sh`, text, { mode: 0o755 });
    };
    for (const called of ['good', 'evil']) await command(`/node_modules/${called}`, called);
    await command(OWN, 'own');
    const root = (script) => kernel.run(['bash', '-c', script], { cwd: '/' });
    const cone = (script) => kernel.run(['bash', '-c', script], { cwd: HOME, user: 'cone' });
    const own = await root(`chown -R cone ${HOME}/.local`);
    assert.equal(own.status, 0, own.stderr);
    const made = await cone(SETUP);
    assert.equal(made.status, 0, made.stderr);
    const client = await attachKernel(await kernel.connect(), { locks: null });
    t.after(() => client.close());
    const point = async (link, to) => {
      const at = `${HOME}/bin/${link}`;
      await client.fs.symlink(to, `${at}.new`);
      await client.fs.rename(`${at}.new`, at);
    };
    const policy = async (...lines) => {
      await client.fs.writeFile('/etc/sudoers.d/cone', lines.map((line) => `${line}\n`).join(''));
      await kernel.chmod('/etc/sudoers.d/cone', 0o440);
    };
    const sudo = (file, args = 'y') => cone(`sudo ~/bin/${file} ${args}`);
    return { kernel, client, root, cone, asked, box, point, policy, sudo };
  };
  const first = { command: '/usr/bin/good', folder: '/usr/bin', tomiddle: 'middle' };

  row(
    'sudo runs a command through a link its caller can change, and asks for where it leads',
    async (t) => {
      const { asked, box, sudo } = await boot(t);
      box.approve = () => 'once';
      const good = '/usr/bin/good';
      const own = `${HOME}/.local/share/pnpm/bin/own`;
      for (const [file, says, path, shown] of [
        ['command', 'good y\n', good, [good]],
        ['folder/good', 'good y\n', good, [good]],
        ['folder/echo', 'y\n', '/usr/bin/echo', ['/usr/bin/echo']],
        ['dots/good', 'good y\n', good, [good]],
        ['mine/own', 'own y\n', own, [own, `${OWN}/run.sh`, `${OWN}/package.json`]],
        ['linked', 'good x @ y\n', `${HOME}/bin/linked`, [`${HOME}/bin/linked`, good]],
        ['infolder', 'good x @ y\n', `${HOME}/bin/infolder`, [`${HOME}/bin/infolder`, good]],
        [
          'chain',
          'good m @ o @ y\n',
          `${HOME}/bin/chain`,
          [`${HOME}/bin/chain`, `${HOME}/bin/middle`, good],
        ],
      ]) {
        const { status, stdout, stderr } = await sudo(file);
        assert.deepEqual([status, spoken(stdout), stderr], [0, says, ''], file);
        const req = asked.at(-1);
        assert.deepEqual([req.path, req.userWritable.map((f) => f.path)], [path, shown], file);
        assert.equal(typeof req.routeSha256, 'string', file);
      }
    }
  );

  row('a link that leads elsewhere once sudo was approved is refused', async (t) => {
    const { asked, box, point, sudo, root } = await boot(t);
    for (const [what, { file, link, to }] of Object.entries(CASES))
      for (const answer of ['once', 'always', { answer: 'once', timestamp: true }]) {
        const n = asked.length;
        await point(link, first[link]);
        box.approve = async () => {
          await point(link, to);
          return answer;
        };
        const { status, stdout, stderr } = await sudo(file);
        const told = `${what}, ${JSON.stringify(answer)}`;
        assert.deepEqual([status, stdout, asked.length], [1, '', n + 1], `${told}: ${stderr}`);
        assert.match(stderr, CHANGED, told);
        await point(link, first[link]);
      }
    assert.equal((await root('cat /etc/sudoers.d/cone 2>/dev/null')).stdout, '');
  });

  row(
    'a link that leads elsewhere at any step between the approval and the start runs nothing else',
    async (t) => {
      const { box, point, sudo } = await boot(t, { cron: { poll: false } });
      const wrong = [];
      const [refused, finished] = [{}, {}];
      let before = [];
      for (const [what, { file, link, to, says }] of Object.entries(CASES))
        for (const back of [false, true])
          for (let step = 1, more = true; more; step += STEP) {
            await point(link, first[link]).catch((cause) => {
              const told = `${what}, back ${back}, step ${step}: ${cause.message}`;
              const run = `link changes of the run before, as it ended: ${JSON.stringify(before)}`;
              throw new Error(`${told}; ${run}`, { cause });
            });
            const changes = [];
            let seen = 0;
            box.approve = () => {
              box.onRead = async (paths) => {
                const at = ++seen - step;
                if (at !== 0 && !(back && at === 2)) return;
                const { onRead } = box;
                box.onRead = undefined;
                const change = { read: seen, step, paths, state: 'still running' };
                changes.push(change);
                await point(link, at === 0 ? to : first[link]).catch((err) => {
                  change.state = err.message;
                  throw err;
                });
                change.state = 'done';
                box.onRead = onRead;
              };
              return 'once';
            };
            const ran = await sudo(file);
            before = changes.map((change) => ({ ...change }));
            box.onRead = undefined;
            more = seen >= step;
            (ran.status === 0 ? finished : refused)[what] = true;
            const ok = ran.status === 0 ? spoken(ran.stdout) === `${says}\n` : ran.stdout === '';
            if (!ok) wrong.push([what, back, step, ran.status, ran.stdout]);
          }
      assert.deepEqual(wrong, []);
      assert.deepEqual(Object.keys(refused), Object.keys(CASES));
      assert.deepEqual(Object.keys(finished), Object.keys(CASES));
    }
  );

  row(
    'a saved request runs while its link leads to the same command, and is refused once it does not',
    async (t) => {
      const { asked, client, point, sudo } = await boot(t);
      for (const [what, { file, link, to, says }] of Object.entries(CASES)) {
        await point(link, first[link]);
        await sudo(file);
        const req = asked.at(-1);
        const stdout = `${HOME}/out`;
        const run = await client.sudoRun(req, { stdout });
        assert.deepEqual(await run.ended, { status: 0 }, what);
        const text = new TextDecoder().decode(await client.fs.readFile(stdout));
        assert.equal(spoken(text), `${says}\n`, what);
        await point(link, to);
        await assert.rejects(client.sudoRun(req), {
          code: 'EPERM',
          message: `sudo: ${HOME}/bin/${file} changed since it was requested`,
        });
        await point(link, first[link]);
      }
    }
  );

  row(
    'a rule names the command a link leads to, not the link, whoever can change the link',
    async (t) => {
      const { kernel, asked, root, cone, point, policy, sudo } = await boot(t);
      const made = await root('mkdir -p /opt/t && ln -s /usr/bin/good /opt/t/command');
      assert.equal(made.status, 0, made.stderr);
      const both = async () => {
        const got = [];
        for (const file of ['/opt/t/command', '~/bin/command']) {
          const n = asked.length;
          const { stdout } = await cone(`sudo ${file} y`);
          got.push([stdout, asked.length - n]);
        }
        return got;
      };
      const runs = ['good y\n', 0];
      const asks = ['', 1];
      const not = ['', 0];
      for (const [rule, want] of [
        ['NOPASSWD: /usr/bin/good', runs],
        ['/usr/bin/good', asks],
        ['NOPASSWD: /usr/bin/good n', asks],
        ['NOPASSWD: /opt/t/command', asks],
        [`NOPASSWD: ${HOME}/bin/command`, asks],
        ['NOPASSWD: /usr/bin/evil', asks],
      ]) {
        await policy(`cone ALL=(ALL) ${rule}`);
        assert.deepEqual(await both(), [want, want], rule);
      }
      await kernel.groups.removeMember('sudo', 'cone');
      await policy('cone ALL=(ALL) NOPASSWD: /usr/bin/good');
      assert.deepEqual(await both(), [runs, runs]);
      await point('command', '/usr/bin/evil');
      const { stdout, stderr } = await sudo('command');
      assert.equal(stdout, '');
      assert.match(stderr, /cone is not allowed to run/);
      await policy(`cone ALL=(ALL) NOPASSWD: ${HOME}/bin/command`, 'cone ALL=(ALL) /opt/t/command');
      await point('command', '/usr/bin/good');
      assert.deepEqual(await both(), [not, not]);
    }
  );

  row(
    "an 'always' answer holds for the link as it was approved, and a rule without the link does not cover it",
    async (t) => {
      const { asked, box, cone, point, sudo } = await boot(t);
      box.approve = () => 'always';
      assert.equal((await cone('sudo /usr/bin/good y')).stdout, 'good y\n');
      for (const [what, { file, link, to, says }] of Object.entries(CASES)) {
        await point(link, first[link]);
        box.approve = () => 'always';
        let n = asked.length;
        assert.equal(spoken((await sudo(file)).stdout), `${says}\n`, what);
        assert.equal(asked.length, n + 1, what);
        box.approve = () => 'deny';
        n = asked.length;
        assert.equal(spoken((await sudo(file)).stdout), `${says}\n`, what);
        assert.equal(asked.length, n, what);
        await point(link, to);
        assert.equal((await sudo(file)).stdout, '', what);
        assert.equal(asked.length, n + 1, what);
        await point(link, first[link]);
      }
    }
  );

  row('an exec ticket is for the command its link led to when it was asked for', async (t) => {
    const ticket = '1'.repeat(32);
    const consumed = [];
    const { kernel, point } = await boot(t, {
      sealed: async (req) => {
        if (req.op === 'materialize') return { v: 1, ticket };
        consumed.push([req.path, req.resolved, req.trusted]);
        return { values: { TOKEN: 'real' }, placeholders: { TOKEN: 'shown' } };
      },
    });
    const path = `${HOME}/bin/command`;
    const argv = [path, 'y'];
    const request = { v: 1, op: 'materialize', path, argv, cwd: HOME, names: ['TOKEN'] };
    const script = [
      'exec 3<>/dev/sealed; printf %s "$REQ" >&3; read -r reply <&3; exec 3>&-; : > ~/ready',
      'while [ -n "$WAIT" ] && ! [ -e ~/go ]; do sleep 0.02; done',
      `TOKEN=shown SLICC_SEALED_TICKET=${ticket} exec ${argv.join(' ')}`,
    ].join('\n');
    const run = (env) =>
      kernel.run(['bash', '-c', script], {
        cwd: HOME,
        user: 'cone',
        env: { REQ: JSON.stringify(request), ...env },
      });
    const kept = await run({});
    assert.equal(kept.stdout, 'good y\n', kept.stderr);
    assert.deepEqual(consumed, [[path, '/usr/bin/good', false]]);
    await kernel.run(['rm', `${HOME}/ready`], { cwd: '/' });
    const running = run({ WAIT: '1' });
    while (!(await kernel.readFile(`${HOME}/ready`).catch(() => undefined)))
      await new Promise((resolve) => setTimeout(resolve, 20));
    await point('command', '/usr/bin/evil');
    await kernel.writeFile(`${HOME}/go`, '');
    const refused = await running;
    assert.deepEqual([refused.status, refused.stdout, consumed.length], [126, '', 1]);
    assert.match(refused.stderr, /Permission denied/);
  });

  row(
    'sudo -l flags a rule whose script gets its interpreter through a link others can change',
    async (t) => {
      const { root, cone, policy } = await boot(t);
      const made = await root(`mkdir -p /opt/t && cd /opt/t && ln -s /usr/bin/good command
printf '#!/opt/t/command\\n' > fixed; printf '#!${HOME}/bin/command\\n' > open; chmod 755 fixed open`);
      assert.equal(made.status, 0, made.stderr);
      const names = [
        '/opt/t/fixed',
        '/opt/t/open',
        '/opt/t/command',
        `${HOME}/bin/command`,
        '/usr/bin/good',
      ];
      await policy(...names.map((path) => `cone ALL=(ALL) NOPASSWD: ${path}`));
      const { stdout } = await cone('sudo -l');
      const flagged = names.filter((path) =>
        stdout.split('\n').some((line) => line.includes(` ${path}`) && line.includes('writable'))
      );
      assert.deepEqual(flagged, ['/opt/t/open', `${HOME}/bin/command`], stdout);
    }
  );
}
