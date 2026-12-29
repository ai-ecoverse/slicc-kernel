import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { attachKernel, createNodeKernel } from '../../dist/node.js';
import { HOSTS, install, program } from './packages.mjs';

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
const says = (name) => `#!/usr/bin/bash\necho "${name}: $0 $* A=$A B=$B"\n`;
const BIN = '/proj/node_modules/.bin';
const FILES = {
  '/proj/node_modules/tsx/cli': says('tsx'),
  [`${BIN}/inner`]: says('inner'),
  [`${BIN}/bash`]: says('own bash'),
  [`${BIN}/nested`]: '#!/usr/bin/env -S B=2 inner n\n',
  [`${BIN}/loop`]: '#!/usr/bin/env loop\n',
  '/proj/later/inner': says('later inner'),
  '/proj/later/shadowed': says('later shadowed'),
  '/proj/shut/shadowed': says('shut'),
  '/proj/shut/hidden': says('hidden'),
};
const SETUP = `chmod 755 /proj /proj/later /proj/node_modules ${BIN}; chmod 700 /proj/shut
ln -s ../tsx/cli ${BIN}/tsx; mkdir -p ${BIN}/shadowed /proj/s; chmod 755 ${BIN}/shadowed /proj/s`;
const PATHS = `${BIN}:/proj/shut:/proj/later:/usr/bin`;
const LINES = {
  tsx: ['env tsx', `tsx: ${BIN}/tsx /proj/s/tsx z A= B=`],
  inner: ['env inner', `inner: ${BIN}/inner /proj/s/inner z A= B=`],
  argument: ['env inner x', `inner: ${BIN}/inner x /proj/s/argument z A= B=`],
  split: ['env -S inner x y', `inner: ${BIN}/inner x y /proj/s/split z A= B=`],
  value: ['env -S A=1 inner x', `inner: ${BIN}/inner x /proj/s/value z A=1 B=`],
  values: ['env -S A=1 B=x=y inner', `inner: ${BIN}/inner /proj/s/values z A=1 B=x=y`],
  quoted: ['env -S A="1 2" inner', `inner: ${BIN}/inner /proj/s/quoted z A=1 2 B=`],
  option: ['env -S -u B A=1 inner', `inner: ${BIN}/inner /proj/s/option z A=1 B=`],
  path: ['env -S PATH=/proj/later inner', 'later inner: /proj/later/inner /proj/s/path z A= B='],
  first: ['env bash', `own bash: ${BIN}/bash /proj/s/first z A= B=`],
  nested: ['env -S A=1 nested', `inner: ${BIN}/inner n ${BIN}/nested /proj/s/nested z A=1 B=2`],
  skipped: ['env shadowed', 'later shadowed: /proj/later/shadowed /proj/s/skipped z A= B='],
  wasm: ['env tool', 'argv0=tool'],
  command: ['env exetest', 'argv0=exetest'],
};

for (const { name, options, js, skip } of HOSTS)
  for (const users of ['off', 'enforce']) {
    const row = (title, run) =>
      test(`${title} (${name}, users ${users}, #3048)`, { timeout: 170_000, skip }, run);
    const as = { cwd: '/proj', ...(users === 'enforce' && { user: 'cone' }) };
    const boot = async (t, more = {}) => {
      const kernel = await createNodeKernel({ users, ...options, ...more });
      t.after(() => kernel.terminate());
      await install(kernel, 'wasm-bash', 'wasm-coreutils', 'wasix-python');
      if (js) await program(kernel, 'jsspawn', SPAWN);
      const fixture = new URL('fixtures/exetest/', import.meta.url);
      for (const file of ['package.json', 'bin/exetest.wasm'])
        await kernel.writeFile(
          `/node_modules/exetest/${file}`,
          await readFile(new URL(file, fixture))
        );
      const wasm = await readFile(new URL('bin/exetest.wasm', fixture));
      await kernel.writeFile(`${BIN}/tool`, wasm, { mode: 0o755 });
      for (const [path, text] of Object.entries(FILES))
        await kernel.writeFile(path, text, { mode: 0o755 });
      if (users === 'enforce') await kernel.users.add({ name: 'cone', groups: ['sudo'] });
      const made = await kernel.run(['bash', '-c', SETUP], { cwd: '/' });
      assert.equal(made.status, 0, made.stderr);
      for (const [file, [line]] of Object.entries(LINES))
        await kernel.writeFile(`/proj/s/${file}`, `#!/usr/bin/${line}\n`, { mode: 0o755 });
      return kernel;
    };
    const started = async (kernel, file, PATH = PATHS) => {
      const how = { ...as, env: { PATH } };
      const argvs = {
        run: [file, 'z'],
        bash: ['/usr/bin/bash', '-c', `${file} z`],
        python: ['/usr/bin/python3', '-c', PYTHON, file, 'z'],
        ...(js && { js: ['/usr/bin/jsspawn', file, 'z'] }),
      };
      const got = {};
      for (const [by, argv] of Object.entries(argvs))
        got[by] = await kernel.run(argv, how).then(
          ({ stdout, stderr }) => stdout.trim().replace(/^exe=\S+ /, '') || stderr,
          (err) => err.code
        );
      return got;
    };
    const alike = (text) =>
      Object.fromEntries(['run', 'bash', 'python', ...(js ? ['js'] : [])].map((by) => [by, text]));

    row('#!/usr/bin/env finds a command or a file on the PATH of the start', async (t) => {
      const kernel = await boot(t);
      for (const [file, [line, text]] of Object.entries(LINES)) {
        if (file === 'skipped' && users === 'off') continue;
        assert.deepEqual(await started(kernel, `/proj/s/${file}`), alike(text), line);
      }
      const first = '/proj/s/first';
      assert.deepEqual(
        await started(kernel, '/proj/s/inner', `/proj/later:${BIN}`),
        alike('later inner: /proj/later/inner /proj/s/inner z A= B=')
      );
      assert.deepEqual(
        await started(kernel, '/proj/s/inner', 'later:/usr/bin'),
        alike('later inner: later/inner /proj/s/inner z A= B=')
      );
      const listed = await kernel.run([first, 'z'], { ...as, env: { PATH: `/usr/bin:${BIN}` } });
      assert.deepEqual([listed.status, listed.stdout], [0, ''], listed.stderr);
      const here = { ...as, cwd: '/proj/later', env: { PATH: ':/usr/bin' } };
      const empty = await kernel.run(['/proj/s/inner', 'z'], here);
      assert.equal(empty.stdout, 'later inner: ./inner /proj/s/inner z A= B=\n', empty.stderr);
    });

    row(
      '#!/usr/bin/env of a name that is not on the PATH is ENOENT, and of itself ELOOP',
      async (t) => {
        const kernel = await boot(t);
        const { run, bash, ...others } = await started(kernel, '/proj/s/inner', '/usr/bin');
        assert.match(run, /command not found/);
        assert.match(bash, /bad interpreter/);
        for (const code of Object.values(others)) assert.equal(code, 'ENOENT');
        const { bash: _, ...looped } = await started(kernel, `${BIN}/loop`);
        for (const code of Object.values(looped)) assert.equal(code, 'ELOOP');
      }
    );

    if (users === 'off') continue;

    row(
      '#!/usr/bin/env passes over what the user may not run, and says EACCES if that is all',
      async (t) => {
        const kernel = await boot(t);
        await kernel.writeFile('/proj/s/hidden', '#!/usr/bin/env hidden\n', { mode: 0o755 });
        const { bash: _, ...got } = await started(kernel, '/proj/s/hidden');
        for (const code of Object.values(got)) assert.equal(code, 'EACCES');
      }
    );

    if (!js) continue;

    row("under sudo #!/usr/bin/env uses sudo's PATH, and binds what it finds", async (t) => {
      const asked = [];
      const box = { approve: () => 'once' };
      const kernel = await boot(t, {
        approve: (req) => {
          asked.push(req);
          return box.approve(req);
        },
      });
      const client = await attachKernel(await kernel.connect(), { locks: null });
      t.after(() => client.close());
      const sudo = (file) =>
        kernel.run(['/usr/bin/bash', '-c', `/usr/bin/sudo ${file} z`], {
          ...as,
          env: { PATH: PATHS },
        });
      const missing = await sudo('/proj/s/inner');
      assert.deepEqual([missing.status, missing.stdout, asked.length], [1, '', 0]);
      assert.match(missing.stderr, /command not found/);
      const listed = await sudo('/proj/s/first');
      assert.deepEqual([listed.status, listed.stdout], [0, ''], listed.stderr);
      const local = says('local');
      await kernel.writeFile('/usr/local/bin/inner', local, { mode: 0o755 });
      const found = await sudo('/proj/s/value');
      assert.equal(
        found.stdout,
        'local: /usr/local/bin/inner x /proj/s/value z A=1 B=\n',
        found.stderr
      );
      const option = await sudo('/proj/s/option');
      assert.deepEqual([option.status, option.stdout], [1, '']);

      const [bin, other] = ['/home/cone/bin', '/home/cone/other'];
      const put = async () => {
        for (const at of [bin, other])
          await kernel.writeFile(`${at}/inner`, says(at), { mode: 0o755 });
        const script = `rm -f ${bin}/linked; ln -s ${bin}/inner ${bin}/linked; chown -Rh cone ${bin} ${other}`;
        const made = await kernel.run(['bash', '-c', script], { cwd: '/' });
        assert.equal(made.status, 0, made.stderr);
      };
      await put();
      await kernel.writeFile('/proj/s/own', `#!/usr/bin/env -S PATH=${bin} inner\n`, {
        mode: 0o755,
      });
      const ran = await sudo('/proj/s/own');
      assert.match(ran.stdout, /^\/home\/cone\/bin: \/dev\/fd\/\d+ \/proj\/s\/own z /, ran.stderr);
      const req = asked.at(-1);
      assert.deepEqual(
        req.userWritable.map(({ path }) => path),
        [`${bin}/inner`]
      );
      const refused = async (message) => {
        const { status, stdout, stderr } = await sudo('/proj/s/own');
        assert.deepEqual([status, stdout], [1, '']);
        assert.match(stderr, message);
      };
      box.approve = async () => {
        await client.fs.writeFile(`${bin}/inner`, says('changed'));
        return 'once';
      };
      await refused(/changed since it was approved/);
      await assert.rejects(client.sudoRun(req), { code: 'EPERM' });
      await put();
      const again = await client.sudoRun(req);
      assert.deepEqual(await again.ended, { status: 0 });
      box.approve = async () => {
        await client.fs.rename(`${other}/inner`, `${bin}/inner`);
        return 'once';
      };
      await refused(/changed since it was approved/);
      await kernel.writeFile('/proj/s/own', `#!/usr/bin/env -S PATH=${bin}:${other} last\n`, {
        mode: 0o755,
      });
      await client.fs.writeFile(`${other}/last`, says('last'));
      await kernel.chmod(`${other}/last`, 0o755);
      box.approve = async () => {
        await client.fs.writeFile(`${bin}/last`, says('earlier'));
        await kernel.chmod(`${bin}/last`, 0o755);
        return 'once';
      };
      await refused(/changed since it was approved/);
    });

    row(
      'under sudo an interpreter found on PATH through a link others can change gets its own name',
      async (t) => {
        const asked = [];
        const kernel = await boot(t, {
          approve: (req) => {
            asked.push(req);
            return 'once';
          },
        });
        const wasm = '/proj/tools/tool';
        const fixture = new URL('fixtures/exetest/bin/exetest.wasm', import.meta.url);
        await kernel.writeFile(wasm, await readFile(fixture), { mode: 0o755 });
        const reports = { wasm: 'bin/exetest.wasm', argv0Path: true };
        const manifest = { name: 'exetest', slicc: { abi: 'wasi', commands: { bypath: reports } } };
        await kernel.writeFile('/node_modules/exetest/package.json', JSON.stringify(manifest));
        const links = (dir) =>
          `mkdir -p ${dir} && cd ${dir} && ln -s ${wasm} file && ln -s /usr/bin/bypath command && ln -s /proj/tools folder`;
        const [open, shut] = ['/home/cone/links', '/opt/links'];
        for (const [script, user] of [
          [`chmod 755 /home/cone; ${links(shut)}`, 'root'],
          [links(open), 'cone'],
        ]) {
          const made = await kernel.run(['bash', '-c', script], { cwd: '/', user });
          assert.equal(made.status, 0, made.stderr);
        }
        for (const [dir, name, plain, elevated] of [
          [open, 'file', 'file', wasm],
          [open, 'command', `${open}/command`, 'bypath'],
          [`${open}/folder`, 'tool', undefined, wasm],
          [shut, 'file', 'file', 'file'],
          [shut, 'command', `${shut}/command`, `${shut}/command`],
          [`${shut}/folder`, 'tool', undefined, 'tool'],
        ]) {
          const line = `#!/usr/bin/env -S PATH=${dir} ${name}\n`;
          await kernel.writeFile('/proj/s/linked', line, { mode: 0o755 });
          for (const [start, argv0] of [
            ...(plain ? [['/proj/s/linked', plain]] : []),
            ['/usr/bin/sudo /proj/s/linked', elevated],
          ]) {
            const { stdout, stderr } = await kernel.run(['/usr/bin/bash', '-c', start], as);
            assert.equal(
              /argv0=(.*)\n/.exec(stdout)?.[1],
              argv0,
              `${dir} ${name} ${start} ${stderr}`
            );
          }
          const bound = (asked.at(-1).userWritable ?? []).map(({ path }) => path);
          const real = name === 'command' ? '/usr/bin/bypath' : wasm;
          assert.deepEqual(bound, dir.startsWith(open) ? [real] : [], `${dir} ${name}`);
        }
      }
    );
  }
