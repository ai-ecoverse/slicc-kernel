import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const TIMEOUT = { timeout: 300_000 };
const NO_JSPI = typeof WebAssembly.Suspending !== 'function';
const ID = '/sys/class/dmi/id';

const DMI = {
  bios_vendor: 'ai-ecoverse',
  bios_version: '3.4.1',
  bios_date: '12/17/2026',
  bios_release: '3.4',
  sys_vendor: 'ai-ecoverse',
  product_name: 'SLICC',
};
const LISTED = [...Object.keys(DMI), 'subsystem'].sort();

const JS_READER = `export default async function main(ctx) {
  const { fs } = ctx;
  const text = (bytes) => new TextDecoder().decode(bytes);
  const id = '${ID}';
  const out = [];
  out.push((await fs.readdir('/sys/class')).join(' '));
  out.push((await fs.readdir(id)).join(' '));
  out.push(await fs.readlink(id));
  out.push(text(await fs.readFile(id + '/bios_version')));
  out.push(text(ctx.sync.fs.readFile(id + '/bios_date')));
  const handle = await ctx.open(id + '/bios_release');
  out.push(text(await handle.read(0, 64)));
  await handle.close();
  out.push((await fs.stat(id + '/bios_vendor')).mode.toString(8));
  for (const step of [
    () => fs.writeFile(id + '/bios_version', 'x'),
    () => ctx.open(id + '/bios_version', { write: true }),
    () => fs.rm(id + '/bios_version'),
  ]) {
    try {
      await step();
      out.push('ok');
    } catch (err) {
      out.push(err.code);
    }
  }
  await ctx.write(1, JSON.stringify(out) + '\\n');
}
`;

const PY_READER = [
  'import errno, os, sys, threading',
  "if 'thread' in sys.argv[1:]:",
  '    threading.Thread(target=lambda: None).start()',
  `d = '${ID}'`,
  "print(' '.join(sorted(os.listdir('/sys/class'))), flush=True)",
  "print(' '.join(sorted(os.listdir(d))), flush=True)",
  'print(os.readlink(d), os.path.realpath(d), flush=True)',
  "f = os.open(d + '/bios_version', os.O_RDONLY)",
  'print(repr(os.read(f, 64)), oct(os.fstat(f).st_mode), os.fstat(f).st_uid, flush=True)',
  'os.close(f)',
  "print(open(d + '/bios_vendor').read().strip(), open(d + '/product_name').read().strip(), flush=True)",
  'pid = os.fork()',
  'if pid == 0:',
  "    print('child', open(d + '/bios_release').read().strip(), flush=True)",
  '    os._exit(0)',
  'os.waitpid(pid, 0)',
  'try:',
  "    open(d + '/bios_version', 'w')",
  "    print('wrote', flush=True)",
  'except OSError as e:',
  '    print(errno.errorcode[e.errno], flush=True)',
].join('\n');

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

async function booted(t, packages, options = {}) {
  const kernel = await createNodeKernel({ users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  for (const name of packages) await install(kernel, name);
  await kernel.users.add({ name: 'cone' });
  return kernel;
}

const SHELL = [
  'ls /sys/class | tr "\\n" " "; echo',
  `readlink ${ID} ${ID}/subsystem`,
  `readlink -f ${ID}`,
  `ls ${ID} | tr "\\n" " "; echo`,
  `cat ${ID}/bios_version ${ID}/bios_vendor ${ID}/bios_date ${ID}/bios_release`,
  `cat ${ID}/product_name ${ID}/sys_vendor`,
  `stat -c "%a %U %G %F" ${ID}/bios_version /sys/devices/virtual/dmi/id /sys/class/dmi`,
  `echo x > ${ID}/bios_version`,
].join('\n');

const SHOWN = [
  'dmi tty ',
  '../../devices/virtual/dmi/id',
  '../../../../class/dmi',
  '/sys/devices/virtual/dmi/id',
  `${LISTED.join(' ')} `,
  '3.4.1',
  'ai-ecoverse',
  '12/17/2026',
  '3.4',
  'SLICC',
  'ai-ecoverse',
  '444 root root regular file',
  '755 root root directory',
  '755 root root directory',
  '',
];

for (const [name, options] of [
  ['Emscripten with its glue', {}],
  ['Emscripten with emscripten: kernel', { emscripten: 'kernel' }],
  ['Emscripten on the async host (JSPI)', { emscripten: 'kernel', blocking: 'async' }],
]) {
  test(`${name}: the kernel's dmi option shows as /sys/class/dmi/id, a link to /sys/devices/virtual/dmi/id with one 0444 root file per field, readable by every user and EROFS for root too`, {
    ...TIMEOUT,
    skip: options.blocking !== undefined && NO_JSPI,
  }, async (t) => {
    const kernel = await booted(t, ['wasm-bash', 'wasm-coreutils'], { ...options, dmi: DMI });
    for (const user of ['root', 'cone']) {
      const r = await kernel.run(['bash', '-c', SHELL], { cwd: '/tmp', user });
      assert.deepEqual(r.stdout.split('\n'), SHOWN, `${user}: ${r.stderr}`);
      assert.match(r.stderr, /Read-only file system/, user);
    }
  });
}

for (const [name, options] of [
  ['WASIX', {}],
  ['WASIX on the async host', { blocking: 'async' }],
]) {
  for (const thread of [false, true]) {
    const how = thread ? ', after it starts a thread' : '';
    test(`${name}${how}: a python lists, opens, reads and stats the dmi fields, a forked child reads them too, and opening one for writing is EROFS`, {
      ...TIMEOUT,
      skip: options.blocking !== undefined && NO_JSPI,
    }, async (t) => {
      const kernel = await booted(t, ['wasix-python'], { ...options, dmi: DMI });
      await kernel.writeFile('/tmp/dmi.py', PY_READER);
      const argv = ['python3', '/tmp/dmi.py', ...(thread ? ['thread'] : [])];
      const r = await kernel.run(argv, {
        cwd: '/tmp',
        user: 'cone',
        env: { PYTHON_FORK: 'true' },
      });
      assert.equal(r.stderr, '');
      assert.deepEqual(r.stdout.split('\n'), [
        'dmi tty',
        LISTED.join(' '),
        '../../devices/virtual/dmi/id /sys/devices/virtual/dmi/id',
        "b'3.4.1\\n' 0o100444 0",
        'ai-ecoverse SLICC',
        'child 3.4',
        'EROFS',
        '',
      ]);
    });
  }
}

test(
  'a JS program reads the dmi fields with ctx.fs, ctx.sync.fs and ctx.open, and every change there is EROFS',
  TIMEOUT,
  async (t) => {
    const kernel = await booted(t, [], { dmi: DMI });
    await kernel.writeFile(
      '/node_modules/dmireader/package.json',
      JSON.stringify({
        name: 'dmireader',
        slicc: { commands: { dmireader: { abi: 'js', module: 'main.mjs' } } },
      })
    );
    await kernel.writeFile('/node_modules/dmireader/main.mjs', JS_READER);
    const r = await kernel.run(['dmireader'], { cwd: '/tmp', user: 'cone' });
    assert.equal(r.stderr, '');
    assert.deepEqual(JSON.parse(r.stdout), [
      'dmi tty',
      LISTED.join(' '),
      '../../devices/virtual/dmi/id',
      '3.4.1\n',
      '12/17/2026\n',
      '3.4\n',
      '100444',
      'EROFS',
      'EROFS',
      'EROFS',
    ]);
  }
);

test(
  'a command run through /sys/class/dmi/id walks to where the link points, as on Linux',
  TIMEOUT,
  async (t) => {
    const kernel = await booted(t, ['wasm-bash', 'wasm-coreutils'], { dmi: DMI });
    const r = await kernel.run([`${ID}/../../../../../bin/true`], { cwd: '/' });
    assert.equal(r.status, 0, r.stderr);
    const short = await kernel.run([`${ID}/../../../../bin/true`], { cwd: '/' });
    assert.equal(short.status, 127, short.stderr);
  }
);

test('without a dmi option, /sys/class has no dmi, as before', TIMEOUT, async (t) => {
  const kernel = await booted(t, ['wasm-bash', 'wasm-coreutils']);
  const r = await kernel.run(
    [
      'bash',
      '-c',
      `ls /sys/class; cat ${ID}/bios_version; test -e /sys/devices/virtual/dmi || echo none`,
    ],
    { cwd: '/tmp', user: 'cone' }
  );
  assert.equal(r.stdout, 'tty\nnone\n');
  assert.match(r.stderr, /No such file or directory/);
});

test(
  'a dmi option the kernel would not show is refused at creation: an unknown field, a serial number, a value with a control character or over 255 characters, or not an object',
  TIMEOUT,
  async () => {
    for (const [dmi, message] of [
      [{ bios_vendor: 'ai-ecoverse', firmware: 'x' }, /not a DMI field: firmware/],
      [{ product_serial: 'A50285BI' }, /not a DMI field: product_serial/],
      [{ bios_version: '3.4.1\nextra' }, /dmi\.bios_version must be a printable string/],
      [{ bios_version: 'x'.repeat(256) }, /dmi\.bios_version must be a printable string/],
      [{ bios_version: 3 }, /dmi\.bios_version must be a printable string/],
      ['3.4.1', /dmi must be an object/],
      [['bios_version'], /dmi must be an object/],
    ]) {
      await assert.rejects(async () => createNodeKernel({ dmi }), message, JSON.stringify(dmi));
    }
  }
);
