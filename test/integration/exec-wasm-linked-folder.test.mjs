import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { attachKernel, createNodeKernel } from '../../dist/node.js';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { HOSTS, install, program } from './packages.mjs';

const fixture = (name) => readFile(new URL(`fixtures/${name}/bin/${name}.wasm`, import.meta.url));
const SPAWN = `export default async (ctx) => {
  try {
    const child = await ctx.spawn({ argv: ctx.argv.slice(1) });
    await child.wait();
  } catch (err) {
    await ctx.write(1, err.code + '\\n');
  }
}`;
const PYTHON = `import errno, subprocess, sys
try: print(subprocess.run(sys.argv[1:], capture_output=True, text=True).stdout, end='')
except OSError as err: print(errno.errorcode[err.errno])`;
const BASH = '/node_modules/@ai-ecoverse/wasm-bash/bin/bash';
const SETUP = `mkdir -p /srv/t/deep /srv/closed && chmod 755 /srv /srv/t /srv/t/deep
cp ${BASH} /opt/real/shell; cp ${BASH}.wasm /opt/real/shell.wasm
chmod 755 /opt /opt/real /opt/real/*; chmod 644 /opt/real/plain; chmod 711 /opt/real/only
chmod 700 /opt/shut /srv/closed
cd /srv/t; ln -s /opt/real bin; ln -s ../../opt/real relative; ln -s bin again; ln -s /opt opt
ln -s /srv/t/bin deep/bin; ln -s /opt/shut shut; ln -s /opt/real /srv/closed/bin
script() { printf '#!%s\\n' "$2" > $1; chmod 755 $1; }
for at in bin relative again opt/real deep/bin; do script $(printf %s $at | tr / -).sh /srv/t/$at/tool; done
script chain /srv/t/bin/inner; script /opt/real/inner /srv/t/bin/tool
script toshut /srv/t/shut/tool; script toclosed /srv/closed/bin/tool; script toplain /srv/t/bin/plain`;
const FOLDERS = ['bin', 'relative', 'again', 'opt/real', 'deep/bin'];

for (const { name, options, js, skip } of HOSTS)
  for (const users of ['off', 'enforce']) {
    const row = (title, run) =>
      test(`${title} (${name}, users ${users}, #3045)`, { timeout: 170_000, skip }, run);
    const as = { cwd: '/srv/t', ...(users === 'enforce' && { user: 'cone' }) };
    const boot = async (t, more = {}) => {
      const kernel = await createNodeKernel({ users, ...options, ...more });
      t.after(() => kernel.terminate());
      await install(kernel, 'wasm-bash', 'wasm-coreutils', 'wasix-python');
      if (js) await program(kernel, 'jsspawn', SPAWN);
      const tool = await fixture('exetest');
      for (const at of ['real/tool', 'real/plain', 'real/only', 'shut/only'])
        await kernel.writeFile(`/opt/${at}`, tool);
      await kernel.writeFile('/opt/shut/tool', await fixture('idtest'), { mode: 0o755 });
      if (users === 'enforce') await kernel.users.add({ name: 'cone' });
      const made = await kernel.run(['bash', '-c', SETUP], { cwd: '/' });
      assert.equal(made.status, 0, made.stderr);
      return kernel;
    };
    const answers = async (kernel, file) => {
      const got = {};
      got.run = await kernel.run([file], as).then(
        ({ stdout, stderr }) => stdout || stderr,
        (err) => err.code
      );
      got.bash = (await kernel.run(['bash', '-c', file], as)).stdout;
      got.python = (await kernel.run(['python3', '-c', PYTHON, file], as)).stdout;
      if (js) got.js = (await kernel.run(['jsspawn', file], as)).stdout;
      return got;
    };
    const ran = (got, argv0, file) => {
      assert.deepEqual(Object.keys(got).length, js ? 4 : 3);
      for (const [by, stdout] of Object.entries(got))
        assert.match(stdout, /^exe=\S+ argv0=\S+\n$/, `${file} ${by}`);
      for (const stdout of Object.values(got))
        assert.ok(stdout.endsWith(` argv0=${argv0}\n`), file);
    };

    row(
      'a WASM file runs through a link to its folder, by itself and as an interpreter',
      async (t) => {
        const kernel = await boot(t);
        for (const folder of FOLDERS) {
          const file = `/srv/t/${folder}/tool`;
          ran(await answers(kernel, file), file, file);
          const script = `/srv/t/${folder.replace('/', '-')}.sh`;
          ran(await answers(kernel, script), file, script);
        }
        ran(await answers(kernel, 'bin/tool'), 'bin/tool', 'bin/tool');
        ran(await answers(kernel, '/srv/t/chain'), '/srv/t/bin/tool', 'chain');
        const shell = await kernel.run(['/srv/t/bin/shell', '-c', 'echo emscripten'], as);
        assert.equal(shell.stdout, 'emscripten\n', shell.stderr);
      }
    );

    if (users === 'off') continue;

    row('a folder on the way that a user may not search refuses the file', async (t) => {
      const kernel = await boot(t);
      for (const file of [
        '/srv/t/shut/tool',
        '/srv/closed/bin/tool',
        '/srv/t/bin/plain',
        '/srv/t/toshut',
        '/srv/t/toclosed',
        '/srv/t/toplain',
      ]) {
        const { run, bash, ...others } = await answers(kernel, file);
        assert.deepEqual([run, bash], ['EACCES', ''], file);
        for (const [by, stdout] of Object.entries(others))
          assert.equal(stdout, 'EACCES\n', `${file} ${by}`);
      }
      assert.deepEqual(
        Object.values(await answers(kernel, '/srv/t/bin/only')).map((text) => text.split(' ')[1]),
        Object.values(await answers(kernel, '/opt/real/only')).map((text) =>
          text.split(' ')[1]?.replace('/opt/real', '/srv/t/bin')
        )
      );
      const folders = ['/usr', '/bin', '/node_modules', '/srv/t'];
      const limited = await attachKernel(await kernel.connect({ user: 'cone', folders }));
      t.after(() => limited.close());
      const { status, stdout } = await limited.run(['bash', '-c', '/srv/t/bin/tool'], {
        cwd: '/srv/t',
      });
      assert.deepEqual([status, stdout], [127, '']);
    });

    row(
      'a folder link that changes while the file starts never runs one the user may not',
      async (t) => {
        const meta = new MemoryMeta();
        const get = meta.get.bind(meta);
        let onRead;
        meta.get = async (paths) => {
          await onRead?.();
          return get(paths);
        };
        const kernel = await boot(t, { meta });
        const { fs } = await attachKernel(await kernel.connect(), { locks: null });
        const point = async (to) => {
          await fs.symlink(to, '/srv/t/next');
          await fs.rename('/srv/t/next', '/srv/t/bin').catch(async (err) => {
            assert.equal(err.code, 'EBUSY');
            await fs.rm('/srv/t/next');
          });
        };
        const seen = new Set();
        for (const file of ['/srv/t/bin/tool', '/srv/t/bin.sh'])
          for (const back of [false, true])
            for (let step = 1, more = true; more; step += 3) {
              await point('/opt/real');
              let reads = 0;
              let swapped = Promise.resolve();
              onRead = async () => {
                const at = ++reads - step;
                if (at !== 0 && !(back && at === 2)) return;
                const kept = onRead;
                onRead = undefined;
                swapped = point(at === 0 ? '/opt/shut' : '/opt/real');
                await swapped;
                onRead = kept;
              };
              const said = await kernel.run([file], as).then(
                ({ stdout, stderr }) => stdout || stderr,
                (err) => err.code
              );
              onRead = undefined;
              await swapped;
              more = reads >= step;
              seen.add(said.startsWith('exe=') ? 'ran' : said);
            }
        seen.delete('ENOENT');
        assert.deepEqual([...seen].sort(), ['EACCES', 'ran']);
      }
    );
  }
