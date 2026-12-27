import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { attachKernel, createNodeKernel } from '../../dist/node.js';
import { HOSTS, install } from './packages.mjs';

const PROGRAMS = ['mounttest', 'emhost'];
const [OK, ENOENT, EPERM] = [0, 44, 63];

async function boot(t, options) {
  const asked = [];
  const kernel = await createNodeKernel({
    users: 'enforce',
    processMounts: (req) => {
      asked.push(`${req.op} ${req.target}`);
      return true;
    },
    ...options,
  });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasm-bash', 'wasm-coreutils');
  for (const name of PROGRAMS) {
    const base = new URL(`fixtures/${name}/`, import.meta.url);
    const files = (await readdir(new URL('bin/', base))).map((file) => `bin/${file}`);
    for (const file of ['package.json', ...files])
      await kernel.writeFile(`/node_modules/${name}/${file}`, await readFile(new URL(file, base)));
  }
  await kernel.users.add({ name: 'cone' });
  const mounts = async () => (await kernel.mounts()).map(({ target }) => target).sort();
  return { kernel, asked, mounts };
}

const shell = (program) => `
  code() { local said; said=$(${program} "$@" 2>&1); said=\${said##*(}; said=\${said%)}; echo "\${said:-0}"; }
  mount() { code mount none "$1" tmpfs 0 ''; }
  umount() { code umount "$1" 0; }
`;

for (const { name, options, skip } of HOSTS)
  for (const program of PROGRAMS)
    test(`${program} mounts and unmounts no relative path from a removed working directory (${name}, #2995)`, {
      timeout: 120_000,
      skip,
    }, async (t) => {
      const { kernel, asked, mounts } = await boot(t, options);
      const folders = ['/tmp', '/usr', '/bin', '/node_modules'];
      const clients = {
        page: kernel,
        cone: await attachKernel(await kernel.connect({ user: 'cone' })),
        folders: await attachKernel(await kernel.connect({ user: 'cone', folders })),
      };
      for (const [who, client] of Object.entries(clients)) {
        const top = `/tmp/${who}`;
        const codes = async (script, want) => {
          const argv = ['bash', '-c', `${shell(program)}${script}`];
          const r = await client.run(argv, { cwd: '/tmp' });
          assert.deepEqual(
            [r.stdout, r.stderr],
            [want.map((code) => `${code}\n`).join(''), ''],
            who
          );
        };
        await codes(`mkdir -p ${top}/gone/in ${top}/side`, []);
        await codes(
          `cd ${top}/gone; rm -r ../gone; mkdir -p ../gone/in
          for at in in . ./in in/../in ../side; do mount $at; umount $at; done`,
          Array(10).fill(ENOENT)
        );
        await codes(`cd ${top}/gone; rm -r ../gone; mount in; umount in`, [ENOENT, ENOENT]);
        assert.deepEqual([await mounts(), asked.splice(0)], [[], []], who);

        const target = `${top}/gone/in`;
        await codes(`mkdir -p ${target}`, []);
        if (who === 'folders') {
          await codes(`cd ${top}/gone; mount in; umount in; mount ${target}`, Array(3).fill(EPERM));
          continue;
        }
        await codes(
          `cd ${top}/gone; mv ../gone ../old; rm -r ../old; mkdir -p ${target}; mount ${target}
          for at in in ./in ../gone/in; do umount $at; done`,
          [OK, ENOENT, ENOENT, ENOENT]
        );
        assert.deepEqual([await mounts(), asked.splice(0)], [[target], [`mount ${target}`]], who);

        await codes(`cd ${top}/gone; umount in; mv ../gone ../new; mkdir -p ../gone/in; mount in`, [
          OK,
          OK,
        ]);
        assert.deepEqual(await mounts(), [`${top}/new/in`], who);
        await codes(`cd ${top}/new; umount ./in; mount ../side`, [OK, OK]);
        assert.deepEqual(await mounts(), [`${top}/side`], who);
        await codes(`umount ${who}/side`, [OK]);
        assert.deepEqual(await mounts(), [], who);
        asked.splice(0);
      }
    });

for (const users of ['report', 'off'])
  test(`a removed working directory is no mount point with users: '${users}' either (#2995)`, async (t) => {
    const { kernel, mounts } = await boot(t, { users });
    for (const program of PROGRAMS) {
      const script = `mkdir -p gone; cd gone; rm -r ../gone; mkdir -p ../gone/in; mount in; umount in`;
      const r = await kernel.run(['bash', '-c', `${shell(program)}${script}`], { cwd: '/tmp' });
      assert.deepEqual([r.stdout, r.stderr], [`${ENOENT}\n${ENOENT}\n`, ''], program);
    }
    assert.deepEqual(await mounts(), []);
  });
