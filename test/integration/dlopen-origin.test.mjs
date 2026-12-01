import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const fixture = new URL('fixtures/dlfork/', import.meta.url);

async function install(kernel, name) {
  const base = new URL(`${name}/`, modules);
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(
      `/node_modules/@ai-ecoverse/${name}/${relative(fileURLToPath(base), file)}`,
      await readFile(file)
    );
  }
}

const uleb = (n) => {
  const out = [];
  do {
    let b = n & 0x7f;
    n = Math.floor(n / 128);
    if (n) b |= 0x80;
    out.push(b);
  } while (n);
  return out;
};

const encoded = (s) => {
  const bytes = [...new TextEncoder().encode(s)];
  return [...uleb(bytes.length), ...bytes];
};

const subsection = (kind, strings) => {
  const body = [...uleb(strings.length), ...strings.flatMap(encoded)];
  return [kind, ...uleb(body.length), ...body];
};

function readUleb(bytes, at) {
  let value = 0;
  let shift = 0;
  for (;;) {
    const b = bytes[at++];
    value += (b & 0x7f) * 2 ** shift;
    if (!(b & 0x80)) return [value, at];
    shift += 7;
  }
}

function withDylink(bytes, needed, runpath) {
  const [size, start] = readUleb(bytes, 9);
  const [length, at] = readUleb(bytes, start);
  assert.equal(bytes[8], 0);
  assert.equal(new TextDecoder().decode(bytes.subarray(at, at + length)), 'dylink.0');
  const payload = [
    ...bytes.subarray(start, start + size),
    ...subsection(2, needed),
    ...(runpath.length > 0 ? subsection(5, runpath) : []),
  ];
  return new Uint8Array([
    ...bytes.subarray(0, 8),
    0,
    ...uleb(payload.length),
    ...payload,
    ...bytes.subarray(start + size),
  ]);
}

test('WASIX uses dynamic string tokens in main and side dependencies, runpaths, dlopen names and the library path', async (t) => {
  const kernel = await createNodeKernel({ users: 'off' });
  t.after(() => kernel.terminate());
  const base = '/node_modules/dst/bin';
  const main = await readFile(new URL('bin/dlfork.wasm', fixture));
  const side = await readFile(new URL('lib/libdlside.so', fixture));
  await kernel.writeFile(
    '/node_modules/dst/package.json',
    JSON.stringify({
      slicc: {
        abi: 'wasi',
        commands: { dst: { wasm: 'bin/run.wasm' }, needed: { wasm: 'bin/needed.wasm' } },
      },
    })
  );
  await kernel.writeFile(`${base}/run.wasm`, withDylink(main, [], ['${ORIGIN}/$LIB/$PLATFORM']));
  await kernel.writeFile(`${base}/needed.wasm`, withDylink(main, ['$ORIGIN/boot.so'], []));
  await kernel.writeFile(`${base}/boot.so`, side);
  await kernel.writeFile(
    `${base}/lib/wasm32/run.so`,
    withDylink(side, ['${ORIGIN}/nested/$LIB/dep.so'], [])
  );
  await kernel.writeFile(`${base}/lib/wasm32/nested/lib/dep.so`, side);
  await kernel.writeFile(`${base}/env/lib/wasm32/env.so`, side);
  const lines = [];
  for (const [cmd, name] of [
    ['dst', 'run.so'],
    ['dst', '${ORIGIN}/boot.so'],
    ['dst', 'env.so'],
    ['needed', '$ORIGIN/needed.wasm'],
  ]) {
    const r = await kernel.run([cmd, name], {
      cwd: '/tmp',
      env: { LD_LIBRARY_PATH: '/absent:$ORIGIN/env/${LIB}/${PLATFORM}' },
    });
    lines.push([r.status, r.stdout.split('\n')[0]]);
  }
  assert.deepEqual(
    lines,
    Array.from({ length: 4 }, () => [0, 'parent: add=47 count=42 inits=1'])
  );
});

test('an ordinary WASIX launch searches an environment-only directory; sudo-pinned and unequal-ID launches do not', {
  timeout: 180_000,
}, async (t) => {
  const kernel = await createNodeKernel({ users: 'enforce' });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasm-coreutils');
  await install(kernel, 'wasix-python');
  await kernel.users.add({ name: 'cone' });
  const folder = '/opt/dst-test';
  const lib = 'only-in-env.so';
  await kernel.writeFile(`${folder}/${lib}`, await readFile(new URL('lib/libdlside.so', fixture)));
  const env = { LD_LIBRARY_PATH: folder };
  await kernel.writeFile(
    '/node_modules/probe/package.json',
    JSON.stringify({
      slicc: { abi: 'wasi', commands: { dlprobe: { wasm: 'bin/run.wasm', env } } },
    })
  );
  await kernel.writeFile(
    '/node_modules/probe/bin/run.wasm',
    await readFile(new URL('bin/dlfork.wasm', fixture))
  );
  await kernel.writeFile(
    '/etc/sudoers.d/dlprobe',
    'NOPASSWD cone (cone) Cmnd /usr/bin/dlprobe only-in-env.so\n'
  );
  assert.equal((await kernel.run(['chmod', '440', '/etc/sudoers.d/dlprobe'])).status, 0);
  const as = { user: 'cone', cwd: '/home/cone', env };
  const normal = await kernel.run(['dlprobe', lib], as);
  assert.equal(normal.status, 0, normal.stderr + normal.stdout);
  assert.match(normal.stdout, /^parent: add=47/);
  const missing = `dlopen: ${lib}: cannot open shared object file: No such file or directory\n`;
  const sudo = await kernel.run(['sudo', '-n', '-u', 'cone', '/usr/bin/dlprobe', lib], as);
  assert.deepEqual([sudo.status, sudo.stdout], [1, missing], sudo.stderr);
  const script = [
    'import os',
    "uid = os.stat('/home/cone').st_uid",
    'os.setresuid(0, uid, uid)',
    `os.execve('/usr/bin/dlprobe', ['dlprobe','${lib}'], dict(os.environ))`,
  ].join('\n');
  const different = await kernel.run(['python3', '-c', script], { cwd: '/', env });
  assert.deepEqual([different.status, different.stdout], [1, missing], different.stderr);
});

for (const users of ['off', 'enforce']) {
  test(`a WASIX side module reached through a symlink in another directory finds its needed libraries from the directory of the link, as $ORIGIN and as the first search entry, $ORIGIN keeps the spelling the library was found by, and a $& in it stays literal, with users ${users} (#1999)`, {
    timeout: 180_000,
  }, async (t) => {
    const kernel = await createNodeKernel({ users });
    t.after(() => kernel.terminate());
    for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
    for (const file of ['package.json', 'bin/dlfork.wasm']) {
      await kernel.writeFile(
        `/node_modules/dlfork/${file}`,
        await readFile(new URL(file, fixture))
      );
    }
    const side = await readFile(new URL('lib/libdlside.so', fixture));
    await kernel.writeFile('/tmp/side.so', side);
    await kernel.writeFile('/tmp/up.so', withDylink(side, ['libup.so'], ['$ORIGIN/../share']));
    await kernel.writeFile('/tmp/next.so', withDylink(side, ['libnext.so'], []));
    await kernel.writeFile('/tmp/dot.so', withDylink(side, ['libdotdep.so'], ['${ORIGIN}.deps']));
    await kernel.writeFile('/tmp/amp.so', withDylink(side, ['libampdep.so'], ['$ORIGIN/deps']));
    const as = users === 'off' ? {} : { user: 'cone' };
    if (users === 'off') await kernel.run(['mkdir', '-p', '/home/cone'], { cwd: '/' });
    else await kernel.users.add({ name: 'cone' });
    const setup = [
      'mkdir -p app/lib app/share pkgs/x pkgs/share && cd pkgs/x',
      'cp /tmp/up.so libtop.so && cp /tmp/next.so libnear.so && cd ../..',
      'cp /tmp/side.so app/share/libup.so && cp /tmp/side.so app/lib/libnext.so',
      'ln -s ../../pkgs/x/libtop.so app/lib/libtop.so',
      'ln -s ../../pkgs/x/libnear.so app/lib/libnear.so',
      'mkdir -p store/lib alias.deps && ln -s store/lib alias && cp /tmp/dot.so store/lib/libdot.so',
      'cp /tmp/side.so alias.deps/libdotdep.so',
      "mkdir -p 'amp$&/deps' && cp /tmp/amp.so 'amp$&/libamp.so'",
      "cp /tmp/side.so 'amp$&/deps/libampdep.so'",
    ].join(' && ');
    const cwd = '/home/cone';
    const made = await kernel.run(['bash', '-c', setup], { cwd, ...as });
    assert.equal(made.status, 0, made.stderr);
    const names = ['app/lib/libtop.so', 'app/lib/libnear.so', 'alias/libdot.so', 'amp$&/libamp.so'];
    const lines = [];
    for (const name of names) {
      const r = await kernel.run(['dlfork', `${cwd}/${name}`], { cwd, ...as });
      lines.push(`${name}: ${r.stdout.split('\n')[0]}`);
    }
    assert.deepEqual(
      lines,
      names.map((name) => `${name}: parent: add=47 count=42 inits=1`)
    );
  });
}
