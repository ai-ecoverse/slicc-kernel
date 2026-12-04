import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const probe = new URL('./fixtures/ttyprobe/', import.meta.url);
const TIMEOUT = { timeout: 300_000 };

const FTDI = {
  path: 'ttyUSB0',
  group: 'dialout',
  mode: 0o640,
  links: ['usb-FTDI_FT232R_USB_UART_A50285BI-if00-port0'],
  sys: {
    idVendor: 0x0403,
    idProduct: '6001',
    manufacturer: 'FTDI',
    product: 'FT232R USB UART',
    serial: 'A50285BI',
  },
};
const PICO = {
  path: 'ttyACM0',
  group: 'dialout',
  mode: 0o640,
  sys: { idVendor: '2E8A', idProduct: 5 },
};
const BARE = { path: 'ttyUSB3' };

const PORTS = [
  'import glob, os',
  'def line(*parts):',
  '    try:',
  '        with open(os.path.join(*parts)) as f:',
  '            return f.readline().strip()',
  '    except IOError:',
  '        return None',
  "for dev in sorted(glob.glob('/dev/ttyUSB*') + glob.glob('/dev/ttyACM*')):",
  '    name = os.path.basename(dev)',
  "    link = '/sys/class/tty/%s/device' % name",
  '    if not os.path.exists(link):',
  "        print(name, 'none', os.path.exists('/sys/class/tty/%s' % name))",
  '        continue',
  '    device = os.path.realpath(link)',
  "    subsystem = os.path.basename(os.path.realpath(os.path.join(device, 'subsystem')))",
  "    interface = os.path.dirname(device) if subsystem == 'usb-serial' else device",
  '    usb = os.path.dirname(interface)',
  "    vid = int(line(usb, 'idVendor'), 16)",
  "    pid = int(line(usb, 'idProduct'), 16)",
  "    count = int(line(usb, 'bNumInterfaces'))",
  "    print(name, subsystem, os.path.basename(usb), '%04X:%04X' % (vid, pid), count,",
  "          line(interface, 'bInterfaceNumber'), line(usb, 'manufacturer'), line(usb, 'product'),",
  "          line(usb, 'serial'))",
  "print(' '.join(os.listdir('/sys/class/tty')), 'sys' in os.listdir('/'))",
].join('\n');

const WRITES = [
  'import errno, os',
  "for name, step in [('open', lambda: open('/sys/class/tty/ttyUSB0/dev', 'w')),",
  "                   ('mkdir', lambda: os.mkdir('/sys/x')),",
  "                   ('unlink', lambda: os.unlink('/sys/class/tty/ttyUSB0')),",
  "                   ('rename', lambda: os.rename('/sys/bus', '/tmp/bus')),",
  "                   ('symlink', lambda: os.symlink('/tmp', '/sys/l')),",
  "                   ('chmod', lambda: os.chmod('/sys/class/tty/ttyUSB0/dev', 0o600))]:",
  '    try:',
  '        step()',
  "        print(name, 'ok')",
  '    except OSError as e:',
  '        print(name, errno.errorcode[e.errno])',
].join('\n');

const WALKER = `export default async function main(ctx) {
  const { fs } = ctx;
  const text = (bytes) => new TextDecoder().decode(bytes).trim();
  const real = async (path) => {
    let done = [];
    let todo = path.split('/').filter(Boolean);
    while (todo.length > 0) {
      const part = todo.shift();
      if (part === '..') {
        done.pop();
        continue;
      }
      const at = '/' + [...done, part].join('/');
      if ((await fs.lstat(at)).isSymbolicLink) {
        const target = await fs.readlink(at);
        if (target.startsWith('/')) done = [];
        todo = [...target.split('/').filter(Boolean), ...todo];
      } else done.push(part);
    }
    return '/' + done.join('/');
  };
  const up = (path) => path.slice(0, path.lastIndexOf('/'));
  const out = [];
  for (const name of await fs.readdir('/sys/class/tty')) {
    const link = '/sys/class/tty/' + name + '/device';
    if (!(await fs.exists(link))) {
      out.push([name, 'none', text(await fs.readFile('/sys/class/tty/' + name + '/dev'))]);
      continue;
    }
    const device = await real(link);
    const subsystem = (await real(device + '/subsystem')).split('/').pop();
    const usb = up(subsystem === 'usb-serial' ? up(device) : device);
    const handle = await ctx.open(usb + '/idProduct');
    const product = text(await handle.read(0, 64));
    await handle.close();
    out.push([
      name,
      subsystem,
      text(await fs.readFile(usb + '/idVendor')),
      product,
      text(ctx.sync.fs.readFile(up(link) + '/uevent')).split('\\n').join(','),
      (await fs.stat(usb + '/idVendor')).mode.toString(8),
    ]);
  }
  out.push((await fs.readdir('/')).includes('sys'));
  for (const step of [
    () => fs.mkdir('/sys/x'),
    () => fs.writeFile('/sys/class/tty/ttyUSB0/dev', 'x'),
    () => ctx.open('/sys/class/tty/ttyUSB0/dev', { write: true }),
    () => fs.rm('/sys/class'),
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

const QUIET = `export default async function main(ctx) {
  await ctx.fs.stat('/tmp');
  await ctx.fs.readdir('/');
  await ctx.fs.readFile('/etc/passwd');
  await ctx.write(1, 'quiet\\n');
}
`;

const FIXTURE = {
  path: 'ttyUSB4',
  sys: { idVendor: 'abcd', idProduct: '0001', product: 'fixture' },
};
const SWAPPED = {
  path: 'ttyUSB4',
  sys: { idVendor: '1234', idProduct: '0001', product: 'fixture' },
};
const MODES = [
  ['kernel', { emscripten: 'kernel' }],
  ['JSPI', { emscripten: 'kernel', blocking: 'async' }],
];
const NO_JSPI = typeof WebAssembly.Suspending !== 'function';

const PY_HEAD = [
  'import errno, os, sys, threading, time',
  "if 'thread' in sys.argv[1:]:",
  '    threading.Thread(target=lambda: None).start()',
  "p = '/sys/class/tty/ttyUSB3/dev'",
  'def ident(s):',
  '    return (s.st_ino, s.st_dev, s.st_mode, s.st_nlink, s.st_uid, s.st_gid, s.st_size, s.st_mtime_ns)',
  'def same(fd):',
  '    return ident(os.fstat(fd)) == ident(os.stat(p))',
  'def fails(step):',
  '    try:',
  '        step()',
  "        return 'ok'",
  '    except OSError as e:',
  '        return errno.errorcode[e.errno]',
];

const PY_OPENS = [
  ...PY_HEAD,
  'a = os.open(p, os.O_RDONLY)',
  'first = os.read(a, 2)',
  'b = os.open(p, os.O_RDONLY)',
  'print(first, os.read(b, 64), os.read(a, 64), os.lseek(b, 0, os.SEEK_CUR), os.lseek(a, 0, os.SEEK_CUR))',
  'print(same(a), same(b), oct(os.fstat(a).st_mode), os.fstat(a).st_nlink)',
  'os.close(b)',
  'print(os.pread(a, 64, 0), os.read(a, 64), same(a))',
  "print(fails(lambda: os.write(a, b'x')), fails(lambda: os.fchmod(a, 0o600)), fails(lambda: os.fchown(a, 1, 1)), fails(lambda: os.utime(a, (1, 1))), fails(lambda: os.open(p, os.O_RDWR)))",
  'print(same(a))',
].join('\n');

const PY_FORK = [
  ...PY_HEAD,
  'a = os.open(p, os.O_RDONLY)',
  'os.lseek(a, 2, os.SEEK_SET)',
  'pid = os.fork()',
  'if pid == 0:',
  "    print('child', os.read(a, 64), same(a), fails(lambda: os.write(a, b'x')), flush=True)",
  '    os._exit(0)',
  'os.waitpid(pid, 0)',
  "print('parent', os.lseek(a, 0, os.SEEK_CUR), os.read(a, 64), same(a), flush=True)",
  'c = os.open(p, os.O_RDONLY)',
  'r, w = os.pipe()',
  'pid = os.fork()',
  'if pid == 0:',
  '    os.close(w)',
  '    os.read(r, 1)',
  "    print('late', os.read(c, 64), same(c), flush=True)",
  '    os._exit(0)',
  'os.close(r)',
  'os.close(c)',
  "os.write(w, b'x')",
  'os.waitpid(pid, 0)',
  "print('after', os.pread(a, 64, 0), same(a))",
].join('\n');

const PY_SWAP = [
  ...PY_HEAD,
  "q = '/sys/class/tty/ttyUSB4/device/../../idVendor'",
  'a = os.open(q, os.O_RDONLY)',
  'before = ident(os.fstat(a))',
  "open('/tmp/opened', 'w').close()",
  "while not os.path.exists('/tmp/swapped'):",
  '    time.sleep(0.01)',
  'pid = os.fork()',
  'if pid == 0:',
  "    print('child', os.read(a, 64), ident(os.fstat(a)) == before, flush=True)",
  '    os._exit(0)',
  'os.waitpid(pid, 0)',
  "print('parent', os.pread(a, 64, 0), os.lseek(a, 0, os.SEEK_CUR), open(q).read().strip())",
].join('\n');

const SH_OPENS = [
  'p=/sys/class/tty/ttyUSB3/dev',
  'exec 3<$p 4<$p',
  'read -n 2 a <&3; read b <&4; read c <&3',
  'echo "$a $b $c"',
  'exec 4<&-',
  'read d <&3; echo "end $? [$d]"',
  'exec 4<$p; read e <&4; echo "again $e"',
].join('\n');

const SH_FORK = [
  'p=/sys/class/tty/ttyUSB3/dev',
  'exec 3<$p; read -n 2 x <&3',
  '( read y <&3; echo "child $y" )',
  'read z <&3; echo "parent $? [$z]"',
  'exec 4<$p; ( read g </tmp/go; read h <&4; echo "late $h" ) & exec 4<&-; echo go >/tmp/go; wait',
  'exec 6<$p; ( exec 6<&- ); read v <&6; echo "kept $v"',
].join('\n');

const SH_INHERIT = [
  'p=/sys/class/tty/ttyUSB3/dev',
  'exec 3<$p; read -n 2 x <&3',
  'stat -L -c "%i %d %f %h %u %g %s %Y" $p /dev/fd/3',
  'cat <&3; read z <&3; echo "after $? [$z]"',
  'echo x >&3',
  ': <>$p',
  'touch /dev/fd/3',
  'chmod 600 /dev/fd/3',
  'stat -L -c "%i %d %f %h %u %g %s %Y" /dev/fd/3',
].join('\n');

const SH_SWAP = [
  'q=/sys/class/tty/ttyUSB4/device/../../idVendor',
  'exec 3<$q; : >/tmp/opened',
  'while [ ! -e /tmp/swapped ]; do :; done',
  '( read v <&3; echo "child $v" )',
  'read w <$q; echo "now $w"',
].join('\n');

async function until(check) {
  const end = Date.now() + 120_000;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function swapped(kernel, run) {
  const node = await kernel.devices.add(FIXTURE);
  const done = run();
  await until(() =>
    kernel.readFile('/tmp/opened').then(
      () => true,
      () => false
    )
  );
  await node.remove();
  await kernel.devices.add(SWAPPED);
  await kernel.writeFile('/tmp/swapped', '');
  return done;
}

function counted(t) {
  const ops = new Map();
  t.after(() => setTestSyscallHook(undefined));
  setTestSyscallHook(({ op }) => ops.set(op, (ops.get(op) ?? 0) + 1));
  return (op) => ops.get(op) ?? 0;
}

async function installDir(kernel, dir, at) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(`${at}/${relative(dir, file)}`, await readFile(file));
  }
}

async function jsCommand(kernel, name, source) {
  await kernel.writeFile(
    `/node_modules/${name}/package.json`,
    JSON.stringify({ name, slicc: { commands: { [name]: { abi: 'js', module: 'main.mjs' } } } })
  );
  await kernel.writeFile(`/node_modules/${name}/main.mjs`, source);
}

async function booted(t, packages = ['wasm-bash', 'wasm-coreutils'], options = {}) {
  const kernel = await createNodeKernel({
    ...options,
    users: 'enforce',
    devices: {
      open() {
        throw new Error('no port in this test');
      },
    },
  });
  t.after(() => kernel.terminate());
  for (const name of packages) {
    await installDir(
      kernel,
      fileURLToPath(new URL(`${name}/`, modules)),
      `/node_modules/@ai-ecoverse/${name}`
    );
  }
  await installDir(kernel, fileURLToPath(probe), '/node_modules/ttyprobe');
  await jsCommand(kernel, 'syswalk', WALKER);
  await jsCommand(kernel, 'sysquiet', QUIET);
  await kernel.writeFile('/tmp/ports.py', PORTS);
  await kernel.writeFile('/tmp/writes.py', WRITES);
  await kernel.groups.add('dialout', { gid: 20 });
  const bash = (script, o = {}) => kernel.run(['bash', '-c', script], { cwd: '/tmp', ...o });
  return { kernel, bash };
}

test(
  'bash and coreutils see /sys/class/tty: a link per node, dev and uevent, and the USB ids of a node added with sys (Emscripten)',
  TIMEOUT,
  async (t) => {
    const { kernel, bash } = await booted(t);
    await kernel.devices.add(FTDI);
    await kernel.devices.add(PICO);
    await kernel.devices.add(BARE);
    const r = await bash(
      [
        'ls /sys/class/tty | tr "\\n" " "; echo',
        'readlink /sys/class/tty/ttyUSB0 /sys/class/tty/ttyACM0 /sys/class/tty/ttyUSB3',
        'cat /sys/class/tty/ttyUSB0/dev /sys/class/tty/ttyACM0/uevent',
        'd=$(readlink -f /sys/class/tty/ttyUSB0/device); echo "$d $(readlink -f "$d/subsystem")"',
        'cat "${d%/*/*}/idVendor" "${d%/*/*}/idProduct" "${d%/*/*}/manufacturer" "${d%/*/*}/product" "${d%/*/*}/serial"',
        'a=$(readlink -f /sys/class/tty/ttyACM0/device); echo "$a $(readlink -f "$a/subsystem")"',
        'cat /sys/class/tty/ttyACM0/device/../idVendor /sys/class/tty/ttyACM0/device/../idProduct "$a/bInterfaceNumber"',
        'ls /sys/class/tty/ttyUSB3/ | tr "\\n" " "; echo',
        'stat -c "%a %U %G %F" /sys /sys/class/tty/ttyUSB0/dev "${d%/*/*}/idVendor"',
        'stat -L -c "%s %F" /sys/class/tty/ttyUSB0/dev',
        'for n in $(ls /); do [ "$n" = sys ] && echo "$n"; done',
      ].join('\n')
    );
    assert.equal(r.stderr, '');
    assert.deepEqual(r.stdout.split('\n'), [
      'ttyACM0 ttyUSB0 ttyUSB3 ',
      '../../devices/platform/slicc_hcd.0/usb1/1-1/1-1:1.0/ttyUSB0/tty/ttyUSB0',
      '../../devices/platform/slicc_hcd.0/usb2/2-1/2-1:1.0/tty/ttyACM0',
      '../../devices/virtual/tty/ttyUSB3',
      '188:0',
      'MAJOR=166',
      'MINOR=0',
      'DEVNAME=ttyACM0',
      '/sys/devices/platform/slicc_hcd.0/usb1/1-1/1-1:1.0/ttyUSB0 /sys/bus/usb-serial',
      '0403',
      '6001',
      'FTDI',
      'FT232R USB UART',
      'A50285BI',
      '/sys/devices/platform/slicc_hcd.0/usb2/2-1/2-1:1.0 /sys/bus/usb',
      '2e8a',
      '0005',
      '00',
      'dev subsystem uevent ',
      '755 root root directory',
      '444 root root regular file',
      '444 root root regular file',
      '6 regular file',
      'sys',
      '',
    ]);
  }
);

test(
  "the kernel's own Emscripten imports, the Durable Object's async ones included, see the same tree",
  TIMEOUT,
  async (t) => {
    const { kernel, bash } = await booted(t, undefined, {
      emscripten: 'kernel',
      blocking: 'async',
    });
    await kernel.devices.add(FTDI);
    await kernel.devices.add(BARE);
    const r = await bash(
      [
        'ls /sys/class/tty | tr "\\n" " "',
        'd=$(readlink -f /sys/class/tty/ttyUSB0/device)',
        'cat "${d%/*/*}/idVendor" /sys/class/tty/ttyUSB0/device/../../product /sys/class/tty/ttyUSB3/dev',
        'mkdir /sys/x',
      ].join('; ')
    );
    assert.equal(r.stdout, 'ttyUSB0 ttyUSB3 0403\nFT232R USB UART\n188:3\n');
    assert.match(r.stderr, /cannot create directory ‘\/sys\/x’: Read-only file system/);
  }
);

test('a WASI walk from proc root follows links in sysfs and devfs', TIMEOUT, async (t) => {
  const { kernel, bash } = await booted(t);
  await kernel.devices.add(FTDI);
  const result = await bash(
    [
      'ttyprobe access /proc/self/root/sys/class/tty/ttyUSB0/device/../../product',
      'ttyprobe access /proc/self/root/dev/serial/by-id/usb-FTDI_FT232R_USB_UART_A50285BI-if00-port0',
    ].join('; ')
  );
  assert.deepEqual([result.status, result.stdout], [0, 'access 0\naccess 0\n'], result.stderr);
});

test(
  "pyserial's list_ports walk finds each port's subsystem, ids and strings from a WASIX python, and a WASI program lists and stats the tree",
  TIMEOUT,
  async (t) => {
    const { kernel, bash } = await booted(t, ['wasm-bash', 'wasm-coreutils', 'wasix-python']);
    await kernel.devices.add(FTDI);
    await kernel.devices.add(PICO);
    await kernel.devices.add(BARE);
    const py = await bash('python3 ports.py');
    assert.equal(py.stderr, '');
    assert.deepEqual(py.stdout.split('\n'), [
      'ttyACM0 usb 2-1 2E8A:0005 1 00 None None None',
      'ttyUSB0 usb-serial 1-1 0403:6001 1 00 FTDI FT232R USB UART A50285BI',
      'ttyUSB3 none True',
      'ttyACM0 ttyUSB0 ttyUSB3 True',
      '',
    ]);
    const wasi = await bash(
      'ttyprobe ls /sys/class/tty; ttyprobe link /sys/class/tty/ttyACM0/device; ttyprobe lstat /sys/class/tty/ttyUSB0; ttyprobe stat /sys/class/tty/ttyUSB0; ttyprobe stat /sys/class/tty/ttyUSB0/device/subsystem; ttyprobe access /sys/class/tty/ttyUSB0/device/../../idVendor'
    );
    assert.equal(wasi.stderr, '');
    assert.deepEqual(wasi.stdout.split('\n'), [
      'ttyACM0',
      'ttyUSB0',
      'ttyUSB3',
      'link ../../../2-1:1.0',
      'lstat mode=120777 uid=0 gid=0',
      'stat mode=40755 uid=0 gid=0',
      'stat mode=40755 uid=0 gid=0',
      'access 0',
      '',
    ]);
  }
);

test(
  'a JS program walks the same tree with ctx.fs, ctx.open and ctx.sync.fs, and gets EROFS for writes there',
  TIMEOUT,
  async (t) => {
    const { kernel } = await booted(t, []);
    await kernel.devices.add(FTDI);
    await kernel.devices.add(PICO);
    await kernel.devices.add(BARE);
    const r = await kernel.run(['syswalk'], { cwd: '/' });
    assert.equal(r.stderr, '');
    assert.deepEqual(JSON.parse(r.stdout), [
      ['ttyACM0', 'usb', '2e8a', '0005', 'MAJOR=166,MINOR=0,DEVNAME=ttyACM0', '100444'],
      ['ttyUSB0', 'usb-serial', '0403', '6001', 'MAJOR=188,MINOR=0,DEVNAME=ttyUSB0', '100444'],
      ['ttyUSB3', 'none', '188:3'],
      true,
      'EROFS',
      'EROFS',
      'EROFS',
      'EROFS',
    ]);
  }
);

test('removing a node removes its /sys entries in every runtime', TIMEOUT, async (t) => {
  const { kernel, bash } = await booted(t, ['wasm-bash', 'wasm-coreutils', 'wasix-python']);
  const usb = await kernel.devices.add(FTDI);
  const acm = await kernel.devices.add(PICO);
  await usb.remove();
  const left = await bash(
    'ls /sys/class/tty; ls /sys/devices/platform/slicc_hcd.0; cat /sys/class/tty/ttyUSB0/dev; python3 ports.py; ttyprobe ls /sys/class/tty'
  );
  assert.equal(
    left.stdout,
    'ttyACM0\nusb2\nttyACM0 usb 2-1 2E8A:0005 1 00 None None None\nttyACM0 True\nttyACM0\n'
  );
  assert.match(left.stderr, /cat: \/sys\/class\/tty\/ttyUSB0\/dev: No such file or directory/);
  await acm.remove();
  const none = await bash(
    'ls /sys/class/tty | wc -l; ls /sys/devices | wc -l; ttyprobe ls /sys/class/tty'
  );
  assert.deepEqual(none, { status: 0, stdout: '0\n0\n', stderr: '' });
  const js = await kernel.run(['syswalk'], { cwd: '/' });
  assert.deepEqual(JSON.parse(js.stdout).slice(0, 1), [true]);
});

test(
  '/sys is read-only to root in every runtime: writes, creates, removals, renames and mode changes fail with EROFS',
  TIMEOUT,
  async (t) => {
    const { kernel, bash } = await booted(t, ['wasm-bash', 'wasm-coreutils', 'wasix-python']);
    await kernel.devices.add(FTDI);
    const shell = await bash(
      [
        'echo x > /sys/class/tty/ttyUSB0/dev',
        'mkdir /sys/x',
        'rm /sys/class/tty/ttyUSB0',
        'chmod 600 /sys/class/tty/ttyUSB0/dev',
        'touch /sys/new',
        'ln -s /tmp /sys/l',
        'ls /sys | tr "\\n" " "',
      ].join('; ')
    );
    assert.equal(shell.stdout, 'bus class devices ');
    assert.equal(shell.stderr.match(/Read-only file system/g)?.length, 6, shell.stderr);
    const py = await bash('python3 writes.py');
    assert.equal(
      py.stdout,
      'open EROFS\nmkdir EROFS\nunlink EROFS\nrename EROFS\nsymlink EROFS\nchmod EROFS\n'
    );
  }
);

test(
  'kernel.devices.add takes sys ids as numbers or hex strings and refuses a bad sys with EINVAL',
  TIMEOUT,
  async (t) => {
    const { kernel, bash } = await booted(t);
    await kernel.devices.add({ path: 'ttyUSB1', sys: { idVendor: '0x10C4', idProduct: 'ea60' } });
    await kernel.devices.add({ path: 'ttyUSB2', sys: {} });
    const cases = [
      { sys: null },
      { sys: [] },
      { sys: 'x' },
      { sys: { idVendor: 0x10000 } },
      { sys: { idVendor: -1 } },
      { sys: { idVendor: 1.5 } },
      { sys: { idProduct: '12345' } },
      { sys: { idProduct: 'zz' } },
      { sys: { manufacturer: 7 } },
      { sys: { product: 'a\nb' } },
      { sys: { serial: 'x'.repeat(256) } },
    ];
    for (const [i, spec] of cases.entries()) {
      await assert.rejects(
        kernel.devices.add({ path: `ttyACM${i}`, ...spec }),
        { code: 'EINVAL' },
        JSON.stringify(spec)
      );
    }
    const r = await bash(
      'cat /sys/devices/platform/slicc_hcd.0/usb1/1-2/idVendor /sys/devices/platform/slicc_hcd.0/usb1/1-2/idProduct /sys/devices/platform/slicc_hcd.0/usb1/1-3/idVendor /sys/devices/platform/slicc_hcd.0/usb1/1-3/uevent; ls /sys/devices/platform/slicc_hcd.0/usb1/1-3 | tr "\\n" " "; ls /sys/class/tty | tr "\\n" " "'
    );
    assert.equal(r.stderr, '');
    assert.equal(
      r.stdout,
      '10c4\nea60\n0000\nDEVTYPE=usb_device\nPRODUCT=0/0/0\n1-3:1.0 bNumInterfaces idProduct idVendor subsystem uevent ttyUSB1 ttyUSB2 '
    );
  }
);

test(
  'programs that never touch /sys ask the kernel for no device listing, in Emscripten, WASI, WASIX and JS programs',
  TIMEOUT,
  async (t) => {
    const { kernel, bash } = await booted(t, ['wasm-bash', 'wasm-coreutils', 'wasix-python']);
    await kernel.devices.add(FTDI);
    const ops = new Map();
    t.after(() => setTestSyscallHook(undefined));
    setTestSyscallHook(({ op }) => ops.set(op, (ops.get(op) ?? 0) + 1));
    const r = await bash(
      "ls -l / >/tmp/out; cat /etc/passwd >>/tmp/out; stat /tmp >>/tmp/out; ttyprobe ls /; ttyprobe stat /tmp; python3 -c \"import os; print('sys' in os.listdir('/'))\"; sysquiet"
    );
    setTestSyscallHook(undefined);
    assert.equal(r.stderr, '');
    assert.match(r.stdout, /\nsys\nstat mode=41777 uid=0 gid=0\nTrue\nquiet\n$/);
    assert.ok(ops.size > 0);
    assert.equal(ops.get('fd-dev-nodes') ?? 0, 0, JSON.stringify([...ops]));
    setTestSyscallHook(({ op }) => ops.set(op, (ops.get(op) ?? 0) + 1));
    await bash('cat /sys/class/tty/ttyUSB0/dev >/dev/null');
    setTestSyscallHook(undefined);
    assert.ok((ops.get('fd-dev-nodes') ?? 0) > 0);
  }
);

test(
  '/sys reads the kernel boot time in every process, however late each looks (#1854)',
  TIMEOUT,
  async (t) => {
    const { bash } = await booted(t);
    const look = () =>
      bash(
        'sleep 1.2; stat -c \'%Y\' /sys /sys/class /sys/bus; while read -r key value; do if [ "$key" = btime ]; then echo "$value"; fi; done < /proc/stat'
      );
    const first = await look();
    const second = await look();
    for (const r of [first, second]) assert.equal(r.status, 0, r.stderr);
    const [a, b] = [first, second].map((r) => r.stdout.trim().split('\n'));
    const btime = a.at(-1);
    assert.deepEqual(a, [btime, btime, btime, btime]);
    assert.deepEqual(b, a);
  }
);

for (const [name, options] of [
  ['WASIX', {}],
  ['WASIX on the async host', { blocking: 'async' }],
]) {
  const skip = options.blocking !== undefined && NO_JSPI;
  test(`${name}: two opens of one /sys file are separate descriptions, a fork shares one, and each keeps the file it opened (#2473)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const { kernel } = await booted(t, ['wasix-python'], options);
    await kernel.devices.add(BARE);
    await kernel.writeFile('/tmp/opens.py', PY_OPENS);
    await kernel.writeFile('/tmp/fork.py', PY_FORK);
    await kernel.writeFile('/tmp/swap.py', PY_SWAP);
    const python = (...args) =>
      kernel.run(['python3', ...args], { cwd: '/tmp', env: { PYTHON_FORK: 'true' } });
    for (const thread of [[], ['thread']]) {
      const opens = await python('opens.py', ...thread);
      assert.equal(opens.stderr, '', thread.join());
      assert.deepEqual(opens.stdout.split('\n'), [
        "b'18' b'188:3\\n' b'8:3\\n' 6 6",
        'True True 0o100444 1',
        "b'188:3\\n' b'' True",
        'EBADF EROFS EROFS EROFS EROFS',
        'True',
        '',
      ]);
      const forks = counted(t);
      const fork = await python('fork.py', ...thread);
      setTestSyscallHook(undefined);
      assert.equal(fork.stderr, '', thread.join());
      assert.deepEqual(fork.stdout.split('\n'), [
        "child b'8:3\\n' True EBADF",
        "parent 6 b'' True",
        "late b'188:3\\n' True",
        "after b'188:3\\n' True",
        '',
      ]);
      assert.equal(forks('proc-fork'), 2, thread.join());
    }
    const forks = counted(t);
    const swap = await swapped(kernel, () => python('swap.py'));
    setTestSyscallHook(undefined);
    assert.equal(swap.stderr, '');
    assert.deepEqual(swap.stdout.split('\n'), [
      "child b'abcd\\n' True",
      "parent b'abcd\\n' 5 1234",
      '',
    ]);
    assert.equal(forks('proc-fork'), 1);
  });
}

for (const [name, options] of MODES) {
  test(`Emscripten in ${name} mode: two opens of one /sys file are separate descriptions, a fork or a spawn shares one, and each keeps the file it opened (#2473)`, {
    ...TIMEOUT,
    skip: options.blocking !== undefined && NO_JSPI,
  }, async (t) => {
    const { kernel, bash } = await booted(t, undefined, options);
    await kernel.devices.add(BARE);
    assert.deepEqual(await bash('mkfifo /tmp/go'), { status: 0, stdout: '', stderr: '' });
    const opens = await bash(SH_OPENS);
    assert.deepEqual(opens, {
      status: 0,
      stdout: '18 188:3 8:3\nend 1 []\nagain 188:3\n',
      stderr: '',
    });
    const forks = counted(t);
    const fork = await bash(SH_FORK);
    setTestSyscallHook(undefined);
    assert.deepEqual(fork, {
      status: 0,
      stdout: 'child 8:3\nparent 1 []\nlate 188:3\nkept 188:3\n',
      stderr: '',
    });
    assert.equal(forks('proc-fork'), 3);
    const inherit = await bash(SH_INHERIT);
    const lines = inherit.stdout.split('\n');
    assert.match(lines[0], /^\d+ \d+ 8124 1 0 0 6 \d+$/, inherit.stdout);
    assert.deepEqual(lines, [lines[0], lines[0], '8:3', 'after 1 []', lines[0], '']);
    assert.deepEqual(inherit.stderr.split('\n'), [
      'bash: line 5: echo: write error: Bad file descriptor',
      'bash: line 6: /sys/class/tty/ttyUSB3/dev: Read-only file system',
      "touch: cannot touch '/dev/fd/3': Read-only file system",
      "chmod: changing permissions of '/dev/fd/3': Read-only file system",
      '',
    ]);
    const swapForks = counted(t);
    const swap = await swapped(kernel, () => bash(SH_SWAP));
    setTestSyscallHook(undefined);
    assert.deepEqual(swap, { status: 0, stdout: 'child abcd\nnow 1234\n', stderr: '' });
    assert.equal(swapForks('proc-fork'), 1);
  });
}
