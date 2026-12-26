import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { crc32 } from 'node:zlib';
import { boot, emit, i32, ROUTES, runGuest, Strings, wasmZip } from './zip-glue-guest.mjs';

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
};

const imported = (names) =>
  names
    .map((name) => {
      const params = CALLS[name] ?? SLICC[name];
      const field = CALLS[name] ? `__syscall_${name}` : name;
      return `(import "env" "${field}" (func $${name} (param ${params.join(' ')}) (result i32)))`;
    })
    .join('\n');

const call = (name, ...args) => {
  const params = CALLS[name] ?? SLICC[name];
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

const slicc = (bad, good, argv) => [
  ['slicc_execve_js', bad, argv, 0],
  ['slicc_spawn_capture_js', bad, argv, 0, 0, 0, 1, 2, 0, 0],
  ['slicc_spawn_capture_js', good, argv, 0, bad, 0, 1, 2, 0, 0],
  ['slicc_bind_js', call('slicc_socket_js', 1, 0, 0), 1, 0, 0, bad, 0],
  ['slicc_bind_js', call('slicc_socket_js', 1, 0, 0), 1, 0, 0, bad, 1],
];

async function refusals(kernel, glue, own) {
  const strings = new Strings();
  const good = strings.at('good.txt');
  const fresh = strings.at('fresh');
  const cases = INVALID.flatMap(([what, name]) => {
    const bad = strings.at(name);
    return [...syscalls(bad, good, fresh), ...(own ? slicc(bad, good, BUFFER + 4096) : [])]
      .filter(([name]) => own || GLUE[glue].includes(name))
      .map((made) => [`${made[0]} with ${what}`, call(...made)]);
  });
  const out = await runGuest(kernel, {
    imports: imported(own ? [...Object.keys(CALLS), ...Object.keys(SLICC)] : GLUE[glue]),
    data: strings.data(),
    body: cases.map(([, made]) => emit(made)).join('\n'),
    glue,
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
];

let install;

before(async () => {
  install = await wasmZip();
});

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
    for (const glue of own ? ['zip'] : Object.keys(GLUE)) {
      const got = await refusals(kernel, glue, own);
      assert.deepEqual(
        got,
        got.map(([name]) => [name, -EILSEQ])
      );
    }
    assert.deepEqual(await listing(kernel), ['good.txt']);
  });

  test(`calls ${where} keep every valid name as it is (#2888)`, { skip, timeout }, async (t) => {
    const kernel = await boot(t, options, install);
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
      cwd: '/tmp/names',
    });
    assert.deepEqual(out, Array(body.length).fill(0));
    assert.deepEqual(await listing(kernel), [...VALID, 'target'].sort());
  });
}
