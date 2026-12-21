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
const TAG = 'w2675';

const HOLDER = `export default async function main(ctx) {
  const [, D, mode] = ctx.argv;
  const enc = (s) => new TextEncoder().encode(s);
  const wait = async (name) => {
    while (!(await ctx.fs.exists(D + '/' + name))) await new Promise((r) => setTimeout(r, 5));
  };
  const tried = async (op) => {
    try {
      return (await op()) ?? 'ok';
    } catch (err) {
      return String(err?.code ?? err);
    }
  };
  const f = await ctx.open(D + '/real/k', { read: true, write: true });
  await f.write(0, enc('HELD-1'));
  await f.sync();
  await ctx.fs.writeFile(D + '/opened', '');
  if (mode === 'dirty') {
    await wait('removed');
    await f.write(0, enc('HELD-3'));
    await ctx.fs.writeFile(D + '/dirtied', '');
  }
  await wait('go');
  const w = mode === 'dirty' ? 'none' : await tried(async () => void (await f.write(0, enc('LATE')), await f.sync()));
  const r = await tried(async () => new TextDecoder().decode(await f.read(0, 64)));
  const c = await tried(() => f.close());
  await ctx.fs.writeFile(D + '/wrote', mode === 'dirty' ? 'write=none close=' + c : 'write=' + w + ' read=' + r + ' close=' + c);
}
`;

const PYTHON = (D) =>
  [
    'import os, time',
    `D = '${D}'`,
    "fd = os.open(D + '/real/k', os.O_RDWR)",
    "os.write(fd, b'HELD-1')",
    'os.fsync(fd)',
    "open(D + '/opened', 'w').close()",
    'while not os.path.exists(D + "/go"): time.sleep(0.005)',
    'def tried(op):',
    '    try:',
    '        return op()',
    '    except OSError as e:',
    "        return 'errno%d' % e.errno",
    "w = tried(lambda: (os.pwrite(fd, b'LATE', 0), os.fsync(fd)) and 'ok')",
    "c = tried(lambda: os.close(fd) or 'ok')",
    "open(D + '/wrote', 'w').write('write=%s close=%s' % (w, c))",
  ].join('\n');

const BASH = (D) =>
  `exec 3<>${D}/real/k; printf HELD-1 >&3; : > ${D}/opened; until [ -e ${D}/go ]; do :; done; printf LATE >&3 2>/dev/null; w=$?; exec 3>&-; printf "write=rc$w" > ${D}/wrote`;

const READER = (D) =>
  `exec 4<${D}/real/k; : > ${D}/reading; until [ -e ${D}/wrote ]; do :; done; printf "%s" "$(cat <&4)" > ${D}/seen; exec 4<&-`;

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

async function booted(t, python) {
  const root = memoryRoot();
  const kernel = await createNodeKernel({
    root,
    users: 'enforce',
    protect: { paths: ['/prot2675'], writers: [TAG] },
  });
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
  return { root, kernel, n: 0 };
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

const creators = {
  copy: (D, to) => ['copytest', 'copy', `${D}/src`, to, '644', '1'],
  host: (D, to) => ['copyhost', 'copy', `${D}/src`, to, '644', '1'],
  excl: (_D, to) => ['bash', '-c', `set -C; printf ${MADE} > ${to} && echo "create ${to}: ok"`],
};

const steps = {
  rm: (D) => `rm ${D}/real/k`,
  mv: (D) => `mv ${D}/real/k ${D}/real/m`,
  over: (D) => `printf OTHER > ${D}/real/o && mv ${D}/real/o ${D}/real/k`,
};

async function row(k, r) {
  const D = `/home/x${k.n++}`;
  const run = (argv, tag) => k.kernel.run(argv, { cwd: '/', ...(tag ? { tag } : {}) });
  const bash = (s, tag) => run(['bash', '-c', s], tag);
  const setup = await bash(
    `mkdir -p ${D}/real && ln -s ${D}/real ${D}/alias && printf ${COPIED} > ${D}/src && printf ORIGINAL > ${D}/real/k`
  );
  assert.equal(setup.status, 0, setup.stderr);
  const held =
    r.holder === 'python'
      ? run(['python3', '-c', PYTHON(D)], r.holderTag)
      : r.holder === 'bash'
        ? bash(BASH(D), r.holderTag)
        : run(['holder', D, r.mode ?? 'clean'], r.holderTag);
  await until(k.root, `${D}/opened`);
  if (r.removal === 'outside') await (await dirOf(k.root, `${D}/real`)).removeEntry('k');
  if (r.mode === 'dirty') {
    await k.kernel.writeFile(`${D}/removed`, '');
    await until(k.root, `${D}/dirtied`);
  }
  const name = r.name ?? 'k';
  const to = `${D}/${r.through ?? 'alias'}/${name}`;
  const made = await run(creators[r.creator](D, to), r.creatorTag);
  const said = `${made.stdout}${made.stderr}`;
  const out = {
    created: /: ok$/m.test(said)
      ? 'made'
      : /File exists|cannot overwrite existing file/.test(said)
        ? 'File exists'
        : said.trim(),
    afterCreate: await stored(k.root, `${D}/real/${name}`),
  };
  const reading = r.step !== undefined;
  const reader = reading ? bash(READER(D)) : undefined;
  if (reading) {
    await until(k.root, `${D}/reading`);
    const step = await bash(steps[r.step](D));
    assert.equal(step.status, 0, step.stderr);
  }
  await k.kernel.writeFile(`${D}/go`, '');
  const h = await held;
  assert.equal(h.status, 0, h.stderr);
  if (reader) {
    const done = await reader;
    assert.equal(done.status, 0, done.stderr);
  }
  out.old = await stored(k.root, `${D}/wrote`);
  if (reading) out.replacement = await stored(k.root, `${D}/seen`);
  out.atK = await stored(k.root, `${D}/real/k`);
  if (r.step === 'mv') out.atM = await stored(k.root, `${D}/real/m`);
  if (name !== 'k') out.atName = await stored(k.root, `${D}/real/${name}`);
  return out;
}

const JS_OWN = 'write=ok read=LATE-1AL close=ok';
const JS_STALE = 'write=ESTALE read=LATE-1AL close=ESTALE';
const STACKS = [
  ['ordinary', 'ordinary', undefined, undefined],
  ['ordinary', 'writer-tagged', undefined, TAG],
  ['writer-tagged', 'ordinary', TAG, undefined],
  ['writer-tagged', 'writer-tagged', TAG, TAG],
];

test("a JS program holding a file the page removed never writes into the file another process then creates at that name exclusively, whether either is a protect writer or not: the old descriptor's writes, sync and close fail with ESTALE, and the new file keeps its bytes through them and the new name being removed, read through a descriptor on the new file; without the removal the create fails and both see one file (#2675)", {
  timeout: 600_000,
}, async (t) => {
  const k = await booted(t, false);
  const got = [];
  const want = [];
  for (const [holderStack, creatorStack, holderTag, creatorTag] of STACKS) {
    for (const creator of ['copy', 'excl']) {
      const label = `${holderStack} holder, ${creatorStack} ${creator}`;
      const through = creator === 'excl' ? 'real' : 'alias';
      const replacement = creator === 'excl' ? MADE : COPIED;
      got.push({
        label,
        ...(await row(k, {
          holder: 'js',
          holderTag,
          creatorTag,
          creator,
          through,
          removal: 'outside',
          step: 'rm',
        })),
      });
      want.push({
        label,
        created: 'made',
        afterCreate: replacement,
        old: JS_STALE,
        replacement,
        atK: 'absent',
      });
    }
    const label = `${holderStack} holder, ${creatorStack} copy, no removal`;
    got.push({
      label,
      ...(await row(k, { holder: 'js', holderTag, creatorTag, creator: 'copy', step: 'rm' })),
    });
    want.push({
      label,
      created: 'File exists',
      afterCreate: 'HELD-1AL',
      old: JS_OWN,
      replacement: 'LATE-1AL',
      atK: 'absent',
    });
  }
  console.log(JSON.stringify(got));
  assert.deepEqual(got, want);
});

test("an exclusive copy or set -C onto a name whose removed file a JS program in the other process stack holds with unwritten bytes makes the new file, which keeps its bytes while the program's write-back fails with ESTALE, and an exclusive copy of an unrelated name leaves that program and its file alone (#2675)", {
  timeout: 600_000,
}, async (t) => {
  const k = await booted(t, false);
  for (const [holderTag, creatorTag] of [
    [TAG, undefined],
    [undefined, TAG],
  ]) {
    for (const creator of ['copy', 'host', 'excl']) {
      const label = `${holderTag ?? 'ordinary'} holder, ${creatorTag ?? 'ordinary'} ${creator}`;
      const out = await row(k, {
        holder: 'js',
        holderTag,
        creatorTag,
        creator,
        through: creator === 'excl' ? 'real' : 'alias',
        removal: 'outside',
        mode: 'dirty',
      });
      const made = creator === 'excl' ? MADE : COPIED;
      assert.deepEqual(
        [out.created, out.afterCreate, out.old, out.atK],
        ['made', made, 'write=none close=ESTALE', made],
        label
      );
    }
    const unrelated = await row(k, {
      holder: 'js',
      holderTag,
      creatorTag,
      creator: 'copy',
      name: 'u',
    });
    assert.deepEqual(unrelated, {
      created: 'made',
      afterCreate: COPIED,
      old: JS_OWN,
      atK: 'LATE-1AL',
      atName: COPIED,
    });
  }
});

const RETIRED = { bash: 'write=rc1', python: 'write=errno72 close=ok' };
const UNLINKED = { bash: 'write=rc0', python: 'write=errno72 close=errno72' };
const LIVE = { bash: 'write=rc0', python: 'write=ok close=ok' };
const SHARED = { bash: 'HELD-1LATE', python: 'LATE-1AL' };

for (const [who, holder] of [
  ['bash', 'bash'],
  ['a WASI program', 'python'],
]) {
  test(`after an exclusive copy or set -C makes a name again that the page removed while ${who} held it, a later rm, mv or rename over the new file does not hand the old descriptor to the new file: the new file keeps its bytes, read through a descriptor on it; an ordinary rm or mv of a held file, a failed create and an unrelated name keep the descriptor working (#2675)`, {
    timeout: 600_000,
  }, async (t) => {
    const k = await booted(t, holder === 'python');
    const got = [];
    const want = [];
    for (const creator of ['copy', 'excl']) {
      const through = creator === 'excl' ? 'real' : 'alias';
      const replacement = creator === 'excl' ? MADE : COPIED;
      for (const step of ['rm', 'mv', 'over']) {
        const label = `${creator} then ${step}`;
        got.push({
          label,
          ...(await row(k, { holder, creator, through, removal: 'outside', step })),
        });
        want.push({
          label,
          created: 'made',
          afterCreate: replacement,
          old: step === 'mv' ? RETIRED[holder] : UNLINKED[holder],
          replacement,
          atK: step === 'over' ? 'OTHER' : 'absent',
          ...(step === 'mv' ? { atM: replacement } : {}),
        });
      }
    }
    for (const step of ['rm', 'mv']) {
      const label = `no removal, failed copy, then ${step}`;
      got.push({ label, ...(await row(k, { holder, creator: 'copy', step })) });
      want.push({
        label,
        created: 'File exists',
        afterCreate: 'HELD-1AL',
        old: LIVE[holder],
        replacement: SHARED[holder],
        atK: 'absent',
        ...(step === 'mv' ? { atM: SHARED[holder] } : {}),
      });
    }
    const label = 'unrelated name';
    got.push({ label, ...(await row(k, { holder, creator: 'copy', name: 'u' })) });
    want.push({
      label,
      created: 'made',
      afterCreate: COPIED,
      old: LIVE[holder],
      atK: SHARED[holder],
      atName: COPIED,
    });
    console.log(JSON.stringify(got));
    assert.deepEqual(got, want);
  });
}
