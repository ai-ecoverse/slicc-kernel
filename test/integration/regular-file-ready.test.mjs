import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNodeKernel, serveHostfsPort } from '../../dist/node.js';
import { install } from './cut-guests.mjs';
import { memoryHost } from './hostfs-memory-host.mjs';

const JSPI = typeof WebAssembly.Suspending === 'function';
const limits = (options = {}) => ({
  timeout: 120_000,
  skip: options.blocking && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false,
});

const OPENED = [
  'mkdir -p /tmp/d; printf abc > /tmp/f; printf abc > /root/f; mkfifo /tmp/p',
  'exec 20<>/tmp/p 21<>/tmp/p',
];
const FILES = {
  30: '>>/tmp/f',
  31: '</tmp/f',
  32: '>>/root/f',
  33: '</root/f',
  35: '>/dev/null',
  36: '</dev/null',
  37: '</tmp/d',
};
const redirects = (files) =>
  Object.entries(files)
    .map(([fd, how]) => `${fd}${how}`)
    .join(' ');

async function booted(t, options, packages) {
  const kernel = await createNodeKernel({ users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  for (const name of packages) await install(kernel, name);
  return kernel;
}

const run = (kernel, line, files = FILES) =>
  kernel.run(['bash', '-c', [...OPENED, `exec ${redirects(files)}`, line].join('\n')], {
    cwd: '/tmp',
  });

const PYTHON = `import errno, os, select, sys, threading
files = [int(fd) for fd in sys.argv[1:]] + [os.open('/proc/version', os.O_RDONLY)]
def look(where):
    r, w, _ = select.select([20] + files, files, [], 0)
    print(where, 'not ready to read:', sorted({*files} - {*r}), 'to write:', sorted({*files} - {*w}), 'pipe', 20 in r)
    r, w, _ = select.select([20, 30], [], [], 5)
    print(where, 'a wait:', r)
look('main')
t = threading.Thread(target=look, args=('thread',))
t.start()
t.join()
for call, fd in ((lambda: os.read(30, 1), 30), (lambda: os.write(31, b'x'), 31)):
    try: call()
    except OSError as e: print(fd, errno.errorcode[e.errno])
`;

for (const [host, options] of [
  ['the blocking host', {}],
  ['the async (JSPI) host', { emscripten: 'kernel', blocking: 'async' }],
])
  test(
    `select in WASIX on ${host} finds files, directories, /proc/version and /dev/null ready to read and write however they were opened, and the read or write itself still fails`,
    limits(options),
    async (t) => {
      const kernel = await booted(t, options, ['wasm-bash', 'wasm-coreutils', 'wasix-python']);
      await kernel.writeFile('/tmp/look.py', PYTHON);
      const r = await run(kernel, `python3 /tmp/look.py ${Object.keys(FILES).join(' ')}`);
      assert.deepEqual(r, {
        status: 0,
        stdout: [
          'main not ready to read: [] to write: [] pipe False',
          'main a wait: [30]',
          'thread not ready to read: [] to write: [] pipe False',
          'thread a wait: [30]',
          '30 EBADF',
          '31 EBADF',
          '',
        ].join('\n'),
        stderr: '',
      });
    }
  );

for (const [how, options] of [
  ['with its own glue', {}],
  ['the kernel runs itself', { emscripten: 'kernel' }],
  ['on the async (JSPI) host', { emscripten: 'kernel', blocking: 'async' }],
])
  test(
    `bash ${how} finds a file it opened only for writing ready to read, and an empty pipe not`,
    limits(options),
    async (t) => {
      const kernel = await booted(t, options, ['wasm-bash', 'wasm-coreutils']);
      const r = await run(
        kernel,
        'for fd in 20 30 31 32 33 34 35 36; do bash -c "exec 34</proc/version; read -t 0 -u $fd; echo $fd \\$?"; done'
      );
      assert.deepEqual(r, {
        status: 0,
        stdout: '20 1\n30 0\n31 0\n32 0\n33 0\n34 0\n35 0\n36 0\n',
        stderr: '',
      });
    }
  );

const JS = `export default async function main(ctx) {
  const files = ctx.argv.slice(1).map(Number);
  const got = await ctx.select({ read: [20, ...files], write: files, timeoutMs: 0 });
  const late = (ready) => files.filter((fd) => !ready.includes(fd));
  const wait = await ctx.select({ read: [20, 30], timeoutMs: 5000 });
  let code;
  try { await ctx.read(30, 1); } catch (err) { code = err.code; }
  await ctx.write(1, JSON.stringify([late(got.read), late(got.write), got.read.includes(20), wait.read, code]));
}`;

test(
  'ctx.select in a JS program finds files, directories, /dev/null and a file in a linked folder ready however they were opened',
  limits(),
  async (t) => {
    const host = memoryHost(serveHostfsPort);
    t.after(() => host.close());
    const kernel = await booted(t, { hostfs: async () => host.grant() }, [
      'wasm-bash',
      'wasm-coreutils',
    ]);
    await kernel.writeFile('/mnt/linked/.keep', '');
    await kernel.mount({ type: 'hostfs', source: 'h', target: '/mnt/linked' });
    await kernel.writeFile('/mnt/linked/f', 'abc');
    await kernel.writeFile('/node_modules/look/main.mjs', JS);
    const commands = { look: { abi: 'js', module: 'main.mjs' } };
    await kernel.writeFile(
      '/node_modules/look/package.json',
      JSON.stringify({ name: 'look', slicc: { commands } })
    );
    const files = { ...FILES, 38: '>>/mnt/linked/f', 39: '</mnt/linked/f' };
    const r = await run(kernel, `look ${Object.keys(files).join(' ')}`, files);
    assert.deepEqual([r.status, r.stderr], [0, '']);
    assert.deepEqual(JSON.parse(r.stdout), [[], [], false, [30], 'EBADF']);
  }
);
