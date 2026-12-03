import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import wabtInit from 'wabt';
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

function withSubsections(bytes, extra) {
  const [size, start] = readUleb(bytes, 9);
  const [length, at] = readUleb(bytes, start);
  assert.equal(bytes[8], 0);
  assert.equal(new TextDecoder().decode(bytes.subarray(at, at + length)), 'dylink.0');
  const added = Uint8Array.from(extra);
  const head = Uint8Array.from([...bytes.subarray(0, 8), 0, ...uleb(size + added.length)]);
  const rest = bytes.subarray(start + size);
  const out = new Uint8Array(head.length + size + added.length + rest.length);
  out.set(head);
  out.set(bytes.subarray(start, start + size), head.length);
  out.set(added, head.length + size);
  out.set(rest, head.length + size + added.length);
  return out;
}

const withDylink = (bytes, needed, runpath) =>
  withSubsections(bytes, [
    ...subsection(2, needed),
    ...(runpath.length > 0 ? subsection(5, runpath) : []),
  ]);

const raw = (kind, body) => [kind, ...uleb(body.length), ...body];

const probePackage = (commands) => JSON.stringify({ slicc: { abi: 'wasi', commands } });

async function linkedWat(wabt, name, wat) {
  const compiled = wabt.parseWat(name, wat);
  try {
    const { buffer } = compiled.toBinary({});
    const section = [...encoded('dylink.0'), 1, 4, 96, 0, 0, 0];
    return new Uint8Array([
      ...buffer.subarray(0, 8),
      0,
      ...uleb(section.length),
      ...section,
      ...buffer.subarray(8),
    ]);
  } finally {
    compiled.destroy();
  }
}

const dl =
  '(import "wasix_32v1" "dlopen" (func $open (param i32 i32 i32 i32 i32 i32 i32 i32) (result i32)))';
const mem = '(import "env" "memory" (memory 1)) (import "env" "__memory_base" (global $base i32))';
const openAt = (name) =>
  `(call $open (global.get $base) (i32.const ${name.length}) (i32.const 0) (i32.const 0) (i32.const 0) (i32.const 0) (i32.const 0) (i32.add (global.get $base) (i32.const 80)))`;

test('initial relocation binds a pointer in main to a needed object before its constructor runs', async (t) => {
  const k = await createNodeKernel({ users: 'off' });
  t.after(() => k.terminate());
  const base = new URL('fixtures/dst-reloc/', import.meta.url);
  await k.writeFile(
    '/node_modules/reloc/package.json',
    probePackage({ reloc: { wasm: 'main.wasm' } })
  );
  for (const file of ['main.wasm', 'libreloc.so'])
    await k.writeFile('/node_modules/reloc/' + file, await readFile(new URL(file, base)));
  const r = await k.run(['reloc'], { env: { LD_LIBRARY_PATH: '/node_modules/reloc' } });
  assert.equal(r.status, 0, r.stderr);
});

test('a constructor using main dlopen gets main origin, while a direct side import gets its own origin', async (t) => {
  const k = await createNodeKernel({ users: 'off' });
  t.after(() => k.terminate());
  const wabt = await wabtInit();
  const a = '$ORIGIN/side/a.so',
    b = '$ORIGIN/b.so',
    c = '$ORIGIN/main-only.so';
  const main = await linkedWat(
    wabt,
    'main',
    `(module ${mem} ${dl}
    (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
    (data (global.get $base) "${a}")
    (func (export "main_opens") (result i32)
      (call $open (i32.add (global.get $base) (i32.const 32)) (i32.const ${c.length}) (i32.const 0) (i32.const 0) (i32.const 0) (i32.const 0) (i32.const 0) (i32.add (global.get $base) (i32.const 84))))
    (data $c "${c}")
    (func (export "_start")
      (memory.init $c (i32.add (global.get $base) (i32.const 32)) (i32.const 0) (i32.const ${c.length}))
      (call $exit ${openAt(a)})))`
  );
  const side = await linkedWat(
    wabt,
    'side',
    `(module ${mem} ${dl}
    (data (global.get $base) "${b}")
    (func (export "__wasm_call_ctors") (if ${openAt(b)} (then unreachable))))`
  );
  const inner = await linkedWat(
    wabt,
    'inner',
    `(module (import "env" "main_opens" (func $main (result i32))) (func (export "__wasm_call_ctors") (if (call $main) (then unreachable))))`
  );
  await k.writeFile(
    '/node_modules/caller/package.json',
    probePackage({ caller: { wasm: 'run.wasm' } })
  );
  for (const [name, bytes] of [
    ['run.wasm', main],
    ['side/a.so', side],
    ['side/b.so', inner],
    ['main-only.so', await linkedWat(wabt, 'leaf', '(module)')],
  ])
    await k.writeFile('/node_modules/caller/' + name, bytes);
  const r = await k.run(['caller'], { cwd: '/tmp' });
  assert.equal(r.status, 0, r.stderr);
});

test('a dlopen basename remains literal and diagnostics retain the asked spelling', async (t) => {
  const k = await createNodeKernel({ users: 'off' });
  t.after(() => k.terminate());
  await k.writeFile(
    '/node_modules/literal/package.json',
    probePackage({ literal: { wasm: 'run.wasm' } })
  );
  await k.writeFile(
    '/node_modules/literal/run.wasm',
    await readFile(new URL('bin/dlfork.wasm', fixture))
  );
  const side = await readFile(new URL('lib/libdlside.so', fixture));
  const dir = '/opt/names';
  for (const name of ['$LIB', '${PLATFORM}', '$ORIGIN', '${LIB}suffix', '$PLATFORM_x']) {
    await k.writeFile(dir + '/' + name, side);
    const r = await k.run(['literal', name], {
      cwd: '/tmp',
      env: { LD_LIBRARY_PATH: '/absent;' + dir },
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  }
  for (const name of ['$ORIGIN/missing.so', '$LIB/lost.so', '${ORIGIN}suffix/not-here']) {
    const r = await k.run(['literal', name], { cwd: '/tmp' });
    assert.deepEqual(
      [r.status, r.stdout],
      [1, `dlopen: ${name}: cannot open shared object file: No such file or directory\n`]
    );
  }
});

test('a missing main NEEDED produces a loader diagnostic and status 127', async (t) => {
  const k = await createNodeKernel({ users: 'off' });
  t.after(() => k.terminate());
  await k.writeFile(
    '/node_modules/missing/package.json',
    probePackage({ missing: { wasm: 'run.wasm' } })
  );
  await k.writeFile(
    '/node_modules/missing/run.wasm',
    withDylink(await readFile(new URL('bin/dlfork.wasm', fixture)), ['not-installed.so'], [])
  );
  const r = await k.run(['missing']);
  assert.equal(r.status, 127);
  assert.match(
    r.stderr,
    /^[^\n]+: error while loading shared libraries: not-installed\.so: cannot open shared object file: No such file or directory\n$/
  );
  assert.equal(r.stdout, '');
});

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

test('secure libraries use the target owner, filter ORIGIN runpaths, and refuse tokenized NEEDED', {
  timeout: 180_000,
}, async (t) => {
  const k = await createNodeKernel({ users: 'enforce' });
  t.after(() => k.terminate());
  await install(k, 'wasm-coreutils');
  await k.users.add({ name: 'cone' });
  const base = '/node_modules/secure/bin';
  const main = await readFile(new URL('bin/dlfork.wasm', fixture));
  const side = await readFile(new URL('lib/libdlside.so', fixture));
  const own = '/home/cone/own.so';
  await k.writeFile(own, side);
  await k.writeFile(`/prefix${base}/lib/pick.so`, 'invalid origin position');
  await k.writeFile(`${base}tail/pick.so`, 'invalid origin suffix');
  const change = await k.run(['chown', 'cone', own]);
  assert.equal(change.status, 0, change.stderr);
  const paths = ['/prefix/$ORIGIN/lib', '${ORIGIN}tail', '$ORIGIN/owned', '$ORIGIN/trusted'];
  await k.writeFile(
    '/node_modules/secure/package.json',
    probePackage({ sprobe: { wasm: 'bin/run.wasm' }, sneeded: { wasm: 'bin/needed.wasm' } })
  );
  await k.writeFile(`${base}/run.wasm`, withDylink(main, [], paths));
  await k.writeFile(`${base}/needed.wasm`, withDylink(main, ['${LIB}/boot.so'], []));
  await k.writeFile(`${base}/trusted/pick.so`, side);
  await k.writeFile(`${base}/owned/pick.so`, 'not a library');
  assert.equal((await k.run(['chown', 'cone', `${base}/owned`])).status, 0);
  await k.writeFile(`${base}/side-token.so`, withDylink(side, ['$ORIGIN/own-source.so'], []));
  const policy = [
    `NOPASSWD cone (root) Cmnd /usr/bin/sprobe ${own}`,
    `NOPASSWD cone (cone) Cmnd /usr/bin/sprobe ${own}`,
    'NOPASSWD cone (cone) Cmnd /usr/bin/sprobe pick.so',
    `NOPASSWD cone (cone) Cmnd /usr/bin/sprobe ${base}/side-token.so`,
    'NOPASSWD cone (cone) Cmnd /usr/bin/sneeded x',
  ];
  await k.writeFile('/etc/sudoers.d/probes', policy.join('\n') + '\n');
  assert.equal((await k.run(['chmod', '440', '/etc/sudoers.d/probes'])).status, 0);
  const run = (user, cmd, arg) =>
    k.run(['sudo', '-n', '-u', user, '/usr/bin/' + cmd, arg], { cwd: '/home/cone', user: 'cone' });
  const denied = await run('root', 'sprobe', own);
  assert.deepEqual(
    [denied.status, denied.stdout],
    [1, `dlopen: ${own}: cannot open shared object file: Permission denied\n`],
    denied.stderr
  );
  for (const arg of [own, 'pick.so']) {
    const loaded = await run('cone', 'sprobe', arg);
    assert.equal(loaded.status, 0, loaded.stdout + loaded.stderr);
  }
  const blocked = await run('cone', 'sprobe', `${base}/side-token.so`);
  assert.deepEqual(
    [blocked.status, blocked.stdout],
    [1, 'dlopen: $ORIGIN/own-source.so: DST not allowed in SUID/SGID programs\n'],
    blocked.stderr
  );
  const startup = await run('cone', 'sneeded', 'x');
  assert.equal(startup.status, 127, startup.stderr);
  assert.match(
    startup.stderr,
    /error while loading shared libraries: \$\{LIB\}\/boot\.so: DST not allowed in SUID\/SGID programs/
  );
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

async function dlopened(t, cases) {
  const k = await createNodeKernel({ users: 'off' });
  t.after(() => k.terminate());
  await k.writeFile(
    '/node_modules/info/package.json',
    probePackage({ info: { wasm: 'run.wasm' } })
  );
  await k.writeFile(
    '/node_modules/info/run.wasm',
    await readFile(new URL('bin/dlfork.wasm', fixture))
  );
  const side = await readFile(new URL('lib/libdlside.so', fixture));
  const seen = {};
  for (const [name, extra] of Object.entries(cases)) {
    const path = `/opt/info/${name}.so`;
    await k.writeFile(path, withSubsections(side, extra));
    const r = await k.run(['info', path], { cwd: '/tmp' });
    seen[name] = [r.status, r.stdout.split('\n')[0]];
  }
  return seen;
}

test('a side module whose dylink.0 export info, import info, memory info or target arch is malformed is not a side module (#2228)', async (t) => {
  const cases = {
    'export-overclaim': raw(3, [2, ...encoded('a'), 0x10]),
    'export-cut': raw(3, [1, ...encoded('a')]),
    'import-overclaim': raw(4, [3, ...encoded('env'), ...encoded('f'), 0x01]),
    'import-trailing': raw(4, [1, ...encoded('env'), ...encoded('f'), 0x01, 0]),
    'mem-trailing': raw(1, [4, 12, 2, 0, 0]),
    'arch-cut': raw(6, [9, ...new TextEncoder().encode('wasm32')]),
  };
  const refused = (name) => [1, `dlopen: /opt/info/${name}.so: not a side module (no dylink.0)`];
  assert.deepEqual(
    await dlopened(t, cases),
    Object.fromEntries(Object.keys(cases).map((name) => [name, refused(name)]))
  );
});

test('a side module with well-formed dylink.0 export info, import info, target arch and an unknown subsection still loads (#2228)', async (t) => {
  const loaded = [0, 'parent: add=47 count=42 inits=1'];
  assert.deepEqual(
    await dlopened(t, {
      export: raw(3, [2, ...encoded('a'), 0x10, ...encoded('b'), 0x80, 0x01]),
      import: raw(4, [1, ...encoded('env'), ...encoded('f'), 0x01]),
      arch: raw(6, encoded('wasm32')),
      arch64: raw(6, encoded('wasm64')),
      unknown: raw(9, [1, 2, 3]),
      utf8: raw(5, [1, ...encoded('/opt/\u00e9t\u00e9')]),
    }),
    { export: loaded, import: loaded, arch: loaded, arch64: loaded, unknown: loaded, utf8: loaded }
  );
});

function runpaths(count) {
  const names = Array.from({ length: count }, (_, i) => encoded(`/${i}`));
  const body = new Uint8Array(uleb(count).length + names.reduce((n, name) => n + name.length, 0));
  body.set(uleb(count));
  let at = uleb(count).length;
  for (const name of names) {
    body.set(name, at);
    at += name.length;
  }
  const out = new Uint8Array(1 + uleb(body.length).length + body.length);
  out.set([5, ...uleb(body.length)]);
  out.set(body, out.length - body.length);
  return out;
}

test('a side module whose dylink.0 lists a million runtime paths still loads (#2228)', async (t) => {
  assert.deepEqual(await dlopened(t, { runpaths: runpaths(1_000_000) }), {
    runpaths: [0, 'parent: add=47 count=42 inits=1'],
  });
});

test('a side module whose dylink.0 has a name that is not UTF-8, or a target arch other than wasm32 and wasm64, is not a side module (#2266)', async (t) => {
  const bad = [0x6c, 0x69, 0x62, 0xc3, 0x28, 0x2e, 0x73, 0x6f];
  const name = [bad.length, ...bad];
  const cases = {
    needed: raw(2, [1, ...name]),
    'runtime-path': raw(5, [1, ...name]),
    export: raw(3, [1, ...name, 0]),
    'import-module': raw(4, [1, ...name, ...encoded('f'), 0]),
    'import-field': raw(4, [1, ...encoded('env'), ...name, 0]),
    arch: raw(6, encoded('riscv64')),
    'arch-case': raw(6, encoded('WASM32')),
  };
  const refused = (name) => [1, `dlopen: /opt/info/${name}.so: not a side module (no dylink.0)`];
  assert.deepEqual(
    await dlopened(t, cases),
    Object.fromEntries(Object.keys(cases).map((name) => [name, refused(name)]))
  );
});
