import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';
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
const STEP = Number(process.env.STEP ?? 23);
const CHANGED = / changed since it was approved\n$/;
const spoken = (text) => text.replaceAll(/\/dev\/fd\/\d+/g, '@');

for (const { name, options } of HOSTS.filter(({ js }) => js).slice(0, 1)) {
  const row = (title, run) => test(`${title} (${name}, #3010)`, { timeout: 1_500_000 }, run);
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
    'a link that leads elsewhere at any step between the approval and the start runs nothing else',
    async (t) => {
      const { box, point, sudo, client } = await boot(t);
      const burn = 'const e = Date.now() + 3e6; while (Date.now() < e);';
      const burners = Array.from(
        { length: Math.round(Number(process.env.HUNT_LOAD ?? 1.5) * availableParallelism()) },
        () => spawn(process.execPath, ['-e', burn], { stdio: 'ignore' })
      );
      t.after(() => {
        for (const burner of burners) burner.kill('SIGKILL');
      });
      const wrong = [];
      const swallowed = [];
      const failed = [];
      let total = 0;
      const [refused, finished] = [{}, {}];
      const until = performance.now() + Number(process.env.HUNT_MINUTES ?? 14) * 60_000;
      const overlaps = [];
      for (let pass = 0; performance.now() < until && failed.length < 6; pass++)
        for (const [what, { file, link, to, says }] of Object.entries(CASES))
          for (const back of [false, true])
            for (let step = 1 + ((pass * 5) % STEP), more = true; more; step += STEP) {
              total++;
              await point(link, first[link]).catch(async (err) => {
                failed.push([what, back, step, String(err), box.onRead !== undefined]);
                await new Promise((r) => setTimeout(r, 300));
                await client.fs.unlink?.(`${HOME}/bin/${link}.new`).catch(() => {});
                await point(link, first[link]).catch(() => {});
              });
              let seen = 0;
              box.approve = () => {
                box.onRead = async (paths) => {
                  const at = ++seen - step;
                  if (at !== 0 && !(back && at === 2)) return;
                  const { onRead } = box;
                  box.onRead = undefined;
                  box.busy = {
                    what,
                    back,
                    step,
                    at,
                    paths: String(paths),
                    stack: new Error().stack
                      .split('\n')
                      .slice(2, 16)
                      .map((l) => l.trim().replace(/\(?file:.*\//, ''))
                      .join(' < '),
                  };
                  await point(link, at === 0 ? to : first[link]).catch((err) => {
                    swallowed.push([what, back, step, at, String(err), String(paths)]);
                    throw err;
                  });
                  box.busy = undefined;
                  box.onRead = onRead;
                };
                return 'once';
              };
              const ran = await sudo(file);
              if (box.busy)
                overlaps.push({ ...box.busy, seen, status: ran.status, stderr: ran.stderr });
              box.onRead = undefined;
              more = seen >= step;
              (ran.status === 0 ? finished : refused)[what] = true;
              const ok = ran.status === 0 ? spoken(ran.stdout) === `${says}\n` : ran.stdout === '';
              if (!ok) wrong.push([what, back, step, ran.status, ran.stdout]);
            }
      console.log(
        'HUNT TOTAL',
        total,
        'swallowed',
        swallowed.length,
        JSON.stringify(swallowed.slice(0, 4)),
        'failed',
        failed.length,
        JSON.stringify(failed.slice(0, 4)),
        'wrong',
        wrong.length,
        JSON.stringify(wrong.slice(0, 3)),
        'overlaps',
        overlaps.length,
        JSON.stringify(overlaps.slice(0, 4))
      );
      assert.deepEqual(wrong, []);
      assert.deepEqual(Object.keys(refused), Object.keys(CASES));
      assert.deepEqual(Object.keys(finished), Object.keys(CASES));
    }
  );
}
