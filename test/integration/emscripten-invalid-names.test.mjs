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

const EILSEQ = 25;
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
  ['a Latin-1 letter in a directory', latin1('d\xe9/file')],
  ['a character cut short', hex('61e697')],
  ['an overlong slash', hex('61c0af62')],
  ['an overlong slash in three bytes', hex('61e080af62')],
  ['an overlong slash in four bytes', hex('61f08080af62')],
  ['overlong punctuation', hex('c0aec0ae2f62')],
  ['overlong punctuation in three bytes', hex('e080aee080ae2f62')],
  ['overlong punctuation in four bytes', hex('f08080aef08080ae2f62')],
  ['overlong punctuation in a long name', hex(`c0aec0ae2f${'62'.repeat(20)}`)],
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
  unzip: ['mkdirat', 'symlinkat', 'fchownat'],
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

const syscalls = (bad, good, fresh) => [
  ['chdir', bad],
  ['chmod', bad, 0o600],
  ['stat64', bad, BUFFER],
  ['lstat64', bad, BUFFER],
  ['rmdir', bad],
  ['statfs64', bad, 88, BUFFER],
  ['truncate64', bad, 1],
  ['openat', AT_FDCWD, bad, 0, 0],
  ['openat', AT_FDCWD, bad, O_CREAT_WRONLY, 0],
  ['mkdirat', AT_FDCWD, bad, 0o755],
  ['mknodat', AT_FDCWD, bad, S_IFREG | 0o644, 0],
  ['newfstatat', AT_FDCWD, bad, BUFFER, 0],
  ['readlinkat', AT_FDCWD, bad, BUFFER, 64],
  ['renameat', AT_FDCWD, good, AT_FDCWD, bad],
  ['renameat', AT_FDCWD, bad, AT_FDCWD, fresh],
  ['symlinkat', good, AT_FDCWD, bad],
  ['symlinkat', bad, AT_FDCWD, fresh],
  ['linkat', AT_FDCWD, good, AT_FDCWD, bad, 0],
  ['linkat', AT_FDCWD, bad, AT_FDCWD, fresh, 0],
  ['unlinkat', AT_FDCWD, bad, 0],
  ['unlinkat', AT_FDCWD, bad, AT_REMOVEDIR],
  ['faccessat', AT_FDCWD, bad, 0, 0],
  ['fchmodat2', AT_FDCWD, bad, 0o600, 0],
  ['fchownat', AT_FDCWD, bad, 0, 0, 0],
  ['utimensat', AT_FDCWD, bad, 0, 0],
];

const mounts = (bad, good) => [
  ['slicc_mount_js', bad, good, good, 0, 0],
  ['slicc_mount_js', good, bad, good, 0, 0],
  ['slicc_umount2_js', bad, 0],
];

const slicc = (bad, good, argv) => [
  ['slicc_execve_js', bad, argv, 0],
  ['slicc_spawn_capture_js', bad, argv, 0, 0, 0, 1, 2, 0, 0],
  ['slicc_spawn_capture_js', good, argv, 0, bad, 0, 1, 2, 0, 0],
  ['slicc_bind_js', call('slicc_socket_js', 1, 0, 0), 1, 0, 0, bad, 0],
  ['slicc_bind_js', call('slicc_socket_js', 1, 0, 0), 1, 0, 0, bad, 1],
];

async function refusals(kernel, glue, offered) {
  const strings = new Strings();
  const good = strings.at('good.txt');
  const fresh = strings.at('fresh');
  const cases = INVALID.flatMap(([what, name]) => {
    const bad = strings.at(name);
    const calls = [
      ...syscalls(bad, good, fresh),
      ...slicc(bad, good, BUFFER + 4096),
      ...mounts(bad, good),
    ];
    return calls
      .filter(([name]) => offered.includes(name))
      .map((made) => [`${made[0]} with ${what}`, call(...made)]);
  });
  const out = await runGuest(kernel, {
    imports: imported(offered),
    data: strings.data(),
    body: cases.map(([, made]) => emit(made)).join('\n'),
    glue: await glueOf[glue](kernel),
    cwd: '/tmp/names',
  });
  return cases.map(([name], i) => [name, out[i]]);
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

  test(`unzip ${where} refuses a name that is not UTF-8 and unpacks the others (#2888)`, {
    skip,
    timeout,
  }, async (t) => {
    const kernel = await boot(t, options, install);
    const archive = stored([
      [latin1('caf\xe9'), 'one'],
      [Buffer.from('größe.txt'), 'two'],
      [latin1('caf\xe8'), 'three'],
    ]);
    await kernel.writeFile('/tmp/names/a.zip', archive);
    const { status, stderr } = await kernel.run(['unzip', '-q', 'a.zip'], { cwd: '/tmp/names' });
    assert.deepEqual(await listing(kernel), ['a.zip', 'größe.txt']);
    assert.equal(status, 50);
    assert.equal(stderr.match(/Illegal byte sequence/g)?.length, 2);
  });

  test(`every call ${where} that takes a path answers EILSEQ to a name that is not UTF-8 and makes nothing (#2888)`, {
    skip,
    timeout,
  }, async (t) => {
    const kernel = await boot(t, options, install);
    await kernel.writeFile('/tmp/names/good.txt', 'good');
    const all = [...Object.keys(CALLS), ...Object.keys(SLICC)];
    for (const [glue, offered] of own ? [['zip', all]] : Object.entries(GLUE)) {
      const got = await refusals(kernel, glue, offered);
      assert.deepEqual(
        got,
        got.map(([name]) => [name, -EILSEQ]),
        glue
      );
    }
    assert.deepEqual(await listing(kernel), ['good.txt']);
  });

  test(`tar ${where} refuses a name that is not UTF-8 and unpacks the others (#2979)`, {
    skip,
    timeout,
  }, async (t) => {
    const kernel = await boot(t, options, async (k) => installed(k, 'wasm-tar'));
    const files = [...INVALID.map(([, name]) => name), ...VALID.map((name) => Buffer.from(name))];
    await kernel.writeFile('/tmp/a.tar', tarred(files.map((name) => [name, 'text'])));
    await kernel.writeFile('/tmp/work/names/kept', '');
    const cwd = '/tmp/work/names';
    const { status, stderr } = await kernel.run(['tar', 'xf', '/tmp/a.tar'], { cwd });
    assert.equal(stderr.match(/Illegal byte sequence/g)?.length, INVALID.length, stderr);
    assert.equal(status, 2);
    assert.deepEqual(
      await tree(await kernel.root.getDirectoryHandle('tmp')),
      ['a.tar', 'work/names/kept', ...VALID.map((name) => `work/names/${name}`)].sort()
    );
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
