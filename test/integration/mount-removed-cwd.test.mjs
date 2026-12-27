import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { attachKernel, createNodeKernel } from '../../dist/node.js';
import { HOSTS, install } from './packages.mjs';

const fixture = (path) => readFile(new URL(`fixtures/${path}`, import.meta.url));

const GLUE_MAIN = `
Module.callMain = ([op, ...args]) => {
  const { mount, umount2 } = Module.sliccKernel;
  const [source, target, type, flags, data] = args;
  const got = op === 'mount'
    ? mount(source, target, type, Number(flags), data)
    : umount2(args[0], Number(args[1]));
  if (got) err(op + ' (' + -got + ')');
  return got ? 1 : 0;
};`;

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
  for (const file of ['package.json', 'bin/mounttest.wasm'])
    await kernel.writeFile(`/node_modules/mounttest/${file}`, await fixture(`mounttest/${file}`));
  const glue = new TextDecoder().decode(await fixture('startcwd/bin/startcwd'));
  await kernel.writeFile(
    '/node_modules/gluemount/package.json',
    JSON.stringify({
      slicc: { abi: 'emscripten', commands: { gluemount: { glue: 'bin/g', wasm: 'bin/g.wasm' } } },
    })
  );
  await kernel.writeFile('/node_modules/gluemount/bin/g', glue + GLUE_MAIN);
  await kernel.writeFile(
    '/node_modules/gluemount/bin/g.wasm',
    await fixture('startcwd/bin/startcwd.wasm')
  );
  await kernel.users.add({ name: 'cone' });
  const mounts = async () => (await kernel.mounts()).map(({ target }) => target).sort();
  return { kernel, asked, mounts };
}

const ENOENT = 44;

for (const { name, options, skip } of HOSTS)
  for (const command of ['mounttest', ...(options.emscripten === 'glue' ? ['gluemount'] : [])])
    test(`${command} mounts and unmounts no relative path from a removed working directory (${name}, #2995)`, {
      timeout: 120_000,
      skip,
    }, async (t) => {
      const { kernel, asked, mounts } = await boot(t, options);
      const clients = {
        page: kernel,
        cone: await attachKernel(await kernel.connect({ user: 'cone' })),
        folders: await attachKernel(
          await kernel.connect({
            user: 'cone',
            folders: ['/tmp', '/usr', '/bin', '/node_modules'],
          })
        ),
      };
      const mount = (at) => `${command} mount none ${at} tmpfs 0 ''`;
      for (const [who, client] of Object.entries(clients)) {
        const run = async (script) => {
          const r = await client.run(['bash', '-c', script], { cwd: '/tmp' });
          return [r.stdout, r.stderr];
        };
        const refused = async (script, times) => {
          const [stdout, stderr] = await run(script);
          assert.equal(stdout, '1\n'.repeat(times), `${who}: ${stderr}`);
          const codes = [...stderr.matchAll(/\((\d+)\)/g)].map((m) => Number(m[1]));
          assert.deepEqual(codes, Array(times).fill(ENOENT), `${who}: ${stderr}`);
        };
        const top = `/tmp/${who}`;
        await run(`mkdir -p ${top}/gone/in ${top}/side`);
        await refused(
          `cd ${top}/gone; rm -r ../gone; mkdir -p ../gone/in
          for at in in . ./in in/../in ../side; do ${mount('$at')}; echo $?; done`,
          5
        );
        await refused(`cd ${top}/gone; rm -r ../gone; ${mount('in')}; echo $?`, 1);
        assert.deepEqual(await mounts(), [], who);
        assert.deepEqual(asked.splice(0), [], who);
        if (who === 'folders') continue;

        const target = `${top}/gone/in`;
        await run(`mkdir -p ${target}`);
        await refused(
          `cd ${top}/gone; mv ../gone ../old; rm -r ../old; mkdir -p in ../gone/in
          ${command} mount none ${target} tmpfs 0 ''
          for at in in ./in ../gone/in; do ${command} umount $at 0; echo $?; done`,
          3
        );
        assert.deepEqual(await mounts(), [target], who);
        assert.deepEqual(asked.splice(0), [`mount ${target}`], who);

        const moved = `cd ${top}/gone; ${command} umount in 0; mv ../gone ../new; mkdir -p ../gone/in`;
        assert.deepEqual(await run(`${moved}; ${mount('in')}; echo $?`), ['0\n', ''], who);
        assert.deepEqual(await mounts(), [`${top}/new/in`], who);
        const back = `cd ${top}/new/in/..; ${command} umount ./in 0; echo $?; ${mount('../side')}; echo $?`;
        assert.deepEqual(await run(back), ['0\n0\n', ''], who);
        assert.deepEqual(await mounts(), [`${top}/side`], who);
        assert.deepEqual(await run(`${command} umount ${who}/side 0; echo $?`), ['0\n', ''], who);
        asked.splice(0);
      }
    });

for (const users of ['report', 'off'])
  test(`a removed working directory is no mount point with users: '${users}' either (#2995)`, async (t) => {
    const { kernel, mounts } = await boot(t, { users });
    for (const command of ['mounttest', 'gluemount']) {
      const r = await kernel.run(
        [
          'bash',
          '-c',
          `mkdir -p gone; cd gone; rmdir ../gone; mkdir -p ../gone/in; ${command} mount none in tmpfs 0 ''; echo $?`,
        ],
        { cwd: '/tmp' }
      );
      assert.deepEqual([r.stdout, /\(44\)/.test(r.stderr)], ['1\n', true], r.stderr);
      await kernel.run(['rm', '-r', '/tmp/gone'], { cwd: '/' });
    }
    assert.deepEqual(await mounts(), []);
  });
