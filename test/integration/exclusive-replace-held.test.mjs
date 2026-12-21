import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const fixtures = new URL('./fixtures/', import.meta.url);
const COPIED = 'COPIED-BYTES';
const MADE = 'NEWFILE-SH';

const HOLDER = `export default async function main(ctx) {
  const [, path, dir, mode] = ctx.argv;
  const enc = (s) => new TextEncoder().encode(s);
  const wait = async (name) => {
    while (!(await ctx.fs.exists(dir + '/' + name))) await new Promise((r) => setTimeout(r, 5));
  };
  const tried = async (op) => {
    try {
      return (await op()) ?? 'ok';
    } catch (err) {
      return String(err?.code ?? err);
    }
  };
  const f = await ctx.open(path, { read: true, write: true });
  await f.write(0, enc('HELD-1'));
  await f.sync();
  await ctx.fs.writeFile(dir + '/opened', '');
  if (mode === 'dirty') {
    await wait('removed');
    await f.write(0, enc('HELD-3'));
    await ctx.fs.writeFile(dir + '/dirtied', '');
  }
  await wait('made');
  const w = mode === 'dirty' ? 'none' : await tried(async () => void (await f.write(6, enc('H2')), await f.sync()));
  await ctx.fs.writeFile(dir + '/wrote', '');
  await wait('go');
  const r = await tried(async () => new TextDecoder().decode(await f.read(0, 64)));
  const c = await tried(() => f.close());
  await ctx.fs.writeFile(dir + '/closed', 'write=' + w + ' read=' + r + ' close=' + c);
}
`;

const PYTHON = (dir) =>
  [
    'import os, time',
    `d = '${dir}'`,
    "fd = os.open(d + '/real/k', os.O_RDWR)",
    "os.write(fd, b'HELD-1')",
    'os.fsync(fd)',
    "open(d + '/opened', 'w').close()",
    'def wait(name):',
    '    while not os.path.exists(d + "/" + name): time.sleep(0.005)',
    'def tried(op):',
    '    try:',
    '        return op()',
    '    except OSError as e:',
    "        return 'errno%d' % e.errno",
    "wait('made')",
    "w = tried(lambda: (os.pwrite(fd, b'H2', 6), os.fsync(fd)) and 'ok')",
    "open(d + '/wrote', 'w').close()",
    "wait('go')",
    'r = tried(lambda: os.pread(fd, 64, 0).decode())',
    "c = tried(lambda: os.close(fd) or 'ok')",
    "open(d + '/closed', 'w').write('write=%s read=%s close=%s' % (w, r, c))",
  ].join('\n');

const BASH = (dir) =>
  `exec 3<>${dir}/real/k; printf HELD-1 >&3; : > ${dir}/opened; until [ -e ${dir}/made ]; do :; done; printf H2 >&3 2>/dev/null; w=$?; : > ${dir}/wrote; until [ -e ${dir}/go ]; do :; done; exec 3>&-; printf write=$w > ${dir}/closed`;

async function install(kernel, name, skip) {
  const base = new URL(`${name}/`, modules);
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    const rel = relative(fileURLToPath(base), file);
    if (skip?.test(rel)) continue;
    await kernel.writeFile(`/node_modules/@ai-ecoverse/${name}/${rel}`, await readFile(file));
  }
}

async function booted(t, options, python) {
  const root = memoryRoot();
  const kernel = await createNodeKernel({ root, users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  if (python) await install(kernel, 'wasix-python', /^lib\/libpython[^/]*\.a$/);
  for (const file of [
    'package.json',
    'bin/copytest.wasm',
    'bin/copyhost.wasm',
    'host/copy-host.mjs',
  ])
    await kernel.writeFile(
      `/node_modules/copytest/${file}`,
      await readFile(new URL(`copytest/${file}`, fixtures))
    );
  await kernel.writeFile(
    '/node_modules/holder/package.json',
    JSON.stringify({
      name: 'holder',
      slicc: { commands: { holder: { abi: 'js', module: 'main.mjs' } } },
    })
  );
  await kernel.writeFile('/node_modules/holder/main.mjs', HOLDER);
  return { root, kernel, bash: (s) => kernel.run(['bash', '-c', s], { cwd: '/' }) };
}

async function dirOf(root, path) {
  let at = root;
  for (const part of path.split('/').filter(Boolean)) at = await at.getDirectoryHandle(part);
  return at;
}

async function stored(root, path) {
  const name = path.slice(path.lastIndexOf('/') + 1);
  try {
    const dir = await dirOf(root, path.slice(0, path.lastIndexOf('/')));
    return await (await (await dir.getFileHandle(name)).getFile()).text();
  } catch (err) {
    return err?.name === 'NotFoundError' ? 'absent' : String(err);
  }
}

async function until(root, path) {
  for (let i = 0; i < 24000; i++) {
    if ((await stored(root, path)) !== 'absent') return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`${path} never appeared`);
}

const make = {
  path_copy_file: (to) => ['copytest', 'copy', '/SRC', to, '644', '1'],
  'ctx.fs.copyFile': (to) => ['copyhost', 'copy', '/SRC', to, '644', '1'],
  'set -C': (to) => ['bash', '-c', `set -C; printf ${MADE} > ${to} && echo "create ${to}: ok"`],
};

async function row(k, n, { holder, removal, creator, through, name = 'k', mode = 'clean' }) {
  const dir = `/home/r${n}`;
  const setup = await k.bash(
    `mkdir -p ${dir}/real && ln -s ${dir}/real ${dir}/alias && printf ${COPIED} > ${dir}/src && printf ORIGINAL > ${dir}/real/k`
  );
  assert.equal(setup.status, 0, setup.stderr);
  const held =
    holder === 'python'
      ? k.kernel.run(['python3', '-c', PYTHON(dir)], { cwd: '/' })
      : holder === 'bash'
        ? k.bash(BASH(dir))
        : k.kernel.run(['holder', `${dir}/real/k`, dir, mode], { cwd: '/' });
  await until(k.root, `${dir}/opened`);
  if (removal === 'outside') await (await dirOf(k.root, `${dir}/real`)).removeEntry('k');
  if (removal === 'guest') assert.equal((await k.bash(`rm ${dir}/real/k`)).status, 0);
  if (removal === 'moved') assert.equal((await k.bash(`mv ${dir}/real/k ${dir}/real/m`)).status, 0);
  if (mode === 'dirty') {
    await k.kernel.writeFile(`${dir}/removed`, '');
    await until(k.root, `${dir}/dirtied`);
  }
  const to = `${dir}/${through === 'alias' ? 'alias' : 'real'}/${name}`;
  const argv = make[creator](to).map((a) => (a === '/SRC' ? `${dir}/src` : a));
  const made = await k.kernel.run(argv, { cwd: '/' });
  const said = `${made.stdout}${made.stderr}`;
  const created = /: ok$/m.test(said)
    ? 'made'
    : /File exists|cannot overwrite existing file/.test(said)
      ? 'File exists'
      : said.trim();
  const at = `${dir}/real/${name}`;
  const afterCreate = await stored(k.root, at);
  await k.kernel.writeFile(`${dir}/made`, '');
  await until(k.root, `${dir}/wrote`);
  const afterWrite = await stored(k.root, at);
  await k.kernel.writeFile(`${dir}/go`, '');
  const h = await held;
  assert.equal(h.status, 0, h.stderr);
  return {
    created,
    afterCreate,
    afterWrite,
    afterClose: await stored(k.root, at),
    old: await stored(k.root, `${dir}/closed`),
    k: name === 'k' ? undefined : await stored(k.root, `${dir}/real/k`),
    m: removal === 'moved' ? await stored(k.root, `${dir}/real/m`) : undefined,
  };
}

const seen = {
  js: {
    live: 'write=ok read=HELD-1H2 close=ok',
    retired: 'write=ESTALE read=HELD-1H2 close=ESTALE',
  },
  bash: { live: 'write=0', retired: 'write=1' },
  python: {
    live: 'write=ok read=HELD-1H2 close=ok',
    retired: 'write=errno72 read=errno72 close=ok',
  },
};

const RUNTIMES = [
  ['Emscripten glue', {}],
  ['Emscripten kernel', { emscripten: 'kernel' }],
  ['JSPI', { emscripten: 'kernel', blocking: 'async' }],
];

const HOLDERS = [
  ['a JS program', 'js'],
  ['bash', 'bash'],
  ['a WASI program', 'python'],
];

for (const [runtime, options] of RUNTIMES)
  for (const [who, holder] of HOLDERS) {
    if (runtime === 'JSPI' && holder === 'js') continue;
    test(`${runtime}: when the page removes a file ${who} holds open and this kernel then creates that name exclusively, the new file keeps its bytes through the old descriptor's writes and close, and the old descriptor never reaches it; with no removal, a guest rm or a guest rename nothing changes (#2675)`, {
      timeout: 600_000,
    }, async (t) => {
      const k = await booted(t, options, holder === 'python');
      const creators = Object.keys(make).filter(
        (c) => !(runtime === 'JSPI' && c === 'ctx.fs.copyFile')
      );
      const rows = [
        { removal: 'none', creator: 'path_copy_file', through: 'alias' },
        { removal: 'none', creator: 'set -C', through: 'real' },
        { removal: 'guest', creator: 'path_copy_file', through: 'alias' },
        { removal: 'moved', creator: 'set -C', through: 'alias' },
        ...creators.flatMap((creator) =>
          ['real', 'alias'].map((through) => ({ removal: 'outside', creator, through }))
        ),
      ];
      const got = [];
      const want = [];
      for (const [i, r] of rows.entries()) {
        const label = `${r.removal} ${r.creator} ${r.through}`;
        const out = await row(k, i, { holder, ...r });
        got.push({ label, ...out });
        const replacement = r.creator === 'set -C' ? MADE : COPIED;
        if (r.removal === 'none')
          want.push({
            label,
            created: 'File exists',
            afterCreate: 'HELD-1AL',
            afterWrite: 'HELD-1H2',
            afterClose: 'HELD-1H2',
            old: seen[holder].live,
            k: undefined,
            m: undefined,
          });
        else
          want.push({
            label,
            created: 'made',
            afterCreate: replacement,
            afterWrite: replacement,
            afterClose: replacement,
            old: seen[holder][r.removal === 'outside' ? 'retired' : 'live'],
            k: undefined,
            m: r.removal === 'moved' ? 'HELD-1H2' : undefined,
          });
      }
      assert.deepEqual(got, want);
    });
  }

test("an exclusive creation of another name leaves a held file whose name the page removed as it was, and on the memory root an exclusive copy onto that name while the holder has unwritten bytes makes the new file, which keeps its bytes while the holder's write-back fails with ESTALE, directly or through a symlinked parent, by path_copy_file, ctx.fs.copyFile and set -C (#2675)", {
  timeout: 600_000,
}, async (t) => {
  const k = await booted(t, {}, true);
  const rows = [
    {
      holder: 'python',
      removal: 'outside',
      creator: 'path_copy_file',
      through: 'real',
      name: 'other',
    },
    { holder: 'js', removal: 'outside', creator: 'set -C', through: 'alias', name: 'other' },
    ...Object.keys(make).flatMap((creator) =>
      ['real', 'alias'].map((through) => ({
        holder: 'js',
        removal: 'outside',
        creator,
        through,
        mode: 'dirty',
      }))
    ),
  ];
  const got = [];
  for (const [i, r] of rows.entries()) {
    const out = await row(k, i, r);
    got.push({
      label: `${r.holder} ${r.mode ?? 'clean'} ${r.creator} ${r.through} ${r.name ?? 'k'}`,
      ...out,
    });
  }
  console.log(JSON.stringify(got, null, 1));
  const [python, js, ...dirty] = got;
  assert.equal(python.created, 'made');
  assert.equal(python.afterClose, COPIED);
  assert.equal(python.k, 'absent');
  assert.match(python.old, /^write=errno72 /);
  assert.equal(js.created, 'made');
  assert.equal(js.afterClose, MADE);
  for (const d of dirty) {
    const made = d.label.includes('set -C') ? MADE : COPIED;
    assert.deepEqual(
      [d.created, d.afterCreate, d.afterWrite, d.afterClose, d.old],
      ['made', made, made, made, 'write=none read=HELD-3AL close=ESTALE'],
      d.label
    );
  }
});
