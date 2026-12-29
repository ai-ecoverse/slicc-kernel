import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { attachKernel, createNodeKernel } from '../../dist/node.js';
import { HOSTS, install, program } from './packages.mjs';

const wasm = (name) => readFile(new URL(`fixtures/${name}/bin/${name}.wasm`, import.meta.url));
const REPORT = `export default async (ctx) => ctx.write(1, 'argv0=' + ctx.argv[0] + '\\n').then(() => 0);`;
const NAMED = `export default async (ctx) => {
  const [, argv0, file, ...rest] = ctx.argv;
  const child = await ctx.spawn({ argv: [file, ...rest], argv0 });
  return (await child.wait()).status;
}`;
const OPEN = '/home/cone/links';
const SHUT = '/opt/links';
const PROGRAMS = {
  js: '/usr/bin/report',
  wasi: '/usr/bin/wasi',
  'wasi by path': '/usr/bin/wasipath',
  wasix: '/usr/bin/wasix',
  'wasix by path': '/usr/bin/wasixpath',
  'wasi file': '/opt/wasi.wasm',
  'wasix file': '/opt/wasix.wasm',
  'file by its suffix': '/opt/kept.rep',
};
const setup = (dir) =>
  [
    `mkdir -p ${dir} && cd ${dir}`,
    `script() { printf '#!%s\\n' "$2" > $1; chmod 755 $1; }`,
    'ln -s /opt folder',
    ...Object.values(PROGRAMS).flatMap((path) => {
      const at = path.split('/').pop();
      return [
        `mkdir ${at} && ln -s ${path} ${at}/other && ln -s other ${at}/again`,
        `script ${at}/script ${dir}/${at}/other`,
        `script ${at}/middle ${dir}/${at}/again`,
        `ln -s middle ${at}/tomiddle`,
        `script ${at}/chain ${dir}/${at}/tomiddle`,
      ];
    }),
    'mkdir list && ln -s /usr/bin/ls list/rm && ln -s rm list/mv',
    `script list/script ${dir}/list/rm`,
  ].join('\n');
const SETUP_MS = 120_000;
const CASE_MS = 20_000;
async function within(ms, what, work) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not end within ${ms / 1000} s`)), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}
const said = (text) => /argv0=(.*)\n/.exec(text)?.[1] ?? text;

for (const { name, options } of HOSTS.filter(({ js }) => js)) {
  const row = (title, run, timeout = 170_000) =>
    test(`${title} (${name}, #3010)`, { timeout }, run);
  const boot = async (t, more = {}) => {
    const asked = [];
    const box = { approve: () => 'deny' };
    const kernel = await createNodeKernel({
      ...options,
      ...more,
      users: 'enforce',
      approve: (req) => {
        asked.push(req);
        return box.approve(req);
      },
    });
    t.after(() => kernel.terminate());
    await install(kernel, 'wasm-bash', 'wasm-coreutils');
    await program(kernel, 'report', REPORT);
    await program(kernel, 'named', NAMED);
    for (const [called, file] of [
      ['wasi', 'argv0test'],
      ['wasix', 'exetest'],
    ]) {
      const bytes = await wasm(file);
      const commands = {
        [called]: { wasm: 'm.wasm' },
        [`${called}path`]: { wasm: 'm.wasm', argv0Path: true },
      };
      const at = `/node_modules/${called}`;
      const slicc = { abi: 'wasi', commands };
      await kernel.writeFile(`${at}/package.json`, JSON.stringify({ name: called, slicc }));
      await kernel.writeFile(`${at}/m.wasm`, bytes);
      await kernel.writeFile(`/opt/${called}.wasm`, bytes, { mode: 0o755 });
    }
    const rule = { magic: '4b455054', command: 'args', preserveArgv0: true };
    const slicc = { commands: { args: { abi: 'js', module: 'main.mjs' } }, binfmt: { kept: rule } };
    await kernel.writeFile(
      '/node_modules/args/package.json',
      JSON.stringify({ name: 'args', slicc })
    );
    await kernel.writeFile(
      '/node_modules/args/main.mjs',
      REPORT.replace('ctx.argv[0]', 'ctx.argv[2]')
    );
    await kernel.writeFile('/opt/kept.rep', 'KEPT', { mode: 0o755 });
    for (const user of ['cone', 'eve']) await kernel.users.add({ name: user });
    await kernel.groups.addMember('sudo', 'cone');
    const root = (script) => kernel.run(['bash', '-c', script], { cwd: '/' });
    const cone = (script, env) =>
      kernel.run(['bash', '-c', script], { cwd: '/home/cone', user: 'cone', ...(env && { env }) });
    for (const made of [
      await root(`chmod 755 /home/cone; ${setup(SHUT)}`),
      await cone(setup(OPEN)),
      await root(`cd ${OPEN} && chown -h root */tomiddle kept.rep/other kept.rep/again`),
    ])
      assert.equal(made.status, 0, made.stderr);
    const client = await attachKernel(await kernel.connect(), { locks: null });
    t.after(() => client.close());
    const allow = async (path) => {
      await client.fs.writeFile('/etc/sudoers.d/cone', `cone ALL=(ALL) NOPASSWD: ${path}\n`);
      await kernel.chmod('/etc/sudoers.d/cone', 0o440);
    };
    return { kernel, client, root, cone, asked, box, allow };
  };
  const own = (path) => (path.startsWith('/usr/bin/') ? path.slice(9) : path);
  const forms = (dir, path) => {
    const at = `${dir}/${path.split('/').pop()}`;
    const file = !path.startsWith('/usr/bin/');
    const lent = (link) => (dir === SHUT && file ? link : own(path));
    const byPath = path.endsWith('path');
    const interp = (link) => (dir === SHUT && (file || byPath) ? link : own(path));
    return [
      [`sudo ${at}/other`, lent(`${at}/other`)],
      [`sudo ${at}/again`, lent(`${at}/again`)],
      [`cd ${at}; sudo ./other`, lent('./other')],
      [`sudo -u eve ${at}/other`, lent(`${at}/other`)],
      [`named mine sudo ${at}/other`, lent(`${at}/other`)],
      [`sudo ${at}/script`, interp(`${at}/other`)],
      [`sudo ${at}/chain`, interp(`${at}/again`)],
      ...(file
        ? [[`sudo ${dir}/folder/${path.slice(5)}`, lent(`${dir}/folder/${path.slice(5)}`)]]
        : []),
    ];
  };

  const calls = [OPEN, SHUT].flatMap((dir) =>
    Object.entries(PROGRAMS).flatMap(([kind, path]) =>
      forms(dir, path).map(([script, want]) => ({ dir, kind, script, want }))
    )
  );
  row(
    "with sudo, a program started through a link that others can change gets its own name, not the link's",
    async (t) => {
      const { cone, allow } = await within(SETUP_MS, 'the setup', boot(t));
      await allow('ALL');
      for (const dir of [OPEN, SHUT]) {
        const here = calls.filter((call) => call.dir === dir);
        const got = [];
        for (const { kind, script } of here) {
          const { stdout, stderr } = await within(CASE_MS, `${kind}: ${script}`, cone(script));
          got.push([script, said(stdout) || stderr]);
        }
        assert.deepEqual(
          got,
          here.map(({ script, want }) => [script, want])
        );
      }
    },
    1.5 * (SETUP_MS + calls.length * CASE_MS)
  );

  row('a link called rm to ls lists the file, with a rule for ls', async (t) => {
    const { client, root, cone, allow } = await boot(t);
    const file = '/srv/kept';
    await root(`mkdir -p /srv; echo hi > ${file}; chown cone ${file}`);
    await allow('/usr/bin/ls');
    for (const dir of [OPEN, SHUT])
      for (const script of [
        `sudo ${dir}/list/rm ${file}`,
        `sudo ${dir}/list/mv ${file}`,
        `cd ${dir}/list; sudo ./rm ${file}`,
        `sudo -u cone ${dir}/list/rm ${file}`,
        `named /bin/rm sudo ${dir}/list/rm ${file}`,
      ]) {
        const { stdout, stderr } = await cone(script);
        assert.deepEqual([stdout, stderr], [`${file}\n`, ''], script);
      }
    await allow(`${OPEN}/list/script`);
    const script = await cone(`sudo ${OPEN}/list/script ${file}`);
    assert.match(script.stdout, /^\/dev\/fd\/\d+\n\/srv\/kept\n$/, script.stderr);
    assert.equal(await client.fs.exists(file), true);
  });

  row(
    'a request names the program that runs, and saved or recorded it gets the same name',
    async (t) => {
      const { client, kernel, cone, asked, box } = await boot(t);
      for (const path of Object.values(PROGRAMS))
        for (const [form, runs] of [
          ['other', path],
          ['script', `${OPEN}/${path.split('/').pop()}/script`],
        ]) {
          const script = `sudo ${OPEN}/${path.split('/').pop()}/${form}`;
          box.approve = () => 'deny';
          await cone(script);
          const req = asked.at(-1);
          assert.equal(req.path, runs, script);
          assert.ok(
            req.userWritable.some((file) => file.path === path),
            script
          );
          const run = await client.sudoRun(req, { stdout: '/home/cone/out' });
          assert.deepEqual(await run.ended, { status: 0 }, script);
          const text = new TextDecoder().decode(await kernel.readFile('/home/cone/out'));
          assert.equal(said(text), own(path), script);
          box.approve = () => 'always';
          assert.equal(said((await cone(script)).stdout), own(path), script);
          const n = asked.length;
          assert.equal(said((await cone(script)).stdout), own(path), script);
          assert.equal(asked.length, n, script);
        }
    }
  );

  row(
    'a link only root could change when it was approved is refused once others can',
    async (t) => {
      const { root, cone, asked, box } = await boot(t);
      for (const at of ['wasi.wasm', 'wasixpath'])
        for (const form of ['other', 'again', 'script', 'chain'])
          for (const [open, shut] of [
            [`chown -h cone ${SHUT}/${at}/other`, `chown -h root ${SHUT}/${at}/other`],
            [`chmod 777 ${SHUT}/${at}`, `chmod 755 ${SHUT}/${at}`],
          ]) {
            const n = asked.length;
            box.approve = async () => {
              assert.equal((await root(open)).status, 0);
              return 'once';
            };
            const { status, stdout, stderr } = await cone(`sudo ${SHUT}/${at}/${form}`);
            assert.equal((await root(shut)).status, 0);
            assert.deepEqual([status, stdout, asked.length], [1, '', n + 1], `${form}, ${open}`);
            assert.match(stderr, / changed since it was approved\n$/, `${form}, ${open}`);
            box.approve = () => 'once';
            assert.equal((await cone(`sudo ${SHUT}/${at}/${form}`)).status, 0, form);
          }
    }
  );

  row("without sudo, a file started through a link gets the link's name as before", async (t) => {
    const ticket = '1'.repeat(32);
    const { cone } = await boot(t, {
      sealed: async (req) =>
        req.op === 'materialize'
          ? { v: 1, ticket }
          : { values: { TOKEN: 'real' }, placeholders: { TOKEN: 'shown' } },
    });
    for (const [at, link, name] of [
      ['wasi.wasm', 'other', `${OPEN}/wasi.wasm/other`],
      ['wasix.wasm', 'script', `${OPEN}/wasix.wasm/other`],
      ['wasi', 'other', 'wasi'],
      ['wasixpath', 'other', `${OPEN}/wasixpath/other`],
    ])
      assert.equal(said((await cone(`${OPEN}/${at}/${link}`)).stdout), name, `${at} ${link}`);
    const path = `${OPEN}/wasi.wasm/other`;
    const request = {
      v: 1,
      op: 'materialize',
      path,
      argv: [path],
      cwd: '/home/cone',
      names: ['TOKEN'],
    };
    const script = [
      'exec 3<>/dev/sealed; printf %s "$REQ" >&3; read -r reply <&3; exec 3>&-',
      `TOKEN=shown SLICC_SEALED_TICKET=${ticket} exec ${path}`,
    ].join('\n');
    const redeemed = await cone(script, { REQ: JSON.stringify(request) });
    assert.equal(said(redeemed.stdout), path, redeemed.stderr);
  });
}
