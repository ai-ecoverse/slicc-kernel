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
    assert.deepEqual(inherit.stderr.replace('setting times of', 'cannot touch').split('\n'), [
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

const PY_LINKS = [
  ...PY_HEAD,
  'os.chdir(sys.argv[1])',
  "for target, name in [(p, 'f'), ('../../../sys/class/tty/ttyUSB3/dev', 'r'), ('/sys/class/tty', 'd'), ('f', 'c'), ('loop', 'loop')]:",
  '    os.symlink(target, name)',
  "q = 'd/ttyUSB3/dev'",
  "print([ident(os.stat(x)) == ident(os.stat(p)) for x in ('f', 'r', q, 'c')], oct(os.lstat('f').st_mode), oct(os.lstat('d/ttyUSB3').st_mode), os.readlink('d/ttyUSB3'), os.path.realpath('c'), os.listdir('d'))",
  "a = os.open('f', os.O_RDONLY)",
  'first = os.read(a, 2)',
  'b = os.open(q, os.O_RDONLY)',
  'c = os.open(p, os.O_RDONLY)',
  'print(first, os.read(b, 64), os.read(a, 64), os.read(c, 2), [os.lseek(x, 0, os.SEEK_CUR) for x in (a, b, c)], [same(x) for x in (a, b, c)])',
  "print(fails(lambda: os.open('f', os.O_RDONLY | os.O_NOFOLLOW)), fails(lambda: os.close(os.open(q, os.O_RDONLY | os.O_NOFOLLOW))), fails(lambda: os.open('d/ttyUSB3', os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY)), fails(lambda: os.open('loop', os.O_RDONLY)), fails(lambda: os.stat('f/x')), fails(lambda: os.stat('d/ttyUSB9/dev')))",
  "print(fails(lambda: os.write(a, b'x')), fails(lambda: os.open('f', os.O_RDWR)), fails(lambda: os.open(q, os.O_WRONLY | os.O_TRUNC)), os.access('f', os.R_OK), os.access('f', os.W_OK), fails(lambda: os.chmod('f', 0o600)), fails(lambda: os.utime(q, (1, 1))))",
  "os.symlink(p, 'k0')",
  'for i in range(1, 40):',
  "    os.symlink('k%d' % (i - 1), 'k%d' % i)",
  "print(same(os.open('k38', os.O_RDONLY)), fails(lambda: os.stat('k39')), os.read(os.open('ttyUSB3/dev', os.O_RDONLY, dir_fd=os.open('d', os.O_RDONLY | os.O_DIRECTORY)), 64))",
  "os.unlink('f')",
  "os.symlink('/sys/class/tty/ttyUSB3/uevent', 'f')",
  "print(os.pread(a, 64, 0), same(a), open('c').readline().strip())",
  "os.unlink('f')",
  "open('f', 'w').write('plain')",
  "print(os.pread(a, 64, 0), same(a), open('c').read())",
].join('\n');

const PY_LINK_FORK = [
  ...PY_HEAD,
  'os.chdir(sys.argv[1])',
  "os.symlink('/sys/class/tty', 'd')",
  "a = os.open('d/ttyUSB3/dev', os.O_RDONLY)",
  'os.lseek(a, 2, os.SEEK_SET)',
  'pid = os.fork()',
  'if pid == 0:',
  "    b = os.open('d/ttyUSB3/dev', os.O_RDONLY)",
  "    print('child', os.read(a, 64), os.read(b, 2), same(a), same(b), flush=True)",
  '    os._exit(0)',
  'os.waitpid(pid, 0)',
  "print('parent', os.lseek(a, 0, os.SEEK_CUR), os.read(a, 64), same(a), flush=True)",
].join('\n');

const PY_LINK_SWAP = [
  ...PY_HEAD,
  "os.symlink('/sys/class/tty/ttyUSB4/device/../../idVendor', '/tmp/v')",
  "a = os.open('/tmp/v', os.O_RDONLY)",
  'before = ident(os.fstat(a))',
  "open('/tmp/opened', 'w').close()",
  "while not os.path.exists('/tmp/swapped'):",
  '    time.sleep(0.01)',
  'pid = os.fork()',
  'if pid == 0:',
  "    print('child', os.read(a, 64), ident(os.fstat(a)) == before, flush=True)",
  '    os._exit(0)',
  'os.waitpid(pid, 0)',
  "print('parent', os.pread(a, 64, 0), os.lseek(a, 0, os.SEEK_CUR), open('/tmp/v').read().strip())",
].join('\n');

const PY_PROBE = [
  'import errno, os, sys',
  'for x in sys.argv[1:]:',
  '    try:',
  '        print(open(x).read().strip())',
  '    except OSError as e:',
  '        print(errno.errorcode[e.errno])',
].join('\n');

const LINKED = ['/home/cone/l/f', '/home/cone/l/d/ttyUSB3/dev', '/sys/class/tty/ttyUSB3/dev'];

async function linkUsers(kernel) {
  await kernel.users.add({ name: 'cone', groups: ['sudo'] });
  await kernel.users.add({ name: 'dot' });
  await kernel.writeFile('/etc/sudoers.d/cone', 'NOPASSWD cone Cmnd *\n');
  await kernel.chmod('/etc/sudoers.d/cone', 0o440);
  await kernel.writeFile('/tmp/probe.py', PY_PROBE);
}

for (const [name, options] of [
  ['WASIX', {}],
  ['WASIX on the async host', { blocking: 'async' }],
]) {
  test(`${name}: a link into /sys, as the file or a directory on the way, opens and stats the file it resolves to, with the walk's permissions (#2493)`, {
    ...TIMEOUT,
    skip: options.blocking !== undefined && NO_JSPI,
  }, async (t) => {
    const { kernel } = await booted(t, ['wasix-python'], options);
    await kernel.devices.add(BARE);
    await linkUsers(kernel);
    await kernel.writeFile('/tmp/links.py', PY_LINKS);
    await kernel.writeFile('/tmp/linkfork.py', PY_LINK_FORK);
    await kernel.writeFile('/tmp/linkswap.py', PY_LINK_SWAP);
    const cone = (...args) =>
      kernel.run(['python3', ...args], {
        cwd: '/home/cone',
        user: 'cone',
        env: { PYTHON_FORK: 'true' },
      });
    for (const thread of [[], ['thread']]) {
      const at = `/home/cone/${thread.length}`;
      assert.equal(
        (await cone('-c', `import os; os.mkdir('${at}'); os.mkdir('${at}f')`)).status,
        0
      );
      const links = await cone('/tmp/links.py', at, ...thread);
      assert.equal(links.stderr, '', thread.join());
      assert.deepEqual(links.stdout.split('\n'), [
        "[True, True, True, True] 0o120777 0o120777 ../../devices/virtual/tty/ttyUSB3 /sys/devices/virtual/tty/ttyUSB3/dev ['ttyUSB3']",
        "b'18' b'188:3\\n' b'8:3\\n' b'18' [6, 6, 2] [True, True, True]",
        'ELOOP ok ELOOP ELOOP ENOTDIR ENOENT',
        'EBADF EROFS EROFS True False EROFS EROFS',
        "True ELOOP b'188:3\\n'",
        "b'188:3\\n' True MAJOR=188",
        "b'188:3\\n' True plain",
        '',
      ]);
      const forks = counted(t);
      const fork = await cone('/tmp/linkfork.py', `${at}f`, ...thread);
      setTestSyscallHook(undefined);
      assert.equal(fork.stderr, '', thread.join());
      assert.deepEqual(fork.stdout.split('\n'), [
        "child b'8:3\\n' b'18' True True",
        "parent 6 b'' True",
        '',
      ]);
      assert.equal(forks('proc-fork'), 1, thread.join());
    }
    const forks = counted(t);
    const swap = await swapped(kernel, () => cone('/tmp/linkswap.py'));
    setTestSyscallHook(undefined);
    assert.equal(swap.stderr, '');
    assert.deepEqual(swap.stdout.split('\n'), [
      "child b'abcd\\n' True",
      "parent b'abcd\\n' 5 1234",
      '',
    ]);
    assert.equal(forks('proc-fork'), 1);
    const made = await cone(
      '-c',
      "import os; os.mkdir('l'); os.symlink('/sys/class/tty/ttyUSB3/dev', 'l/f'); os.symlink('/sys/class/tty', 'l/d'); os.chmod('.', 0o700)"
    );
    assert.equal(made.status, 0, made.stderr);
    const dot = await kernel.run(['python3', '/tmp/probe.py', ...LINKED], {
      cwd: '/',
      user: 'dot',
    });
    assert.deepEqual(dot, { status: 0, stdout: 'EACCES\nEACCES\n188:3\n', stderr: '' });
    if (options.blocking) return;
    const sudo = await kernel.run(['sudo', 'python3', '/tmp/probe.py', ...LINKED], {
      cwd: '/',
      user: 'cone',
    });
    assert.deepEqual(sudo, { status: 0, stdout: 'EACCES\nEACCES\n188:3\n', stderr: '' });
  });
}

const SH_LINK_READS = [
  'p=/sys/class/tty/ttyUSB3/dev; q=d/ttyUSB3/dev; mkdir w; cd w',
  'ln -s $p f; ln -s ../../../sys/class/tty/ttyUSB3/dev r; ln -s /sys/class/tty d; ln -s f c; ln -s loop loop',
  'cat f r $q c',
  'stat -L -c "%i %d %f %h %u %g %s %Y" f r $q c $p | uniq | wc -l',
  'stat -c %F f d/ttyUSB3; readlink d/ttyUSB3; readlink -f c; ls d',
  'exec 3<f 4<$q 5<$p; read -n 2 a <&3; read b <&4; read c <&3; read -n 2 e <&5; echo "$a $b $c $e"',
];

const LINK_READS = [
  '188:3',
  '188:3',
  '188:3',
  '188:3',
  '1',
  'symbolic link',
  'symbolic link',
  '../../devices/virtual/tty/ttyUSB3',
  '/sys/devices/virtual/tty/ttyUSB3/dev',
  'ttyUSB3',
  '18 188:3 8:3 18',
];

const SH_LINKS = [
  ...SH_LINK_READS,
  'ttyprobe stat f; ttyprobe lstat f; ttyprobe ls d; ttyprobe link d/ttyUSB3; ttyprobe access $q; ttyprobe nofollow f; ttyprobe nofollow $q',
  'stat -L -c "%i %d %f %h %u %g %s %Y" /dev/fd/3 /dev/fd/4 $p | uniq | wc -l',
  'cat loop; cat f/x; cat d/ttyUSB9/dev; echo x >f; : <>$q; chmod 600 f; touch $q',
  '[ -r f ] && echo readable; [ -w f ] || echo unwritable',
  'exec 6<f; read -n 2 m <&6; ln -sfn /sys/class/tty/ttyUSB3/uevent f; read -r j <c; read k <&6; echo "relinked $j $k"',
  'rm f; echo plain >f; read l <c; echo "replaced $l $(cat /dev/fd/6)"',
].join('\n');

const SH_LINK_FORK = [
  'exec 3<v/d/ttyUSB3/dev; read -n 2 g <&3',
  '( read h <&3; read -n 2 o <v/d/ttyUSB3/dev; echo "child $h $o" ); read i <&3; echo "parent $? [$i]"',
].join('\n');

const SH_LINK_SWAP = [
  'exec 3</tmp/v; : >/tmp/opened',
  'while [ ! -e /tmp/swapped ]; do :; done',
  '( read v <&3; echo "child $v" )',
  'read w </tmp/v; echo "now $w"',
].join('\n');

for (const [name, options] of MODES) {
  test(`Emscripten in ${name} mode: a link into /sys, as the file or a directory on the way, opens and stats the file it resolves to, with the walk's permissions (#2493)`, {
    ...TIMEOUT,
    skip: options.blocking !== undefined && NO_JSPI,
  }, async (t) => {
    const { kernel } = await booted(t, undefined, options);
    await kernel.devices.add(BARE);
    await linkUsers(kernel);
    const as = (user, script, cwd = `/home/${user}`) =>
      kernel.run(['bash', '-c', script], { cwd, user });
    const links = await as('cone', SH_LINKS);
    assert.deepEqual(links.stdout.split('\n'), [
      ...LINK_READS,
      'stat mode=100444 uid=0 gid=0',
      'lstat mode=120777 uid=1000 gid=1000',
      'ttyUSB3',
      'link ../../devices/virtual/tty/ttyUSB3',
      'access 0',
      'nofollow Symbolic link loop',
      'nofollow opened',
      '1',
      'readable',
      'unwritable',
      'relinked MAJOR=188 8:3',
      'replaced plain 188:3',
      '',
    ]);
    assert.deepEqual(links.stderr.replace('setting times of', 'cannot touch').split('\n'), [
      'cat: loop: Symbolic link loop',
      'cat: f/x: Not a directory',
      'cat: d/ttyUSB9/dev: No such file or directory',
      'bash: line 9: f: Read-only file system',
      'bash: line 9: d/ttyUSB3/dev: Read-only file system',
      "chmod: changing permissions of 'f': Read-only file system",
      "touch: cannot touch 'd/ttyUSB3/dev': Read-only file system",
      '',
    ]);
    const setup =
      'mkdir v && ln -s /sys/class/tty v/d && ln -s /sys/class/tty/ttyUSB4/device/../../idVendor /tmp/v';
    assert.equal((await as('cone', setup)).status, 0);
    const forks = counted(t);
    const fork = await as('cone', SH_LINK_FORK);
    setTestSyscallHook(undefined);
    assert.deepEqual(fork, { status: 0, stdout: 'child 8:3 18\nparent 1 []\n', stderr: '' });
    assert.equal(forks('proc-fork'), 1);
    const swapForks = counted(t);
    const swap = await swapped(kernel, () => as('cone', SH_LINK_SWAP));
    setTestSyscallHook(undefined);
    assert.deepEqual(swap, { status: 0, stdout: 'child abcd\nnow 1234\n', stderr: '' });
    assert.equal(swapForks('proc-fork'), 1);
    const made = await as(
      'cone',
      'mkdir l && ln -s /sys/class/tty/ttyUSB3/dev l/f && ln -s /sys/class/tty l/d && chmod 700 .'
    );
    assert.equal(made.status, 0, made.stderr);
    const denied = [
      'cat: /home/cone/l/f: Permission denied',
      'cat: /home/cone/l/d/ttyUSB3/dev: Permission denied',
      '',
    ].join('\n');
    const dot = await as('dot', `for x in ${LINKED.join(' ')}; do cat $x; done`, '/');
    assert.deepEqual([dot.stdout, dot.stderr], ['188:3\n', denied]);
    if (options.blocking) return;
    const sudo = await as('cone', `for x in ${LINKED.join(' ')}; do sudo cat $x; done`, '/');
    assert.deepEqual([sudo.stdout, sudo.stderr], ['188:3\n', denied]);
  });
}

test(
  'bash in its glue, a control: the same links into /sys read and stat as their /sys files',
  TIMEOUT,
  async (t) => {
    const { kernel } = await booted(t);
    await kernel.devices.add(BARE);
    await kernel.users.add({ name: 'cone' });
    const r = await kernel.run(['bash', '-c', SH_LINK_READS.join('\n')], {
      cwd: '/home/cone',
      user: 'cone',
    });
    assert.deepEqual(r, { status: 0, stdout: `${LINK_READS.join('\n')}\n`, stderr: '' });
  }
);

const PY_SHADOWED = [
  'import errno, os, sys, threading',
  "if 'thread' in sys.argv[2:]:",
  '    threading.Thread(target=lambda: None).start()',
  "p = '/sys/class/tty/ttyUSB3/'",
  'def r(step):',
  '    try:',
  '        v = step()',
  "        return 'ok' if v is None else v",
  '    except OSError as e:',
  '        return errno.errorcode[e.errno]',
  'def seen(x, name):',
  '    fd = os.open(x, os.O_RDONLY)',
  '    s, t, d = os.fstat(fd), os.stat(x), os.stat(p + name)',
  '    data = os.read(fd, 64)',
  '    os.close(fd)',
  "    return (data.split()[0].decode(), oct(s.st_mode), s.st_uid, data == open(p + name, 'rb').read(), s.st_mode == t.st_mode == d.st_mode, s.st_ino == t.st_ino == d.st_ino)",
  'os.chdir(sys.argv[1])',
  "for x, name in (('f', 'dev'), ('r', 'dev'), ('d/ttyUSB3/dev', 'dev'), ('u', 'uevent')):",
  '    print(x, *seen(x, name))',
  "print(r(lambda: os.stat('x')), r(lambda: os.open('d/ttyUSB3/extra', os.O_RDONLY)), os.path.exists('x'), os.path.lexists(p + 'extra'), sorted(os.listdir('d/ttyUSB3')), os.listdir('d'))",
  "print(oct(os.lstat('d/ttyUSB3').st_mode), os.readlink('d/ttyUSB3'), os.path.realpath('f'), os.access('f', os.R_OK), os.access('f', os.W_OK), os.access('d/ttyUSB3/dev', os.W_OK))",
  "print(r(lambda: os.open('f', os.O_RDONLY | os.O_NOFOLLOW)), r(lambda: os.close(os.open('d/ttyUSB3/dev', os.O_RDONLY | os.O_NOFOLLOW))), r(lambda: os.stat('d/ttyUSB9/dev')), r(lambda: os.stat('f/x')), r(lambda: os.stat('loop')), open('o/passwd').readline().split(':')[0])",
  "print(*[r(lambda: os.close(os.open(x, flags, 0o644))) for x in ('f', 'd/ttyUSB3/dev') for flags in (os.O_WRONLY, os.O_RDWR, os.O_WRONLY | os.O_TRUNC)])",
  "print(*[r(lambda: os.close(os.open(x, flags, 0o644))) for x in ('u', 'd/ttyUSB3/uevent') for flags in (os.O_WRONLY, os.O_WRONLY | os.O_CREAT, os.O_RDWR)])",
  "print(*[r(lambda: os.close(os.open(x, flags, 0o644))) for x in ('n', 'd/ttyUSB3/m') for flags in (os.O_WRONLY | os.O_CREAT, os.O_RDONLY | os.O_CREAT, os.O_WRONLY | os.O_CREAT | os.O_EXCL)])",
  "print(r(lambda: os.mkdir('d/ttyUSB3/z')), r(lambda: os.unlink('d/ttyUSB3/dev')), r(lambda: os.rename('d/ttyUSB3/dev', 'gone')), r(lambda: os.rename('plain', 'd/ttyUSB3/plain')), r(lambda: os.symlink('/tmp', 'd/ttyUSB3/sl')), r(lambda: os.link('plain', 'd/ttyUSB3/h')))",
  "print(r(lambda: os.chmod('f', 0o600)), r(lambda: os.utime('f', (1, 1))), r(lambda: os.chown('f', os.getuid(), os.getgid())), r(lambda: os.truncate('f', 0)))",
].join('\n');

const SHADOWED = [
  'f 188:3 0o100444 0 True True True',
  'r 188:3 0o100444 0 True True True',
  'd/ttyUSB3/dev 188:3 0o100444 0 True True True',
  'u MAJOR=188 0o100444 0 True True True',
  "ENOENT ENOENT False False ['dev', 'subsystem', 'uevent'] ['ttyUSB3']",
  '0o120777 ../../devices/virtual/tty/ttyUSB3 /sys/devices/virtual/tty/ttyUSB3/dev True False False',
  'ELOOP ok ENOENT ENOTDIR ELOOP root',
  'EROFS EROFS EROFS EROFS EROFS EROFS',
  'EROFS EROFS EROFS EROFS EROFS EROFS',
  'EROFS EROFS EEXIST EROFS EROFS EROFS',
  'EROFS EROFS EROFS EROFS EROFS EROFS',
  'EROFS EROFS EROFS EROFS',
  '',
];

const SH_SHADOWED = [
  'cd "$1"; p=/sys/class/tty/ttyUSB3',
  'for x in f d/ttyUSB3/dev u; do read -r v <$x; echo "$x $v $(stat -L -c "%f %u" $x)"; done',
  'stat -L -c %i f d/ttyUSB3/dev $p/dev | uniq | wc -l',
  'cat x; ls d/ttyUSB3 | tr "\\n" " "; echo',
  '[ -w f ] || echo unwritable',
  ': >f; : >>n; : <>d/ttyUSB3/dev; : >>u; : <>d/ttyUSB3/uevent; mkdir d/ttyUSB3/z; rm -f d/ttyUSB3/dev; chmod 600 f; touch f; ln -s /tmp d/ttyUSB3/sl; mv plain d/ttyUSB3/',
].join('\n');

const SH_SHOWN = [
  'f 188:3 8124 0',
  'd/ttyUSB3/dev 188:3 8124 0',
  'u MAJOR=188 8124 0',
  '1',
  'dev subsystem uevent ',
  'unwritable',
  '',
];

const SH_REFUSED = [
  'cat: x: No such file or directory',
  'bash: line 6: f: Read-only file system',
  'bash: line 6: n: Read-only file system',
  'bash: line 6: d/ttyUSB3/dev: Read-only file system',
  'bash: line 6: u: Read-only file system',
  'bash: line 6: d/ttyUSB3/uevent: Read-only file system',
  'mkdir: cannot create directory ‘d/ttyUSB3/z’: Read-only file system',
  "rm: cannot remove 'd/ttyUSB3/dev': Read-only file system",
  "chmod: changing permissions of 'f': Read-only file system",
  "touch: cannot touch 'f': Read-only file system",
  "ln: failed to create symbolic link 'd/ttyUSB3/sl': Read-only file system",
  "mv: inter-device move failed: 'plain' to 'd/ttyUSB3/plain'; unable to remove target: Read-only file system",
  '',
];

const LINKS_TO = [
  ['/sys/class/tty/ttyUSB3/dev', 'f'],
  ['../../../sys/class/tty/ttyUSB3/dev', 'r'],
  ['/sys/class/tty/ttyUSB3/uevent', 'u'],
  ['/sys/class/tty/ttyUSB3/extra', 'x'],
  ['/sys/class/tty/ttyUSB3/new', 'n'],
  ['/sys/class/tty', 'd'],
  ['/etc', 'o'],
  ['loop', 'loop'],
];

async function shadowed(kernel, physical = true) {
  await kernel.devices.add(BARE);
  await kernel.users.add({ name: 'cone' });
  await kernel.users.add({ name: 'dot' });
  if (physical) {
    await kernel.writeFile('/sys/class/tty/ttyUSB3/dev', 'physical\n');
    await kernel.writeFile('/sys/class/tty/ttyUSB3/extra', 'extra\n');
  }
  await kernel.writeFile('/tmp/shadowed.py', PY_SHADOWED);
  await kernel.writeFile('/tmp/probe.py', PY_PROBE);
  const links = (at) =>
    `import os; os.makedirs('${at}'); open('${at}/plain', 'w').close(); [os.symlink(t, '${at}/' + l) for t, l in ${JSON.stringify(LINKS_TO)}]`;
  return async (user, at, cwd = '/') => {
    const as = (argv) => kernel.run(argv, { cwd, ...(user && { user }) });
    const made = await as(['python3', '-c', links(at)]);
    assert.equal(made.status, 0, made.stderr);
    return as;
  };
}

async function untouched(kernel) {
  const physical = async (name) =>
    new TextDecoder().decode(await kernel.readFile(`/sys/class/tty/ttyUSB3/${name}`));
  assert.deepEqual([await physical('dev'), await physical('extra')], ['physical\n', 'extra\n']);
  for (const name of ['new', 'm', 'z', 'sl', 'plain', 'h', 'dev2']) {
    await assert.rejects(kernel.readFile(`/sys/class/tty/ttyUSB3/${name}`), { code: 'ENOENT' });
  }
}

for (const [name, options] of [
  ['WASIX', {}],
  ['WASIX on the async host', { blocking: 'async' }],
]) {
  test(`${name}, with a physical /sys on the root file system: a link into /sys reaches the generated tree whatever the root holds there, and every change through it is EROFS, for root too (#2500)`, {
    ...TIMEOUT,
    skip: options.blocking !== undefined && NO_JSPI,
  }, async (t) => {
    const { kernel } = await booted(t, ['wasix-python'], options);
    const made = await shadowed(kernel);
    for (const [user, at] of [
      ['cone', '/home/cone/p'],
      [undefined, '/root/p'],
    ]) {
      const as = await made(user, at);
      for (const thread of [[], ['thread']]) {
        const py = await as(['python3', '/tmp/shadowed.py', at, ...thread]);
        assert.equal(py.stderr, '', `${at} ${thread}`);
        assert.deepEqual(py.stdout.split('\n'), SHADOWED, `${at} ${thread}`);
      }
    }
    await untouched(kernel);
    const cone = await made('cone', '/home/cone/l', '/home/cone');
    assert.equal((await cone(['python3', '-c', "import os; os.chmod('.', 0o700)"])).status, 0);
    const dot = await kernel.run(
      [
        'python3',
        '/tmp/probe.py',
        '/home/cone/l/f',
        '/home/cone/l/d/ttyUSB3/dev',
        '/sys/class/tty/ttyUSB3/dev',
      ],
      { cwd: '/', user: 'dot' }
    );
    assert.deepEqual(dot, { status: 0, stdout: 'EACCES\nEACCES\n188:3\n', stderr: '' });
  });
}

for (const [name, options] of MODES) {
  test(`Emscripten in ${name} mode, with a physical /sys on the root file system: a link into /sys reaches the generated tree whatever the root holds there, and every change through it is EROFS, for root too (#2500)`, {
    ...TIMEOUT,
    skip: options.blocking !== undefined && NO_JSPI,
  }, async (t) => {
    const { kernel } = await booted(t, ['wasm-bash', 'wasm-coreutils', 'wasix-python'], options);
    const made = await shadowed(kernel);
    for (const [user, at] of [
      ['cone', '/home/cone/p'],
      [undefined, '/root/p'],
    ]) {
      const as = await made(user, at);
      const sh = await as(['bash', '-c', SH_SHADOWED, 'bash', at]);
      assert.deepEqual(sh.stdout.split('\n'), SH_SHOWN, at);
      const refused = sh.stderr.replace("touch: setting times of 'f'", "touch: cannot touch 'f'");
      assert.deepEqual(refused.split('\n'), SH_REFUSED, at);
    }
    await untouched(kernel);
  });
}

test(
  'bash in its glue, a control: a physical /sys on the root file system changes nothing a link into /sys reaches',
  TIMEOUT,
  async (t) => {
    const seen = [];
    for (const physical of [false, true]) {
      const { kernel } = await booted(t, ['wasm-bash', 'wasm-coreutils', 'wasix-python']);
      const made = await shadowed(kernel, physical);
      const runs = [];
      for (const [user, at] of [
        ['cone', '/home/cone/p'],
        [undefined, '/root/p'],
      ]) {
        const as = await made(user, at);
        const sh = await as(['bash', '-c', SH_SHADOWED, 'bash', at]);
        assert.deepEqual(sh.stdout.split('\n').slice(0, 5), SH_SHOWN.slice(0, 5), at);
        runs.push(sh);
      }
      if (physical) await untouched(kernel);
      seen.push(runs);
    }
    assert.deepEqual(seen[1], seen[0]);
  }
);

const QUIET_PY =
  "import os\nfor _ in range(50):\n    os.stat('/tmp')\nopen('/etc/passwd').read()\n";
const QUIET_SH = 'for i in 1 2 3; do test -e /tmp; done; read -r x </etc/passwd';

function asked(t) {
  const seen = [];
  t.after(() => setTestSyscallHook(undefined));
  setTestSyscallHook(({ op, pid, path, request }) => {
    if (op === 'path-request') seen.push({ pid, path, request });
  });
  return seen;
}

for (const [name, options, argv] of [
  ['WASIX', {}, ['python3', '-c', QUIET_PY]],
  ['WASIX on the async host', { blocking: 'async' }, ['python3', '-c', QUIET_PY]],
  ...MODES.map(([mode, o]) => [`Emscripten in ${mode} mode`, o, ['bash', '-c', QUIET_SH]]),
]) {
  test(`${name}: a program that never looks at /proc or /sys asks the kernel once whether the root file system has a physical /proc or /sys, in one request for both (#2500)`, {
    ...TIMEOUT,
    skip: options.blocking !== undefined && NO_JSPI,
  }, async (t) => {
    const { kernel } = await booted(t, ['wasm-bash', 'wasm-coreutils', 'wasix-python'], options);
    const seen = asked(t);
    const r = await kernel.run(argv, { cwd: '/' });
    setTestSyscallHook(undefined);
    assert.deepEqual(r, { status: 0, stdout: '', stderr: '' });
    const pids = [...new Set(seen.map(({ pid }) => pid))];
    assert.equal(pids.length, 1, JSON.stringify(pids));
    const probes = seen.filter(
      ({ path, request }) =>
        request === 'tops' ||
        (['stat', 'lstat', 'exists'].includes(request) && ['/proc', '/sys'].includes(path))
    );
    assert.deepEqual(probes, [{ pid: pids[0], path: '/', request: 'tops' }]);
  });
}

const TOP_LINKS = [
  ['/proc/version', 'pv'],
  ['/sys/class/tty/ttyUSB3/dev', 'sd'],
  ['/sys/class/tty/ttyUSB3/new', 'sn'],
];

const PY_TOPS = [
  'import errno, os, sys',
  'def changed(step):',
  '    try:',
  '        step()',
  "        return 'ok'",
  '    except OSError as e:',
  '        return errno.errorcode[e.errno]',
  'os.chdir(sys.argv[1])',
  "print(oct(os.stat('pv').st_mode), open('sd').read().strip(), changed(lambda: os.chmod('pv', 0o644)), changed(lambda: os.close(os.open('sn', os.O_WRONLY | os.O_CREAT, 0o644))))",
].join('\n');

const SH_TOPS = [
  'cd "$1"; read -r d <sd; echo "$(stat -L -c %a pv) $d"',
  'chmod 644 pv; : >sn',
].join('\n');

const SHAPES = [
  ['no physical /proc or /sys', async () => {}, 'ENOENT'],
  [
    'a physical /proc and /sys that are directories',
    async (kernel) => {
      await kernel.writeFile('/proc/version', 'PHYSICAL\n');
      await kernel.writeFile('/sys/class/tty/ttyUSB3/dev', 'physical\n');
    },
    'EROFS',
  ],
  [
    'a physical /proc and /sys that are regular files',
    async (kernel) => {
      await kernel.writeFile('/proc', 'PHYSICAL\n');
      await kernel.writeFile('/sys', 'physical\n');
    },
    'EROFS',
  ],
];

const SHOWN = {
  ENOENT: 'No such file or directory',
  EROFS: 'Read-only file system',
};

for (const [name, options] of [
  ['WASIX', {}],
  ['WASIX on the async host', { blocking: 'async' }],
  ...MODES,
]) {
  const python = !name.startsWith('WASIX') ? false : true;
  const route = python ? name : `Emscripten in ${name} mode`;
  test(`${route}: through a link, the generated /proc and /sys answer whatever the root file system has at those names, and a change through a link is EROFS once the root has the name, as a directory or a file, also when the caller may search / but not list it (#2500)`, {
    ...TIMEOUT,
    skip: options.blocking !== undefined && NO_JSPI,
  }, async (t) => {
    for (const [shape, make, refused] of SHAPES) {
      const { kernel } = await booted(t, ['wasm-bash', 'wasm-coreutils', 'wasix-python'], options);
      await kernel.devices.add(BARE);
      await kernel.users.add({ name: 'cone' });
      await make(kernel);
      await kernel.chmod('/', 0o711);
      for (const [user, at] of [
        ['cone', '/home/cone/t'],
        [undefined, '/root/t'],
      ]) {
        const as = (argv) => kernel.run(argv, { cwd: '/', ...(user && { user }) });
        const links = `import os; os.mkdir('${at}'); [os.symlink(a, '${at}/' + b) for a, b in ${JSON.stringify(TOP_LINKS)}]`;
        assert.equal((await as(['python3', '-c', links])).status, 0, `${shape} ${at}`);
        const listed = await as([
          'python3',
          '-c',
          "import errno, os\ntry:\n    os.listdir('/')\nexcept OSError as e:\n    print(e.errno == errno.EACCES)",
        ]);
        assert.equal(listed.stdout, user ? 'True\n' : '', `${shape} ${at}`);
        if (python) {
          const py = await as(['python3', '-c', PY_TOPS, at]);
          assert.deepEqual(
            [py.stdout, py.stderr],
            [`0o100444 188:3 EROFS ${refused}\n`, ''],
            `${shape} ${at}`
          );
        } else {
          const sh = await as(['bash', '-c', SH_TOPS, 'bash', at]);
          assert.deepEqual(
            [sh.stdout, sh.stderr],
            [
              '444 188:3\n',
              `chmod: changing permissions of 'pv': Read-only file system\nbash: line 2: sn: ${SHOWN[refused]}\n`,
            ],
            `${shape} ${at}`
          );
        }
      }
      for (const path of ['/sys/class/tty/ttyUSB3/new']) {
        await assert.rejects(kernel.readFile(path), undefined, `${shape} ${path}`);
      }
    }
  });
}

const JS_LINKS = `export default async function main(ctx) {
  const { fs } = ctx;
  const base = ctx.argv[1];
  const at = (n) => base + '/' + n;
  const text = (b) => new TextDecoder().decode(b).trim();
  const id = (s) => [s.ino, s.mode, s.size, s.uid, s.gid, s.isFile, s.isDirectory].join(':');
  const code = async (step) => {
    try {
      await step();
      return 'ok';
    } catch (e) {
      return e.code;
    }
  };
  const p = '/sys/class/tty/ttyUSB3/dev';
  const c = '/proc/self/comm';
  await fs.mkdir(base, { recursive: true });
  for (const [t, n] of [
    [p, 'f'],
    ['../../../sys/class/tty/ttyUSB3/dev', 'r'],
    ['/sys/class/tty', 'd'],
    [c, 'pc'],
    ['/proc', 'pd'],
    ['f', 'chain'],
    ['loop', 'loop'],
    ['/sys/class/tty/ttyUSB3/new', 'n'],
    ['/etc', 'o'],
  ])
    await fs.symlink(t, at(n));
  for (let i = 0; i <= 40; i++) {
    await fs.symlink(i === 0 ? p : 'k' + (i - 1), at('k' + i));
    await fs.symlink(i === 0 ? '/sys/devices/virtual/tty/ttyUSB3/dev' : 'j' + (i - 1), at('j' + i));
  }
  const out = [];
  const direct = id(await fs.stat(p));
  const sys = ['f', 'r', 'd/ttyUSB3/dev', 'chain'].map(at);
  const proc = ['pc', 'pd/self/comm'].map(at);
  const ids = [];
  for (const x of sys) ids.push(id(await fs.stat(x)) === direct);
  for (const x of proc) ids.push(id(await fs.stat(x)) === id(await fs.stat(c)));
  for (const x of sys) ids.push(id(ctx.sync.fs.stat(x)) === direct);
  out.push(ids.join(' '));
  const comm = text(await fs.readFile(c));
  out.push(
    [
      text(await fs.readFile(at('f'))),
      text(await fs.readFile(at('d/ttyUSB3/dev'))),
      text(ctx.sync.fs.readFile(at('chain'))),
      text(await fs.readFile(at('pc'))) === comm,
      text(ctx.sync.fs.readFile(at('pd/self/comm'))) === comm,
    ].join(' ')
  );
  out.push(
    [
      (await fs.lstat(at('d/ttyUSB3'))).isSymbolicLink,
      await fs.readlink(at('d/ttyUSB3')),
      ctx.sync.fs.readlink(at('d/ttyUSB3')),
      (await fs.lstat(at('f'))).isSymbolicLink,
      await fs.readlink(at('f')),
      (await fs.readdir(at('d'))).join(','),
      (await fs.readdir(at('pd'))).join(',') === (await fs.readdir('/proc')).join(','),
      await fs.exists(at('f')),
      await fs.exists(at('pc')),
      await fs.exists(at('d/ttyUSB9')),
      ctx.sync.fs.exists(at('d/ttyUSB3/uevent')),
    ].join(' ')
  );
  const a = await ctx.open(at('f'));
  const b = await ctx.open(p);
  const s = ctx.sync.open(at('pc'));
  out.push(
    [a.fd, b.fd, s.fd, text(await a.read(0, 64)), text(await b.read(0, 64)), (await a.size()) === (await b.size()), text(s.read(0, 64)) === comm].join(' ')
  );
  await fs.unlink(at('f'));
  await fs.symlink('/sys/class/tty/ttyUSB3/uevent', at('f'));
  const later = await ctx.open(at('f'));
  out.push([text(await a.read(0, 64)), text(await later.read(0, 9))].join(' '));
  await a.close();
  await b.close();
  await later.close();
  s.close();
  out.push(
    [
      await code(() => fs.stat(at('d/ttyUSB9/dev'))),
      await code(() => fs.stat(at('f/x'))),
      await code(() => fs.stat(at('loop'))),
      await code(() => fs.readFile(at('pd/self/nothing'))),
      await code(() => fs.stat(at('missing'))),
    ].join(' ')
  );
  out.push(
    [
      await code(() => fs.writeFile(at('f'), 'x')),
      await code(() => ctx.open(at('d/ttyUSB3/dev'), { write: true })),
      await code(() => ctx.open(at('pc'), { append: true })),
      await code(() => ctx.sync.fs.writeFile(at('chain'), 'x')),
      await code(() => ctx.open(at('n'), { write: true, create: true })),
      await code(() => fs.chmod(at('f'), 0o600)),
    ].join(' ')
  );
  const { sync } = ctx;
  const calls = () => Number(text(sync.fs.readFile('/proc/sys/kernel/slicc_fs_calls')));
  const span = (op) => {
    const before = calls();
    try {
      op();
    } catch {}
    return calls() - before;
  };
  const idle = span(() => {});
  const cost = (op) => span(op) - idle;
  out.push(
    [
      cost(() => sync.fs.stat(at('gone'))),
      cost(() => sync.fs.lstat(at('gone'))),
      cost(() => sync.fs.readFile(at('gone'))),
      cost(() => sync.fs.exists(at('gone'))),
      cost(() => sync.fs.readdir(at('gone'))),
      cost(() => sync.fs.readlink(at('gone'))),
      cost(() => sync.fs.stat(at('o/gone'))),
      cost(() => sync.fs.stat(at('f'))),
      cost(() => sync.fs.stat(at('k40'))),
    ].join(' ')
  );
  out.push(
    [
      text(sync.fs.readFile(at('k38'))),
      await code(() => fs.stat(at('k39'))),
      await code(() => fs.readFile(at('k39'))),
      text(sync.fs.readFile(at('j39'))),
      (await fs.stat(at('j39'))).ino === (await fs.stat('/sys/devices/virtual/tty/ttyUSB3/dev')).ino,
      await code(() => fs.stat(at('k40'))),
      sync.fs.exists(at('gone')),
    ].join(' ')
  );
  await ctx.write(1, out.join('\\n') + '\\n');
}
`;

const JS_PROBE = `export default async function main(ctx) {
  const out = [];
  for (const x of ctx.argv.slice(1)) {
    try {
      out.push(new TextDecoder().decode(await ctx.fs.readFile(x)).trim());
    } catch (e) {
      out.push(e.code);
    }
  }
  await ctx.write(1, out.join('\\n') + '\\n');
}
`;

test(
  "JS programs follow a link from elsewhere into /sys or /proc, with the walk's permissions, and get the direct path's identity and snapshot handle (#2501)",
  TIMEOUT,
  async (t) => {
    const { kernel } = await booted(t, []);
    await kernel.devices.add(BARE);
    await linkUsers(kernel);
    await jsCommand(kernel, 'jslinks', JS_LINKS);
    await jsCommand(kernel, 'jsprobe', JS_PROBE);
    for (const [user, at] of [
      ['cone', '/home/cone/w'],
      [undefined, '/root/w'],
    ]) {
      const r = await kernel.run(['jslinks', at], { cwd: '/', ...(user && { user }) });
      assert.equal(r.stderr, '', at);
      assert.deepEqual(
        r.stdout.split('\n'),
        [
          'true true true true true true true true true true',
          '188:3 188:3 188:3 true true',
          'true ../../devices/virtual/tty/ttyUSB3 ../../devices/virtual/tty/ttyUSB3 true /sys/class/tty/ttyUSB3/dev ttyUSB3 true true true false true',
          '-1 -1 -1 188:3 188:3 true true',
          '188:3 MAJOR=188',
          'ENOENT ENOTDIR ELOOP ENOENT ENOENT',
          'EROFS EROFS EROFS EROFS ENOENT ENOENT',
          `1 1 1 1 1 1 1 ${at.split('/').length + 3} 1`,
          '188:3 ELOOP ELOOP 188:3 true ELOOP false',
          '',
        ],
        at
      );
    }
    const made = await kernel.run(['jslinks', '/home/cone/l'], { cwd: '/', user: 'cone' });
    assert.equal(made.status, 0, made.stderr);
    await kernel.chmod('/home/cone', 0o700);
    const paths = [
      '/home/cone/l/r',
      '/home/cone/l/d/ttyUSB3/dev',
      '/home/cone/l/pc',
      '/sys/class/tty/ttyUSB3/dev',
    ];
    const dot = await kernel.run(['jsprobe', ...paths], { cwd: '/', user: 'dot' });
    assert.deepEqual(dot, { status: 0, stdout: 'EACCES\nEACCES\nEACCES\n188:3\n', stderr: '' });
    const sudo = await kernel.run(['sudo', 'jsprobe', ...paths], { cwd: '/', user: 'cone' });
    assert.deepEqual(sudo, { status: 0, stdout: 'EACCES\nEACCES\nEACCES\n188:3\n', stderr: '' });
  }
);

const JS_SHADOWED = `export default async function main(ctx) {
  const { fs, sync } = ctx;
  const base = ctx.argv[1];
  const at = (n) => base + '/' + n;
  const text = (b) => new TextDecoder().decode(b).trim();
  const id = (s) => [s.ino, s.mode, s.size, s.uid, s.gid, s.isFile, s.isDirectory].join(':');
  const got = async (step) => {
    try {
      return await step();
    } catch (e) {
      return e.code;
    }
  };
  const p = '/sys/class/tty/ttyUSB3/dev';
  const v = '/proc/version';
  await fs.mkdir(base, { recursive: true });
  await fs.writeFile(at('plain'), 'plain\\n');
  for (const [t, n] of [
    [p, 'f'],
    ['/sys/class/tty', 'd'],
    [v, 'pv'],
    ['/proc', 'pd'],
    ['/sys/class/tty/ttyUSB3/new', 'n'],
  ])
    await fs.symlink(t, at(n));
  for (let i = 0; i <= 39; i++) await fs.symlink(i === 0 ? p : 'k' + (i - 1), at('k' + i));
  const out = [];
  const direct = id(await fs.stat(p));
  const shown = id(await fs.stat(v));
  out.push(
    [
      id(await fs.stat(at('f'))) === direct,
      id(await fs.stat(at('d/ttyUSB3/dev'))) === direct,
      id(sync.fs.stat(at('f'))) === direct,
      id(sync.fs.stat(at('d/ttyUSB3/dev'))) === direct,
      id(await fs.stat(at('pv'))) === shown,
      id(sync.fs.stat(at('pd/version'))) === shown,
      (await fs.stat(at('f'))).mode.toString(8),
      (await fs.stat(at('f'))).uid,
    ].join(' ')
  );
  const version = text(await fs.readFile(v));
  out.push(
    [
      text(await fs.readFile(p)),
      await got(async () => text(await fs.readFile(at('f')))),
      await got(async () => text(await fs.readFile(at('d/ttyUSB3/dev')))),
      await got(() => text(sync.fs.readFile(at('f')))),
      await got(() => text(sync.fs.readFile(at('d/ttyUSB3/dev')))),
      text(await fs.readFile(at('pv'))) === version,
      text(sync.fs.readFile(at('pd/version'))) === version,
    ].join(' ')
  );
  const a = await ctx.open(at('f'));
  const b = await ctx.open(p);
  const s = sync.open(at('d/ttyUSB3/dev'));
  out.push([a.fd, b.fd, s.fd, text(await a.read(0, 64)), text(await b.read(0, 64)), text(s.read(0, 64))].join(' '));
  await a.close();
  await b.close();
  s.close();
  out.push(
    [
      await got(async () => (await fs.lstat(at('d/ttyUSB3'))).isSymbolicLink),
      await got(() => fs.readlink(at('d/ttyUSB3'))),
      await got(() => sync.fs.readlink(at('d/ttyUSB3'))),
      await got(async () => (await fs.readdir(at('d/ttyUSB3'))).sort().join(',')),
      await got(() => sync.fs.readdir(at('d/ttyUSB3')).sort().join(',')),
      await fs.exists(at('d/ttyUSB3/uevent')),
      await fs.exists(at('d/ttyUSB3/extra')),
      sync.fs.exists(at('d/ttyUSB3/extra')),
      (await fs.lstat(at('f'))).isSymbolicLink,
      await fs.readlink(at('f')),
    ].join(' ')
  );
  out.push(
    [
      await got(() => fs.stat(at('d/ttyUSB3/extra'))),
      await got(() => fs.readFile(at('d/ttyUSB3/extra'))),
      await got(() => ctx.open(at('d/ttyUSB3/extra'))),
      await got(() => fs.stat(at('f/x'))),
      await got(async () => text(sync.fs.readFile(at('k38')))),
      await got(() => fs.stat(at('k39'))),
      await got(() => fs.stat('/sys/class/tty/ttyUSB3/extra')),
      await got(() => ctx.open(at('f'), { write: true })),
      await got(() => sync.open(at('d/ttyUSB3/dev'), { write: true })),
    ].join(' ')
  );
  const done = async (step) => {
    try {
      const made = await step();
      if (typeof made?.close === 'function') await made.close();
      return 'ok';
    } catch (e) {
      return e.code;
    }
  };
  out.push(
    [
      await done(() => fs.writeFile(at('f'), 'w\\n')),
      await done(() => sync.fs.writeFile(at('d/ttyUSB3/dev'), 'w\\n')),
      await done(() => ctx.open(at('f'), { write: true, create: true })),
      await done(() => sync.open(at('d/ttyUSB3/dev'), { write: true, create: true, truncate: true })),
      await done(() => fs.chmod(at('f'), 0o600)),
      await done(() => sync.fs.chmod(at('d/ttyUSB3/dev'), 0o600)),
      await done(() => fs.writeFile(at('pv'), 'w\\n')),
      await done(() => sync.fs.chmod(at('pd/version'), 0o600)),
      await done(() => fs.writeFile(at('n'), 'w\\n')),
      await done(() => ctx.open(at('d/ttyUSB3/new'), { write: true, create: true })),
      await done(() => fs.writeFile(at('d/ttyUSB3/extra'), 'w\\n')),
      await done(() => fs.chmod(at('d/ttyUSB3/extra'), 0o600)),
      await done(() => fs.writeFile(p, 'w\\n')),
      await done(() => fs.chmod(p, 0o600)),
      await done(() => fs.chmod(at('plain'), 0o640)),
    ].join(' ')
  );
  const me = sync.cred();
  out.push(
    [
      await done(() => fs.chown(at('f'), me.euid, me.egid)),
      await done(() => sync.fs.chown(at('d/ttyUSB3/dev'), me.euid, me.egid)),
      await done(() => fs.utimes(at('f'), 1000, 1000)),
      await done(() => sync.fs.utimes(at('d/ttyUSB3/dev'), 1000, 1000)),
      await done(() => fs.chown(at('pv'), me.euid, me.egid)),
      await done(() => sync.fs.utimes(at('pd/version'), 1000, 1000)),
      await done(() => fs.chown(at('d/ttyUSB3/extra'), me.euid, me.egid)),
      await done(() => fs.utimes(at('d/ttyUSB3/new'), 1000, 1000)),
      await done(() => fs.chown(p, me.euid, me.egid)),
      await done(() => fs.utimes(p, 1000, 1000)),
      await done(() => fs.chown(at('plain'), me.euid, me.egid)),
      await done(() => fs.utimes(at('plain'), 1000, 1000)),
    ].join(' ')
  );
  out.push(
    [
      await done(() => fs.mkdir(at('d/ttyUSB3/z'))),
      await done(() => sync.fs.mkdir(at('d/ttyUSB9/z'), { recursive: false })),
      await done(() => fs.symlink('/tmp', at('d/ttyUSB3/sl'))),
      await done(() => sync.fs.symlink('/tmp', at('d/ttyUSB9/sl'))),
      await done(() => fs.unlink(at('d/ttyUSB3/dev'))),
      await done(() => sync.fs.unlink(at('d/ttyUSB3/extra'))),
      await done(() => fs.rm(at('d/ttyUSB3'))),
      await done(() => fs.link(at('plain'), at('d/ttyUSB3/h'))),
      await done(() => sync.fs.link(at('d/ttyUSB3/dev'), at('h'))),
      await done(() => fs.rename(at('plain'), at('d/ttyUSB3/moved'))),
      await done(() => sync.fs.rename(at('d/ttyUSB3/extra'), at('out'))),
      await done(() => fs.rename(at('plain'), at('d/ttyUSB9/moved'))),
      await done(() => fs.mkdir(at('pd/z'))),
      await done(() => sync.fs.unlink(at('pd/version'))),
      await done(() => fs.mkdir('/sys/class/tty/ttyUSB3/z')),
      await done(() => fs.rename(at('plain'), '/sys/class/tty/ttyUSB3/moved')),
    ].join(' ')
  );
  out.push(
    [
      await done(() => fs.mkdir(at('od'))),
      await done(() => fs.symlink('/tmp', at('od/sl'))),
      await done(() => fs.link(at('plain'), at('od/h'))),
      await done(() => fs.rename(at('plain'), at('od/m'))),
      await done(() => sync.fs.rename(at('od/m'), at('plain'))),
      await done(() => sync.fs.unlink(at('od/sl'))),
      await done(() => fs.rm(at('od'))),
      await done(() => fs.unlink(at('od'))),
    ].join(' ')
  );
  const calls = () => Number(text(sync.fs.readFile('/proc/sys/kernel/slicc_fs_calls')));
  const span = (op) => {
    const before = calls();
    try {
      op();
    } catch {}
    return calls() - before;
  };
  const idle = span(() => {});
  const cost = (op) => span(op) - idle;
  out.push(
    [
      cost(() => sync.fs.stat(at('gone'))),
      cost(() => sync.fs.readFile(at('gone'))),
      cost(() => sync.fs.exists(at('gone'))),
      cost(() => sync.fs.stat(at('plain'))),
      cost(() => sync.fs.readFile(at('plain'))),
      cost(() => sync.fs.stat(at('f'))),
      cost(() => sync.fs.writeFile(at('plain'), 'plain\\n')),
      cost(() => sync.fs.writeFile(at('gone/x'), 'x')),
      cost(() => sync.fs.chmod(at('plain'), 0o644)),
      cost(() => sync.fs.chmod(at('gone'), 0o644)),
      cost(() => sync.fs.chown(at('plain'), me.euid, me.egid)),
      cost(() => sync.fs.chown(at('gone'), me.euid, me.egid)),
      cost(() => sync.fs.utimes(at('plain'), 2000, 2000)),
      cost(() => sync.fs.utimes(at('gone'), 2000, 2000)),
      cost(() => sync.fs.mkdir(at('cd'))),
      cost(() => sync.fs.rename(at('cd'), at('cd2'))),
      cost(() => sync.fs.symlink('/tmp', at('cd2/sl'))),
      cost(() => sync.fs.link(at('plain'), at('cd2/h'))),
      cost(() => sync.fs.unlink(at('cd2/h'))),
      cost(() => sync.fs.rm(at('cd2'))),
      cost(() => sync.fs.unlink(at('gone'))),
      cost(() => sync.fs.rename(at('gone'), at('gone2'))),
    ].join(' ')
  );
  await ctx.write(1, out.join('\\n') + '\\n');
}
`;

const JS_HIDDEN = `export default async function main(ctx) {
  const { fs, sync } = ctx;
  const f = ctx.argv[1];
  const p = '/sys/class/tty/ttyUSB3/dev';
  const text = (b) => new TextDecoder().decode(b).trim();
  const id = (s) => [s.ino, s.mode, s.size, s.uid, s.gid, s.isFile].join(':');
  const got = async (step) => {
    try {
      return await step();
    } catch (e) {
      return e.code;
    }
  };
  const a = await got(() => ctx.open(f));
  const out = [
    (await fs.stat(f)).mode.toString(8),
    id(await fs.stat(f)) === id(await fs.stat(p)),
    await got(async () => text(await fs.readFile(f))),
    await got(() => text(sync.fs.readFile(f))),
    text(await fs.readFile(p)),
    typeof a === 'string' ? a : a.fd,
    typeof a === 'string' ? a : text(await a.read(0, 64)),
  ];
  if (typeof a !== 'string') await a.close();
  await ctx.write(1, out.join(' ') + '\\n');
}
`;

const JS_WRITE_PROBE = `export default async function main(ctx) {
  const code = async (step) => {
    try {
      await step();
      return 'ok';
    } catch (e) {
      return e.code;
    }
  };
  const out = [];
  for (const x of ctx.argv.slice(1))
    out.push(
      [
        await code(() => ctx.fs.writeFile(x, 'w\\n')),
        await code(() => ctx.fs.chmod(x, 0o600)),
        await code(() => ctx.fs.chown(x, 0, 0)),
        await code(() => ctx.fs.utimes(x, 1000, 1000)),
      ].join(' ')
    );
  await ctx.write(1, out.join('\\n') + '\\n');
}
`;

const JS_NAME_PROBE = `export default async function main(ctx) {
  const { fs } = ctx;
  const code = async (step) => {
    try {
      await step();
      return 'ok';
    } catch (e) {
      return e.code;
    }
  };
  const out = [];
  for (const x of ctx.argv.slice(1))
    out.push(
      [
        await code(() => fs.unlink(x)),
        await code(() => fs.mkdir(x + 'd')),
        await code(() => fs.rename(x, x + 'm')),
        await code(() => fs.symlink('/tmp', x + 's')),
        await code(() => fs.link(x, x + 'h')),
      ].join(' ')
    );
  await ctx.write(1, out.join('\\n') + '\\n');
}
`;

async function attested(kernel, paths) {
  const out = [];
  for (const path of paths) {
    const a = await kernel.attest(path, { absent: 'allow' });
    out.push(
      a.absent
        ? [path, 'absent']
        : [path, new TextDecoder().decode(a.bytes), a.mode, a.uid, a.gid, a.ino, a.mtimeMs]
    );
  }
  return out;
}

const PHYSICAL = [
  '/sys/class/tty/ttyUSB3/dev',
  '/sys/class/tty/ttyUSB3/extra',
  '/proc/version',
  '/sys/class/tty/ttyUSB3/new',
  '/sys/class/tty/ttyUSB3/z',
  '/sys/class/tty/ttyUSB3/sl',
  '/sys/class/tty/ttyUSB3/h',
  '/sys/class/tty/ttyUSB3/moved',
  '/proc/z',
];

test(
  "JS programs, with a physical /sys and /proc on the root file system: a link into /sys or /proc reaches the generated entry whatever the root holds there, and a change through it answers as the direct path does, with the walk's permissions and not the physical file's (#2562)",
  TIMEOUT,
  async (t) => {
    const { kernel } = await booted(t, []);
    await kernel.devices.add(BARE);
    await linkUsers(kernel);
    await kernel.writeFile('/sys/class/tty/ttyUSB3/dev', 'physical\n');
    await kernel.writeFile('/sys/class/tty/ttyUSB3/extra', 'extra\n');
    await kernel.writeFile('/proc/version', 'PHYSICAL\n');
    const before = await attested(kernel, PHYSICAL);
    assert.deepEqual(
      before.map((a) => a.slice(0, 4)),
      [
        ['/sys/class/tty/ttyUSB3/dev', 'physical\n', 0o100644, 0],
        ['/sys/class/tty/ttyUSB3/extra', 'extra\n', 0o100644, 0],
        ['/proc/version', 'PHYSICAL\n', 0o100644, 0],
        ['/sys/class/tty/ttyUSB3/new', 'absent'],
        ['/sys/class/tty/ttyUSB3/z', 'absent'],
        ['/sys/class/tty/ttyUSB3/sl', 'absent'],
        ['/sys/class/tty/ttyUSB3/h', 'absent'],
        ['/sys/class/tty/ttyUSB3/moved', 'absent'],
        ['/proc/z', 'absent'],
      ]
    );
    await jsCommand(kernel, 'jsshadowed', JS_SHADOWED);
    await jsCommand(kernel, 'jsprobe', JS_PROBE);
    await jsCommand(kernel, 'jswprobe', JS_WRITE_PROBE);
    await jsCommand(kernel, 'jshidden', JS_HIDDEN);
    await jsCommand(kernel, 'jsnprobe', JS_NAME_PROBE);
    for (const [user, at] of [
      ['cone', '/home/cone/p'],
      [undefined, '/root/p'],
    ]) {
      const r = await kernel.run(['jsshadowed', at], { cwd: '/', ...(user && { user }) });
      assert.equal(r.stderr, '', at);
      assert.deepEqual(
        r.stdout.split('\n'),
        [
          'true true true true true true 100444 0',
          '188:3 188:3 188:3 188:3 188:3 true true',
          '-1 -1 -1 188:3 188:3 188:3',
          'true ../../devices/virtual/tty/ttyUSB3 ../../devices/virtual/tty/ttyUSB3 dev,subsystem,uevent dev,subsystem,uevent true false false true /sys/class/tty/ttyUSB3/dev',
          'ENOENT ENOENT ENOENT ENOTDIR 188:3 ELOOP ENOENT EROFS EROFS',
          'EROFS EROFS EROFS EROFS EROFS EROFS EROFS EROFS ENOENT ENOENT ENOENT ENOENT EROFS EROFS ok',
          'EROFS EROFS EROFS EROFS EROFS EROFS ENOENT ENOENT EROFS EROFS ok ok',
          'EROFS ENOENT EROFS ENOENT EROFS EROFS EROFS EROFS EROFS EROFS EROFS ENOENT EROFS EROFS EROFS EROFS',
          'ok ok EPERM ok ok ok ok ENOENT',
          `1 1 1 1 1 ${at.split('/').length + 3} 1 ${at.split('/').length + 2} 1 1 1 1 1 1 1 1 1 1 1 1 1 1`,
          '',
        ],
        at
      );
    }
    assert.deepEqual(await attested(kernel, PHYSICAL), before);
    const made = await kernel.run(['jsshadowed', '/home/cone/l'], { cwd: '/', user: 'cone' });
    assert.equal(made.status, 0, made.stderr);
    await kernel.chmod('/home/cone', 0o700);
    const paths = [
      '/home/cone/l/f',
      '/home/cone/l/d/ttyUSB3/dev',
      '/home/cone/l/pv',
      '/sys/class/tty/ttyUSB3/dev',
    ];
    const dot = await kernel.run(['jsprobe', ...paths], { cwd: '/', user: 'dot' });
    assert.deepEqual(dot, { status: 0, stdout: 'EACCES\nEACCES\nEACCES\n188:3\n', stderr: '' });
    const sudo = await kernel.run(['sudo', 'jsprobe', ...paths], { cwd: '/', user: 'cone' });
    assert.deepEqual(sudo, { status: 0, stdout: 'EACCES\nEACCES\nEACCES\n188:3\n', stderr: '' });
    const refused =
      'EACCES EACCES EACCES EACCES\nEACCES EACCES EACCES EACCES\nEACCES EACCES EACCES EACCES\nEROFS EROFS EROFS EROFS\n';
    const dotWrites = await kernel.run(['jswprobe', ...paths], { cwd: '/', user: 'dot' });
    assert.deepEqual(dotWrites, { status: 0, stdout: refused, stderr: '' });
    const sudoWrites = await kernel.run(['sudo', 'jswprobe', ...paths], { cwd: '/', user: 'cone' });
    assert.deepEqual(sudoWrites, { status: 0, stdout: refused, stderr: '' });
    const named = [
      '/home/cone/l/d/ttyUSB3/dev',
      '/home/cone/l/d/ttyUSB3/z',
      '/sys/class/tty/ttyUSB3/dev',
    ];
    const unnamed =
      'EACCES EACCES EACCES EACCES EACCES\nEACCES EACCES EACCES EACCES EACCES\nEROFS EROFS EROFS EROFS EROFS\n';
    const dotNames = await kernel.run(['jsnprobe', ...named], { cwd: '/', user: 'dot' });
    assert.deepEqual(dotNames, { status: 0, stdout: unnamed, stderr: '' });
    const sudoNames = await kernel.run(['sudo', 'jsnprobe', ...named], { cwd: '/', user: 'cone' });
    assert.deepEqual(sudoNames, { status: 0, stdout: unnamed, stderr: '' });
    assert.deepEqual(await attested(kernel, PHYSICAL), before);
    await kernel.chmod('/sys/class/tty/ttyUSB3/dev', 0o600);
    const hidden = await attested(kernel, ['/sys/class/tty/ttyUSB3/dev']);
    assert.deepEqual(hidden[0].slice(1, 4), ['physical\n', 0o100600, 0]);
    const unreadable = await kernel.run(['jshidden', '/home/cone/p/f'], { cwd: '/', user: 'cone' });
    assert.deepEqual(unreadable, {
      status: 0,
      stdout: '100444 true 188:3 188:3 188:3 -1 188:3\n',
      stderr: '',
    });
    assert.deepEqual(await attested(kernel, ['/sys/class/tty/ttyUSB3/dev']), hidden);
  }
);

const JS_READS = `export default async function main(ctx) {
  const { fs, sync } = ctx;
  const at = (n) => ctx.argv[1] + '/' + n;
  const text = (b) => new TextDecoder().decode(b).trim();
  await fs.mkdir(ctx.argv[1], { recursive: true });
  await fs.symlink('/sys/class/tty/ttyUSB3/dev', at('f'));
  await fs.symlink('/sys/class/tty', at('d'));
  const a = await ctx.open(at('f'));
  const out = [
    (await fs.stat(at('f'))).mode.toString(8),
    text(await fs.readFile(at('f'))),
    text(sync.fs.readFile(at('d/ttyUSB3/dev'))),
    a.fd,
    (await fs.readdir(at('d/ttyUSB3'))).sort().join(','),
    await fs.exists(at('d/ttyUSB3/uevent')),
  ];
  await a.close();
  for (const step of [
    () => fs.writeFile(at('f'), 'w\\n'),
    () => fs.chmod(at('f'), 0o600),
    () => fs.chown(at('f'), 0, 0),
    () => fs.utimes(at('f'), 1000, 1000),
    () => fs.mkdir(at('d/ttyUSB3/z')),
    () => fs.symlink('/tmp', at('d/ttyUSB3/sl')),
    () => fs.unlink(at('d/ttyUSB3/dev')),
    () => fs.link(at('d/ttyUSB3/dev'), at('h')),
    () => fs.rename(at('d/ttyUSB3/dev'), at('moved')),
  ]) {
    try {
      await step();
      out.push('ok');
    } catch (e) {
      out.push(e.code);
    }
  }
  await ctx.write(1, out.join(' ') + '\\n');
}
`;

const BOTH = [
  ['cone', '/home/cone/r'],
  [undefined, '/root/r'],
];

for (const [shape, users, physical, runs, changes] of [
  [
    "with users: 'off' and a physical /sys: a link into /sys reaches the generated entry, and a change through it is EROFS",
    'off',
    '/sys/class/tty/ttyUSB3/dev',
    [[undefined, '/root/r']],
    'EROFS EROFS EROFS EROFS EROFS EROFS EROFS EROFS EROFS',
  ],
  [
    'with a regular file at /sys on the root file system: a link into /sys reaches the generated entry, and a change through it is EROFS',
    'enforce',
    '/sys',
    BOTH,
    'EROFS EROFS EROFS EROFS EROFS EROFS EROFS EROFS EROFS',
  ],
  [
    "a control, without a physical /sys: a link into /sys reaches the generated entry, a change through it keeps #2572's answers, and a recursive mkdir answers as mkdir -p does",
    'enforce',
    undefined,
    BOTH,
    'EROFS ENOENT ENOENT ENOENT EROFS ENOENT ENOENT ENOENT ENOENT',
  ],
]) {
  test(`JS programs, ${shape} (#2562)`, TIMEOUT, async (t) => {
    const kernel = await createNodeKernel({
      users,
      devices: {
        open() {
          throw new Error('no port in this test');
        },
      },
    });
    t.after(() => kernel.terminate());
    await kernel.devices.add(BARE);
    if (users !== 'off') await kernel.users.add({ name: 'cone' });
    const watched = physical ? [physical] : [];
    if (physical) await kernel.writeFile(physical, 'physical\n');
    const before = await attested(kernel, watched);
    await jsCommand(kernel, 'jsreads', JS_READS);
    for (const [user, at] of runs) {
      const r = await kernel.run(['jsreads', at], { cwd: '/', ...(user && { user }) });
      assert.deepEqual(
        r,
        {
          status: 0,
          stdout: `100444 188:3 188:3 -1 dev,subsystem,uevent true ${changes}\n`,
          stderr: '',
        },
        at
      );
    }
    assert.deepEqual(await attested(kernel, watched), before);
    assert.deepEqual(
      before.map((a) => a[1]),
      watched.map(() => 'physical\n')
    );
  });
}

const MKDIR_LINKS = [
  ['/sys/class/tty', 'lnk'],
  ['/sys/class/tty/ttyUSB3/dev', 'lnkf'],
  ['/proc/self', 'lp'],
  ['/proc/version', 'lpf'],
];

const MKDIR_PATHS = [
  'lnk',
  'lnk/ttyUSB3',
  'lp',
  '/sys',
  '/sys/class/tty',
  '/proc/self',
  'lnkf',
  'lpf',
  '/sys/class/tty/ttyUSB3/dev',
  'lnk/new/deeper',
  'lnk/ttyUSB9/x',
  '/sys/class/tty/new',
  '/proc/new',
  'lnkf/x',
  '/sys/class/tty/ttyUSB3/dev/x',
  'plain/a/b',
  'plain/a/b',
];

const MKDIR_SHOWN =
  'ok ok ok ok ok ok EEXIST EEXIST EEXIST EROFS EROFS EROFS EROFS ENOTDIR ENOTDIR ok ok';

const MKDIR_SHAPES = [
  {
    shape: 'no physical /sys or /proc',
    make: async () => {},
    watched: ['/sys', '/proc'],
    exclusive: 'ENOENT',
    wasix: 'ok ok ok ok ok ok EEXIST EEXIST EEXIST ENOENT ENOENT EROFS EROFS ENOENT EROFS ok ok',
  },
  {
    shape: 'a physical /sys',
    make: (kernel) => kernel.writeFile('/sys/class/tty/ttyUSB3/dev', 'physical\n'),
    watched: [
      '/sys/class/tty/ttyUSB3/dev',
      '/sys/class/tty/new',
      '/sys/class/tty/ttyUSB9',
      '/proc',
    ],
    exclusive: 'EROFS',
    wasix: 'ok ok ok ok ok ok EEXIST EEXIST EEXIST EROFS EROFS EROFS EROFS ENOTDIR EROFS ok ok',
  },
];

const JS_MKDIR = `export default async function main(ctx) {
  const { fs, sync } = ctx;
  const base = ctx.argv[1];
  const at = (p) => (p.startsWith('/') ? p : base + '/' + p);
  const text = (b) => new TextDecoder().decode(b).trim();
  const code = async (step) => {
    try {
      await step();
      return 'ok';
    } catch (e) {
      return e.code;
    }
  };
  await fs.mkdir(base, { recursive: true });
  await fs.writeFile(at('plainfile'), 'p');
  for (const [t, n] of ${JSON.stringify(MKDIR_LINKS)}) await fs.symlink(t, at(n));
  const out = [];
  for (const api of [fs, sync.fs]) {
    const row = [];
    for (const p of ${JSON.stringify(MKDIR_PATHS)}) row.push(await code(() => api.mkdir(at(p), { recursive: true })));
    out.push(row.join(' '));
  }
  out.push(
    [
      await code(() => fs.mkdir(at('lnk'), { recursive: false })),
      await code(() => sync.fs.mkdir(at('lnk/new'), { recursive: false })),
      await code(() => fs.mkdir('/sys/class/tty', { recursive: false })),
      await code(() => fs.mkdir(at('plainfile/x'))),
    ].join(' ')
  );
  const calls = () => Number(text(sync.fs.readFile('/proc/sys/kernel/slicc_fs_calls')));
  const span = (op) => {
    const before = calls();
    try {
      op();
    } catch {}
    return calls() - before;
  };
  const idle = span(() => {});
  const cost = (op) => span(op) - idle;
  out.push(
    [
      cost(() => sync.fs.mkdir(at('c/d'))),
      cost(() => sync.fs.mkdir(at('c/d'))),
      cost(() => sync.fs.mkdir(at('plainfile/y'))),
      cost(() => sync.fs.mkdir(at('gone/x'), { recursive: false })),
      cost(() => sync.fs.mkdir(at('c/d'), { recursive: false })),
    ].join(' ')
  );
  await ctx.write(1, out.join('\\n') + '\\n');
}
`;

test(
  'JS programs: a recursive mkdir of a link into /sys or /proc, or of a generated directory, answers as mkdir -p does, with or without a physical /sys, and creates nothing on the root file system (#2716)',
  TIMEOUT,
  async (t) => {
    for (const { shape, make, watched, exclusive } of MKDIR_SHAPES) {
      const { kernel } = await booted(t, []);
      await kernel.devices.add(BARE);
      await kernel.users.add({ name: 'cone' });
      await make(kernel);
      const before = await attested(kernel, watched);
      await jsCommand(kernel, 'jsmkdir', JS_MKDIR);
      for (const [user, at] of [
        ['cone', '/home/cone/m'],
        [undefined, '/root/m'],
      ]) {
        const r = await kernel.run(['jsmkdir', at], { cwd: '/', ...(user && { user }) });
        assert.equal(r.stderr, '', `${shape} ${at}`);
        assert.deepEqual(
          r.stdout.split('\n'),
          [MKDIR_SHOWN, MKDIR_SHOWN, `EEXIST ${exclusive} EROFS ENOTDIR`, '1 1 1 1 1', ''],
          `${shape} ${at}`
        );
      }
      assert.deepEqual(await attested(kernel, watched), before, shape);
    }
  }
);

const PY_MKDIR = [
  'import errno, os, sys',
  'os.makedirs(sys.argv[1], exist_ok=True)',
  'os.chdir(sys.argv[1])',
  `for t, n in ${JSON.stringify(MKDIR_LINKS)}:`,
  '    os.symlink(t, n)',
  'out = []',
  `for p in ${JSON.stringify(MKDIR_PATHS)}:`,
  '    try:',
  '        os.makedirs(p, exist_ok=True)',
  "        out.append('ok')",
  '    except OSError as e:',
  '        out.append(errno.errorcode[e.errno])',
  "print(' '.join(out))",
].join('\n');

const SH_MKDIR = [
  'cd "$1"',
  ...MKDIR_LINKS.map(([target, name]) => `ln -s ${target} ${name}`),
  `for p in ${MKDIR_PATHS.join(' ')}; do if mkdir -p "$p"; then printf 'ok '; else printf 'fail '; fi; done`,
  'echo',
].join('\n');

const SH_MKDIR_REFUSED = [
  'mkdir: cannot create directory ‘lnkf’: File exists',
  'mkdir: cannot create directory ‘lpf’: File exists',
  'mkdir: cannot create directory ‘/sys/class/tty/ttyUSB3/dev’: File exists',
  'mkdir: cannot create directory ‘lnk/new’: Read-only file system',
  'mkdir: cannot create directory ‘lnk/ttyUSB9’: Read-only file system',
  'mkdir: cannot create directory ‘/sys/class/tty/new’: Read-only file system',
  'mkdir: cannot create directory ‘/proc/new’: Read-only file system',
  'mkdir: cannot create directory ‘lnkf’: Not a directory',
  'mkdir: cannot create directory ‘/sys/class/tty/ttyUSB3/dev’: Not a directory',
  '',
];

for (const [name, options, packages] of [
  ['WASIX', {}, ['wasix-python']],
  ['WASIX on the async host', { blocking: 'async' }, ['wasix-python']],
  ['bash in its glue', {}, ['wasm-bash', 'wasm-coreutils']],
  ...MODES.map(([mode, o]) => [`Emscripten in ${mode} mode`, o, ['wasm-bash', 'wasm-coreutils']]),
]) {
  const python = packages.includes('wasix-python');
  test(`${name}, a control: mkdir -p of a link to a generated directory, or of the directory itself, succeeds with or without a physical /sys, and creates nothing on the root file system (#2716)`, {
    ...TIMEOUT,
    skip: options.blocking !== undefined && NO_JSPI,
  }, async (t) => {
    for (const { shape, make, watched, wasix } of MKDIR_SHAPES) {
      const { kernel } = await booted(t, packages, options);
      await kernel.devices.add(BARE);
      await kernel.users.add({ name: 'cone' });
      await make(kernel);
      const before = await attested(kernel, watched);
      if (python) await kernel.writeFile('/tmp/mkdir.py', PY_MKDIR);
      for (const [user, at] of [
        ['cone', '/home/cone/m'],
        [undefined, '/root/m'],
      ]) {
        const as = (argv) => kernel.run(argv, { cwd: '/', ...(user && { user }) });
        if (python) {
          const py = await as(['python3', '/tmp/mkdir.py', at]);
          assert.deepEqual([py.stdout, py.stderr], [`${wasix}\n`, ''], `${shape} ${at}`);
        } else {
          assert.equal((await as(['mkdir', '-p', at])).status, 0, `${shape} ${at}`);
          const sh = await as(['bash', '-c', SH_MKDIR, 'bash', at]);
          assert.deepEqual(
            [sh.stdout, sh.stderr.split('\n')],
            [`${MKDIR_SHOWN.replace(/E[A-Z]+/g, 'fail')} \n`, SH_MKDIR_REFUSED],
            `${shape} ${at}`
          );
        }
      }
      assert.deepEqual(await attested(kernel, watched), before, shape);
    }
  });
}
