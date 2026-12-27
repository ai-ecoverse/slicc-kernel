import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { before, test } from 'node:test';
import { crc32 } from 'node:zlib';
import { install as installed } from './packages.mjs';
import {
  boot,
  emit,
  i32,
  ROUTES,
  runGuest,
  Strings,
  wasmMount,
  wasmZip,
} from './zip-glue-guest.mjs';

const ENOENT = -44;
const ECONNREFUSED = -14;
const EMLINK = -34;
const AT_FDCWD = -100;
const AT_REMOVEDIR = 0x200;
const O_CREAT_WRONLY = 0o101;
const S_IFREG = 0o100000;
const BUFFER = 40960;

const hex = (text) => Buffer.from(text, 'hex');
const latin1 = (text) => Buffer.from(text, 'latin1');

const INVALID = [
  ['a Latin-1 letter', latin1('caf\xe9')],
  ['another Latin-1 letter', latin1('caf\xe8')],
  ['a Latin-1 letter in a long name', latin1('a longer name, caf\xe9.txt')],
  ['a short Latin-1 name', latin1('d\xe9')],
  ['a character cut short', hex('61e697')],
  ['an overlong slash', hex('61c0af62')],
  ['an overlong slash in three bytes', hex('61e080af62')],
  ['an overlong slash in four bytes', hex('61f08080af62')],
  ['overlong punctuation', hex('c0aec0ae')],
  ['overlong punctuation in three bytes', hex('e080aee080ae')],
  ['overlong punctuation in four bytes', hex('f08080aef08080ae')],
  ['overlong punctuation in a long name', hex(`c0aec0ae${'62'.repeat(20)}`)],
  ['a lone last byte', hex('6180')],
  ['two bytes of an emoji', hex('61f09f')],
  ['three bytes of an emoji in a long name', hex(`${'61'.repeat(20)}f09f98`)],
  ['16 bytes, the last one cut short', hex(`${'61'.repeat(15)}c3`)],
  ['17 bytes, the last one cut short', hex(`${'61'.repeat(16)}c3`)],
  ['half of a surrogate pair', hex('61eda080')],
  ['a character past the last one', hex('f4908080')],
];

const P = 'i32';
const CALLS = {
  chdir: [P],
  chmod: [P, P],
  stat64: [P, P],
  lstat64: [P, P],
  rmdir: [P],
  statfs64: [P, P, P],
  truncate64: [P, 'i64'],
  openat: [P, P, P, P],
  mkdirat: [P, P, P],
  mknodat: [P, P, P, P],
  newfstatat: [P, P, P, P],
  readlinkat: [P, P, P, P],
  renameat: [P, P, P, P],
  symlinkat: [P, P, P],
  linkat: [P, P, P, P, P],
  unlinkat: [P, P, P],
  faccessat: [P, P, P, P],
  fchmodat2: [P, P, P, P],
  fchownat: [P, P, P, P, P],
  utimensat: [P, P, P, P],
};

const SLICC = {
  slicc_execve_js: [P, P, P],
  slicc_spawn_capture_js: [P, P, P, P, P, P, P, P, P],
  slicc_socket_js: [P, P, P],
  slicc_bind_js: [P, P, P, P, P, P],
  slicc_addr_call_js: [P, P, P, P],
};

const MOUNTS = {
  slicc_mount_js: [P, P, P, P, P],
  slicc_umount2_js: [P, P],
};

const signature = (name) => CALLS[name] ?? SLICC[name] ?? MOUNTS[name];

const GLUE = {
  zip: [
    'chmod',
    'stat64',
    'lstat64',
    'rmdir',
    'openat',
    'newfstatat',
    'readlinkat',
    'renameat',
    'unlinkat',
    'faccessat',
    'utimensat',
  ],
  coreutils: Object.keys(CALLS).filter((name) => !['linkat', 'truncate64'].includes(name)),
  bash: [
    'chdir',
    'chmod',
    'stat64',
    'lstat64',
    'openat',
    'newfstatat',
    'readlinkat',
    'renameat',
    'unlinkat',
    'faccessat',
    'fchownat',
    ...Object.keys(SLICC),
  ],
  pathtrunc: ['truncate64'],
  mount: ['slicc_mount_js'],
  umount: ['slicc_umount2_js'],
  unzip: ['mkdirat', 'symlinkat', 'fchownat'],
};

const packed = (path) => (kernel) => kernel.readFile(`/node_modules/@ai-ecoverse/${path}`);
const local = (path) => () => readFile(new URL(path, import.meta.url));
const glueOf = {
  zip: packed('wasm-zip/bin/zip'),
  unzip: packed('wasm-zip/bin/unzip'),
  coreutils: local('../../node_modules/@ai-ecoverse/wasm-coreutils/bin/coreutils'),
  bash: local('../../node_modules/@ai-ecoverse/wasm-bash/bin/bash'),
  pathtrunc: local('fixtures/pathtrunc/bin/pathtrunc'),
  mount: packed('wasm-mount/bin/mount'),
  umount: packed('wasm-mount/bin/umount'),
};

const imported = (names) =>
  names
    .map((name) => {
      const params = signature(name);
      const field = CALLS[name] ? `__syscall_${name}` : name;
      return `(import "env" "${field}" (func $${name} (param ${params.join(' ')}) (result i32)))`;
    })
    .join('\n');

const call = (name, ...args) => {
  const params = signature(name);
  const given = args.map((arg, n) =>
    typeof arg === 'string' ? arg : `(${params[n]}.const ${arg})`
  );
  return `(call $${name} ${given.join(' ')})`;
};

const SOCKET = call('slicc_socket_js', 1, 0, 0);

const flow = ({ name, fresh, up, argv }, size) => [
  [['stat64', name, BUFFER], ENOENT],
  [['slicc_execve_js', name, argv, 0], ENOENT],
  [['slicc_spawn_capture_js', name, argv, 0, 0, 0, 1, 2, 0, 0], ENOENT],
  [['slicc_mount_js', name, name, name, 0, 0]],
  [['slicc_umount2_js', name, 0]],
  [['openat', AT_FDCWD, name, 0, 0], ENOENT],
  [['openat', AT_FDCWD, name, O_CREAT_WRONLY, 0], 0],
  [['openat', AT_FDCWD, name, 0, 0], 0],
  [['stat64', name, BUFFER], 0],
  [['lstat64', name, BUFFER], 0],
  [['newfstatat', AT_FDCWD, name, BUFFER, 0], 0],
  [['statfs64', name, 88, BUFFER], 0],
  [['chmod', name, 0o600], 0],
  [['fchmodat2', AT_FDCWD, name, 0o644, 0], 0],
  [['fchownat', AT_FDCWD, name, 0, 0, 0], 0],
  [['faccessat', AT_FDCWD, name, 0, 0], 0],
  [['utimensat', AT_FDCWD, name, 0, 0], 0],
  [['truncate64', name, 1], 0],
  [['symlinkat', name, AT_FDCWD, fresh], 0],
  [['readlinkat', AT_FDCWD, fresh, BUFFER, 64], size],
  [['unlinkat', AT_FDCWD, fresh, 0], 0],
  [['linkat', AT_FDCWD, name, AT_FDCWD, fresh, 0], EMLINK],
  [['renameat', AT_FDCWD, name, AT_FDCWD, fresh], 0],
  [['stat64', name, BUFFER], ENOENT],
  [['renameat', AT_FDCWD, fresh, AT_FDCWD, name], 0],
  [['unlinkat', AT_FDCWD, name, 0], 0],
  [['symlinkat', fresh, AT_FDCWD, name], 0],
  [['readlinkat', AT_FDCWD, name, BUFFER, 64], 5],
  [['unlinkat', AT_FDCWD, name, 0], 0],
  [['mknodat', AT_FDCWD, name, S_IFREG | 0o644, 0], 0],
  [['unlinkat', AT_FDCWD, name, 0], 0],
  [['mkdirat', AT_FDCWD, name, 0o755], 0],
  [['chdir', name], 0],
  [['chdir', up], 0],
  [['unlinkat', AT_FDCWD, name, AT_REMOVEDIR], 0],
  [['mkdirat', AT_FDCWD, name, 0o755], 0],
  [['rmdir', name], 0],
  [['slicc_bind_js', SOCKET, 1, 0, 0, name, 0], 0],
  [['slicc_bind_js', SOCKET, 1, 0, 0, name, 1], ECONNREFUSED],
  [['unlinkat', AT_FDCWD, name, 0], 0],
];

const settled = (made, n) => (n < 0 || made[0] === 'readlinkat' ? n : 0);

async function answers(kernel, glue, offered) {
  const strings = new Strings();
  const fixed = { up: strings.at('..'), argv: BUFFER + 4096 };
  const groups = [['a plain name', Buffer.from('plain')], ...INVALID].map(([what, bytes], i) => {
    const names = { name: strings.at(bytes), fresh: strings.at(`new${10 + i}`) };
    const calls = flow({ ...fixed, ...names }, bytes.length);
    return { what, calls: calls.filter(([made]) => offered.includes(made[0])) };
  });
  const out = await runGuest(kernel, {
    imports: imported(offered),
    data: strings.data(),
    body: groups.flatMap(({ calls }) => calls.map(([made]) => emit(call(...made)))).join('\n'),
    glue: await glueOf[glue](kernel),
    cwd: '/tmp/names',
  });
  return groups.map(({ what, calls }) => {
    const got = out.splice(0, calls.length);
    return {
      what,
      expected: calls.map(([made, answer]) => [made[0], answer]),
      got: calls.map(([made], i) => [made[0], settled(made, got[i])]),
    };
  });
}

async function listing(kernel) {
  const tmp = await kernel.root.getDirectoryHandle('tmp');
  const names = await tmp.getDirectoryHandle('names');
  return (await Array.fromAsync(names.keys())).sort();
}

const VALID = [
  'café',
  'cafè',
  '日本語',
  '😀 emoji and a longer name',
  '\uFFFD',
  '\uFEFFmark',
  'mark',
  'é'.repeat(8),
  `${'é'.repeat(8)}a`,
  '日本語ひら1',
  '日本語ひらが',
  '😀'.repeat(4),
  `${'😀'.repeat(4)}a`,
];

let install;

before(async () => {
  const packages = await Promise.all([wasmZip(), wasmMount()]);
  install = async (kernel) => {
    for (const add of packages) await add(kernel);
  };
});

function tarred(files) {
  const blocks = files.flatMap(([name, text]) => {
    const header = Buffer.alloc(512);
    name.copy(header);
    header.write('0000644\0' + '0000000\0'.repeat(2), 100, 'latin1');
    header.write(`${text.length.toString(8).padStart(11, '0')}\0`, 124, 'latin1');
    header.write('00000000000\0        0', 136, 'latin1');
    header.write('ustar  \0', 257, 'latin1');
    const sum = header.reduce((n, b) => n + b, 0);
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
    const body = Buffer.alloc(512);
    body.write(text);
    return [header, body];
  });
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}

async function tree(dir, at = '') {
  const found = [];
  for await (const [name, handle] of dir.entries()) {
    if (handle.kind === 'directory') found.push(...(await tree(handle, `${at}${name}/`)));
    else found.push(at + name);
  }
  return found.sort();
}

function stored(files) {
  const parts = [];
  const central = [];
  let at = 0;
  for (const [name, text] of files) {
    const body = Buffer.from(text);
    const fields = Buffer.alloc(26);
    fields.writeUInt16LE(10, 0);
    fields.writeUInt16LE(0x21, 8);
    fields.writeUInt32LE(crc32(body), 10);
    fields.writeUInt32LE(body.length, 14);
    fields.writeUInt32LE(body.length, 18);
    fields.writeUInt16LE(name.length, 22);
    const local = Buffer.concat([hex('504b0304'), fields, name, body]);
    const rest = Buffer.alloc(14);
    rest.writeUInt32LE((0o100644 << 16) >>> 0, 6);
    rest.writeUInt32LE(at, 10);
    central.push(Buffer.concat([hex('504b01020a03'), fields, rest, name]));
    parts.push(local);
    at += local.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 'latin1');
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, directory, end]);
}

const raw = (text) => {
  const parts = [...text].map((ch) => {
    const n = ch.codePointAt(0);
    return n >= 0x10f780 && n <= 0x10f7ff ? Buffer.of(n - 0x10f700) : Buffer.from(ch);
  });
  return Buffer.concat(parts).toString('hex');
};

async function unpacked(kernel, names) {
  const listed = await tree(await kernel.root.getDirectoryHandle('tmp'));
  const found = listed.filter((path) => !/^[ab]\.(tar|zip)$/.test(path)).map(raw);
  const wanted = names.map((name) => Buffer.concat([Buffer.from('names/'), name]).toString('hex'));
  assert.deepEqual(found.sort(), [...wanted, raw('names/kept')].sort());
  for (const path of listed.filter((path) => path.startsWith('names/') && path !== 'names/kept')) {
    const index = Buffer.from(await kernel.readFile(`/tmp/${path}`)).toString();
    assert.equal(raw(path), wanted[Number(index)]);
  }
}

async function keeps(kernel, glue) {
  await kernel.writeFile('/tmp/names/target', '');
  const strings = new Strings();
  const temporary = strings.at('temporary ü');
  const body = VALID.flatMap((name) => {
    const at = strings.at(name);
    return [
      ['openat', AT_FDCWD, temporary, O_CREAT_WRONLY, 0],
      ['renameat', AT_FDCWD, temporary, AT_FDCWD, at],
      ['stat64', at, BUFFER],
    ];
  });
  const out = await runGuest(kernel, {
    imports: imported(['openat', 'renameat', 'stat64']),
    data: strings.data(),
    body: body.map((made) => emit(`(i32.lt_s ${call(...made)} ${i32(0)})`)).join('\n'),
    glue: await glueOf[glue](kernel),
    cwd: '/tmp/names',
  });
  assert.deepEqual(out, Array(body.length).fill(0));
  assert.deepEqual(await listing(kernel), [...VALID, 'target'].sort());
}

for (const { where, options, skip, timeout } of ROUTES) {
  const own = options.emscripten === 'kernel';

  test(`unzip ${where} keeps the bytes of every name (#2888, #2979)`, {
    skip,
    timeout,
  }, async (t) => {
    const kernel = await boot(t, options, install);
    const names = [...INVALID.map(([, name]) => name), Buffer.from('größe.txt')];
    await kernel.writeFile('/tmp/a.zip', stored(names.map((name, i) => [name, String(i)])));
    await kernel.writeFile('/tmp/names/kept', '');
    const got = await kernel.run(['unzip', '-q', '/tmp/a.zip'], { cwd: '/tmp/names' });
    assert.deepEqual([got.status, got.stderr], [0, '']);
    await unpacked(kernel, names);
  });

  test(`tar ${where} keeps the bytes of every name (#2979)`, { skip, timeout }, async (t) => {
    const kernel = await boot(t, options, async (k) => installed(k, 'wasm-tar'));
    const names = [...INVALID.map(([, name]) => name), ...VALID.map((name) => Buffer.from(name))];
    await kernel.writeFile('/tmp/a.tar', tarred(names.map((name, i) => [name, String(i)])));
    await kernel.writeFile('/tmp/names/kept', '');
    const got = await kernel.run(['tar', 'xf', '/tmp/a.tar'], { cwd: '/tmp/names' });
    assert.deepEqual([got.status, got.stderr], [0, '']);
    await unpacked(kernel, names);
    const packed = await kernel.run(['tar', 'cf', '/tmp/b.tar', '.'], { cwd: '/tmp/names' });
    assert.equal(packed.status, 0, packed.stderr);
    const again = Buffer.from(await kernel.readFile('/tmp/b.tar'));
    for (const name of names)
      assert.ok(again.includes(Buffer.concat([Buffer.from('./'), name, hex('00')])));
  });

  test(`every call ${where} that takes a path takes one that is not UTF-8 as any other (#2888, #2979)`, {
    skip,
    timeout,
  }, async (t) => {
    const kernel = await boot(t, options, install);
    await kernel.writeFile('/tmp/names/kept', '');
    const all = [...Object.keys(CALLS), ...Object.keys(SLICC)];
    for (const [glue, offered] of own ? [['zip', all]] : Object.entries(GLUE)) {
      const [plain, ...others] = await answers(kernel, glue, offered);
      if (own) assert.deepEqual(plain.got, plain.expected);
      for (const { what, got, expected } of others) {
        const wanted = plain.got.map(([name, n], i) =>
          name === 'readlinkat' && n > 0 ? expected[i] : [name, n]
        );
        assert.deepEqual(got, wanted, `${glue}: ${what}`);
      }
      if (glue !== 'unzip') assert.deepEqual(await listing(kernel), ['kept'], glue);
    }
  });

  test(`a Unix socket ${where} reports the bytes of its path (#2979)`, {
    skip,
    timeout,
  }, async (t) => {
    const kernel = await boot(t, options, install);
    await kernel.writeFile('/tmp/names/kept', '');
    const strings = new Strings();
    const name = strings.at(latin1('\xe9\xc0\xaf'));
    const [path, sockets] = [BUFFER + 12 + '/tmp/names/'.length, ['socket', 'bind', 'addr_call']];
    const fd = 3;
    const out = await runGuest(kernel, {
      imports: imported(sockets.map((n) => `slicc_${n}_js`)),
      data: strings.data(),
      body: [
        SOCKET,
        call('slicc_bind_js', fd, 1, 0, 0, name, 0),
        call('slicc_addr_call_js', 1, fd, 0, BUFFER),
        `(i32.load ${i32(path)})`,
      ]
        .map(emit)
        .join('\n'),
      glue: await glueOf.bash(kernel),
      cwd: '/tmp/names',
    });
    assert.deepEqual(out, [fd, 0, 0, 0xafc0e9]);
  });

  test(`mount and umount ${where} take a folder whose name is not UTF-8 (#2979)`, {
    skip,
    timeout,
  }, async (t) => {
    const kernel = await boot(t, { ...options, processMounts: true }, install);
    await installed(kernel, 'wasm-bash', 'wasm-coreutils');
    const script = `n=$'m\\xe9 \\xc0\\xae'; mkdir "$n" "$n.other" && mount -t tmpfs none "$PWD/$n" && cd "$n" &&
      echo inside > $'f\\xe8' && cd .. && ls -A "$n.other" && while read -r a at b; do
        case $at in /tmp/names/*) printf %s "$at" ;; esac
      done < /proc/mounts | od -An -tx1 && umount "$PWD/$n" && ls -A "$n"`;
    await kernel.writeFile('/tmp/names/kept', '');
    const got = await kernel.run(['bash', '-c', script], { cwd: '/tmp/names' });
    assert.deepEqual([got.status, got.stderr], [0, '']);
    const shown = Buffer.concat([
      Buffer.from('/tmp/names/m'),
      hex('e9'),
      Buffer.from('\\040'),
      hex('c0ae'),
    ]);
    assert.equal(got.stdout.replace(/\s/g, ''), shown.toString('hex'));
  });

  test(`programs and folders with a valid name start ${where} (#2979)`, {
    skip,
    timeout,
  }, async (t) => {
    const kernel = await boot(t, options, async (k) => installed(k, 'wasm-bash', 'wasm-coreutils'));
    const names = VALID.filter((name) => !name.startsWith('\uFEFF'));
    const script = names
      .map(
        (name) => `mkdir '${name}' && cd '${name}' && printf '#!/bin/bash\\npwd' > '${name}' \\
        && chmod +x '${name}' && './${name}' && (exec './${name}') && cd ..`
      )
      .join('\n');
    await kernel.writeFile('/tmp/names/kept', '');
    const got = await kernel.run(['bash', '-c', script], { cwd: '/tmp/names' });
    const lines = names.flatMap((name) => [`/tmp/names/${name}`, `/tmp/names/${name}`]);
    assert.deepEqual(
      { status: got.status, stderr: got.stderr, lines: got.stdout.split('\n').slice(0, -1) },
      { status: 0, stderr: '', lines }
    );
  });

  test(`calls ${where} keep every valid name as it is (#2888)`, { skip, timeout }, async (t) => {
    for (const glue of own ? ['zip'] : ['zip', 'coreutils', 'bash'])
      await keeps(await boot(t, options, install), glue);
  });
}

test('a glue whose text functions have other names refuses a name that is not UTF-8 (#2979)', async (t) => {
  const kernel = await boot(t, { emscripten: 'glue' }, install);
  await kernel.writeFile('/tmp/names/kept', '');
  const strings = new Strings();
  const name = strings.at(latin1('caf\xe9'));
  const valid = strings.at('café');
  const argv = BUFFER + 4096;
  const calls = (at) => [
    ['stat64', at, BUFFER],
    ['openat', AT_FDCWD, at, O_CREAT_WRONLY, 0],
    ['faccessat', AT_FDCWD, at, 0, 0],
    ['renameat', AT_FDCWD, at, AT_FDCWD, at],
    ['slicc_execve_js', at, argv, 0],
    ['slicc_spawn_capture_js', at, argv, 0, 0, 0, 1, 2, 0, 0],
    ['slicc_spawn_capture_js', valid, argv, 0, at, 0, 1, 2, 0, 0],
    ['slicc_bind_js', SOCKET, 1, 0, 0, at, 0],
  ];
  const text = (await glueOf.bash()).toString();
  const glue = Buffer.from(text.replaceAll('UTF8ArrayToString', 'textAt'));
  const out = await runGuest(kernel, {
    imports: imported(['stat64', 'openat', 'faccessat', 'renameat', ...Object.keys(SLICC)]),
    data: strings.data(),
    body: [...calls(name), ...calls(valid)].map((made) => emit(call(...made))).join('\n'),
    glue,
    cwd: '/tmp/names',
  });
  assert.deepEqual(out.slice(0, 8), Array(8).fill(-25));
  assert.ok(!out.slice(8).includes(-25));
  assert.deepEqual(await listing(kernel), ['café', 'kept']);
});
