import { createNodeKernel } from '../../dist/node.js';
import { install } from './cut-guests.mjs';

const PYTHON = `import ctypes, os, sys, threading
def last(make, n):
    global keep
    keep = [make(i) for i in range(n)]
    return keep[-1]
def line(i):
    return b'%06d' % i + b'x' * 1200
def write():
    block = bytes(300 << 20)
    fd = os.open('/w/a', os.O_CREAT | os.O_WRONLY)
    return os.write(fd, memoryview(block)[-1000:]), os.fstat(fd).st_size
def read():
    block = bytearray(300 << 20)
    fd = os.open('/w/one', os.O_RDONLY)
    return os.readv(fd, [memoryview(block)[-10:]]), bytes(block[-10:-9])
def name():
    path = last(lambda i: b'/w/' + b'./' * 600 + b'%06d' % i, 200000)
    os.close(os.open(path, os.O_CREAT | os.O_WRONLY))
    return sorted(os.listdir('/w'))
def sleep():
    libc = ctypes.CDLL(None)
    block = ctypes.create_string_buffer(300 << 20)
    at = ctypes.c_void_p(ctypes.addressof(block) + (300 << 20) - 64)
    libc.sem_init(at, 0, 0)
    threading.Timer(0.3, lambda: libc.sem_post(at)).start()
    return libc.sem_wait(at)
def fork():
    text = last(line, 200000)
    pid = os.fork()
    if pid == 0:
        open('/w/child', 'wb').write(text[:6])
        os._exit(0)
    return os.waitpid(pid, 0)[1], open('/w/child').read()
def body():
    try:
        print(globals()[sys.argv[1]](), flush=True)
    except OSError as e:
        print(e.strerror, flush=True)
os.mkdir('/w')
open('/w/one', 'w').write('x')
thread = threading.Thread(target=body)
thread.start()
thread.join()
`;

const JS = `export default async (ctx) => {
const memory = new WebAssembly.Memory({ initial: 1, maximum: 9, shared: true });
const wasm = Uint8Array.of(
  0, 97, 115, 109, 1, 0, 0, 0,
  1, 5, 1, 96, 0, 1, 127,
  2, 9, 1, 1, 97, 1, 109, 2, 3, 1, 9,
  3, 2, 1, 0,
  7, 14, 2, 6, 109, 101, 109, 111, 114, 121, 2, 0, 1, 103, 0, 0,
  10, 8, 1, 6, 0, 65, 4, 64, 0, 11
);
const wasi = ctx.sync.wasi.create({ preopens: { '/': '/' } });
const { instance } = await WebAssembly.instantiate(wasm, { a: { m: memory } });
wasi.bind(memory);
const { random_get, path_open } = wasi.imports.wasi_snapshot_preview1;
random_get(0, 8);
instance.exports.g();
new Uint8Array(memory.buffer).set([111, 110, 101], 100);
const name = [3, 0, 100, 3, 0, 2n, 0n, 0];
const got = [random_get(200000, 8), path_open(...name, 200000), random_get(9 * 65536, 8)];
ctx.sync.write(1, new TextEncoder().encode(got.join(' ')));
};
`;

const [kind] = process.argv.slice(2);
const kernel = await createNodeKernel({});
for (const name of ['wasm-bash', 'wasm-coreutils', 'wasix-python']) await install(kernel, name);
await kernel.writeFile('/p.py', new TextEncoder().encode(PYTHON));
await kernel.writeFile(
  '/node_modules/late/package.json',
  JSON.stringify({ name: 'late', slicc: { commands: { late: { abi: 'js', module: 'p.mjs' } } } })
);
await kernel.writeFile('/node_modules/late/p.mjs', JS);
await kernel.writeFile('/one', new TextEncoder().encode('x'));
const argv = kind === 'js' ? ['late'] : ['python3', '-W', 'ignore', '/p.py', kind];
const env = kind === 'fork' ? { PYTHON_FORK: 'true' } : {};
const { status, stdout, stderr } = await kernel.run(argv, { env });
process.stdout.write(JSON.stringify([status, stdout.trim(), stderr.trim()]), () => process.exit(0));
