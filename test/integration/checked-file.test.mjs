import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { attachKernel, createNodeKernel } from '../../dist/node.js';

const MODES = [
  ['with its glue', {}],
  ["with emscripten: 'kernel'", { emscripten: 'kernel' }],
  ['on the async (JSPI) host', { emscripten: 'kernel', blocking: 'async' }],
];
const JSPI = typeof WebAssembly.Suspending === 'function';
const PACKAGES = ['wasm-bash', 'wasm-coreutils', 'wasix-python'];
const FOLDERS = ['/srv/w', '/mnt/m', '/usr', '/bin', '/etc', '/node_modules'];
const SETUP = `
for d in /srv/w /mnt/m; do
  mkdir -m 700 $d/shut; printf x > $d/shut/in
  printf mine > $d/mine; printf alice > $d/alice; printf root > $d/root
  chown cone $d $d/mine; chown alice $d/alice; chmod 600 $d/alice
done`;
const SHELL = `
cat mine; echo; cat alice; cat root; echo
echo new > mine; echo new > alice; echo new > root
cp mine copy; chmod 640 copy; chmod 640 root; mv copy moved; stat -c '%U %a' moved; cat moved; rm moved`;
const SHELL_SAYS = [
  /^mine$/,
  /alice.*Permission denied/,
  /^root$/,
  /alice.*Permission denied/,
  /root.*Permission denied/,
  /root.*Operation not permitted/,
  /^cone 640$/,
  /^new$/,
];
const PYTHON = `import os
def t(f):
  try: return f()
  except OSError as e: return e.strerror
def w(p):
  with open(p,'w') as f: return f.write('py')
print(t(lambda: open('mine').read()), t(lambda: open('alice').read()), t(lambda: open('root').read()), sep='|')
print(t(lambda: w('mine')), t(lambda: w('alice')), t(lambda: w('root')), t(lambda: os.chmod('root',0o640)), sep='|')
os.rename('mine','moved'); os.symlink('moved','mine'); print(open('mine').read(), os.readlink('mine')); os.unlink('mine'); os.rename('moved','mine')`;
const PYTHON_SAYS = [
  'new',
  '|Permission denied|root\n2|Permission denied|Permission denied|Operation not permitted\npy moved\n',
].join('\n');
const SCRIPT = `export default async (ctx) => {
  const said = [];
  const t = async (f) => {
    try { const r = await f(); said.push(r instanceof Uint8Array ? new TextDecoder().decode(r) : 'ok'); }
    catch (err) { said.push(err.code); }
  };
  for (const fs of [ctx.fs, ctx.sync.fs]) {
    for (const name of ['mine', 'alice', 'root']) await t(() => fs.readFile(ctx.cwd + '/' + name));
    for (const name of ['mine', 'alice', 'root']) await t(() => fs.writeFile(ctx.cwd + '/' + name, 'js'));
    await t(() => fs.rename(ctx.cwd + '/mine', ctx.cwd + '/moved'));
    await t(() => fs.rename(ctx.cwd + '/moved', ctx.cwd + '/mine'));
  }
  await ctx.write(1, said.join(' '));
};`;
const code = (work) =>
  work.then(
    (value) => (value instanceof Uint8Array ? new TextDecoder().decode(value) : 'ok'),
    (err) => err.code
  );

async function booted(t, options) {
  const kernel = await createNodeKernel({ users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  for (const name of PACKAGES) {
    const base = fileURLToPath(
      new URL(`../../node_modules/@ai-ecoverse/${name}/`, import.meta.url)
    );
    for (const entry of await readdir(base, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = join(entry.parentPath, entry.name);
      const to = `/node_modules/@ai-ecoverse/${name}/${relative(base, file)}`;
      await kernel.writeFile(to, await readFile(file));
    }
  }
  const command = {
    name: 'ordinary',
    slicc: { commands: { ordinary: { abi: 'js', module: 'm.mjs' } } },
  };
  await kernel.writeFile('/node_modules/ordinary/package.json', JSON.stringify(command));
  await kernel.writeFile('/node_modules/ordinary/m.mjs', SCRIPT);
  for (const name of ['cone', 'alice']) await kernel.users.add({ name });
  await kernel.run(['mkdir', '-p', '/srv/w', '/mnt/m'], { cwd: '/' });
  await kernel.mount({ type: 'tmpfs', source: 'none', target: '/mnt/m' });
  const made = await kernel.run(['bash', '-c', SETUP], { cwd: '/' });
  assert.equal(made.stderr, '');
  return kernel;
}

for (const [mode, options] of MODES)
  test(`a change checks the rights of the file it acts on, ${mode}`, {
    timeout: 180_000,
    skip: options.blocking && !JSPI ? 'JSPI unavailable' : false,
  }, async (t) => {
    const kernel = await booted(t, options);
    for (const limits of [{}, { folders: FOLDERS }]) {
      const client = await attachKernel(await kernel.connect({ user: 'cone', ...limits }));
      const { fs } = client;
      for (const cwd of ['/srv/w', '/mnt/m']) {
        await fs.writeFile(`${cwd}/mine`, 'mine');
        assert.equal(await code(fs.readFile(`${cwd}/mine`)), 'mine');
        assert.equal(await code(fs.readFile(`${cwd}/root`)), 'root');
        assert.equal(await code(fs.readFile(`${cwd}/alice`)), 'EACCES');
        for (const name of ['alice', 'root'])
          assert.equal(await code(fs.writeFile(`${cwd}/${name}`, 'x')), 'EACCES');
        const there = ['mine', 'alice', 'none', 'shut', 'shut/in', 'mine/in'];
        const exists = await Promise.all(there.map((name) => fs.exists(`${cwd}/${name}`)));
        assert.deepEqual(exists, [true, true, false, true, false, false]);
        await fs.rename(`${cwd}/mine`, `${cwd}/moved`);
        await fs.symlink('moved', `${cwd}/mine`);
        assert.equal(await code(fs.readFile(`${cwd}/mine`)), 'mine');
        await fs.rm(`${cwd}/mine`);
        await fs.rename(`${cwd}/moved`, `${cwd}/mine`);

        const shell = await client.run(['bash', '-c', `exec 2>&1; ${SHELL}`], { cwd });
        const lines = shell.stdout.trim().split('\n');
        assert.equal(lines.length, SHELL_SAYS.length, shell.stdout);
        for (const [i, says] of SHELL_SAYS.entries()) assert.match(lines[i], says);

        const python = await client.run(['python3', '-c', PYTHON], { cwd });
        assert.equal(python.stdout, PYTHON_SAYS, python.stderr);

        if (options.blocking) continue;
        const js = await client.run(['ordinary'], { cwd });
        const after = 'ok EACCES EACCES ok ok';
        assert.equal(js.stdout, `py EACCES root ${after} js EACCES root ${after}`, js.stderr);
      }
    }
    for (const at of ['/srv/w', '/mnt/m']) {
      const kept = await kernel.run(['bash', '-c', 'cat alice root; stat -c " %U %a" alice root'], {
        cwd: at,
      });
      assert.equal(kept.stdout, 'aliceroot alice 600\n root 644\n');
    }
  });
