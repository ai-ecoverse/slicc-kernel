import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainThread, Worker } from 'node:worker_threads';
import { asyncProcessEntry } from '../../dist/async-process.js';
import { createNodeKernel, serveHostfsPort } from '../../dist/node.js';
import { memoryHost } from './hostfs-memory-host.mjs';
import { HOSTS, install, program } from './packages.mjs';

const REJECTS = `export default async function main(ctx) {
  await ctx.write(1, 'spinning');
  for (;;) try { await (async () => { throw 1; })(); } catch {}
}`;

const SPINS = `export default async function main(ctx) {
  await ctx.write(1, 'spinning');
  for (;;);
}`;

const SPIN = `import threading
def spin():
    while True: pass
threading.Thread(target=spin).start()
print('spinning', flush=True)
spin()`;

const PROGRAMS = {
  killspin: { argv: ['killspin'] },
  rejects: { argv: ['rejects'] },
  spins: { argv: ['spins'] },
  bash: { argv: ['bash', '-c', 'echo spinning; while :; do :; done'], package: 'wasm-bash' },
  python3: { argv: ['python3', '-c', SPIN], package: 'wasix-python' },
};

const optionsOf = (host) => HOSTS.find(({ name }) => name === host).options;

const { postMessage, terminate } = Worker.prototype;
const started = new Set();
Worker.prototype.postMessage = function (...args) {
  started.add(this);
  return postMessage.apply(this, args);
};
const stops = new Map();
let lost = 0;
let on = false;
let spares = false;
Worker.prototype.terminate = function () {
  if (!on || (spares && !started.has(this))) return terminate.call(this);
  const n = (stops.get(this) ?? 0) + 1;
  stops.set(this, n);
  if (n > lost) return terminate.call(this);
  this.ref();
  return new Promise((resolve) => this.once('exit', resolve));
};

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(done) {
  while (!(await done())) await wait(10);
}

async function booted(options = {}) {
  const kernel = await createNodeKernel(options);
  spares = options.blocking === 'sync';
  const base = fileURLToPath(new URL('fixtures/killspin/', import.meta.url));
  for (const entry of await readdir(base, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(`/node_modules/killspin/${relative(base, file)}`, await readFile(file));
  }
  await program(kernel, 'rejects', REJECTS);
  await program(kernel, 'spins', SPINS);
  return kernel;
}

async function spinning(kernel, name, user = 'root') {
  const { argv, package: from } = PROGRAMS[name];
  if (from) await install(kernel, from);
  let shown = '';
  const terminal = await kernel.openTerminal(argv, {
    cwd: '/',
    user,
    onData: (bytes) => {
      shown += new TextDecoder().decode(bytes);
    },
  });
  await until(() => shown.includes('spinning'));
  return terminal;
}

const running = () => [...stops.keys()].filter((worker) => worker.threadId !== -1).length;
const again = () => [...stops.values()].filter((n) => n > 1).length;

const cases = {
  async lost(name, host, count) {
    const kernel = await booted(optionsOf(host));
    const terminal = await spinning(kernel, name);
    lost = Number(count);
    on = true;
    terminal.signal('SIGKILL');
    const ended = await terminal.ended;
    const told = { ended, running: running(), stops: Math.max(...stops.values()) };
    kernel.terminate();
    return told;
  },

  async removed(name) {
    const kernel = await booted({ users: 'enforce', blocking: 'sync' });
    await kernel.users.add({ name: 'cone' });
    await spinning(kernel, name, 'cone');
    lost = 1;
    on = true;
    await kernel.users.remove('cone');
    const told = { running: running() };
    kernel.terminate();
    return told;
  },

  async execs(host) {
    const folder = memoryHost(serveHostfsPort);
    const kernel = await booted({ ...optionsOf(host), hostfs: async () => folder.grant() });
    await install(kernel, 'wasm-bash', 'wasm-coreutils');
    const run = (script, more) => kernel.run(['bash', '-c', script], { cwd: '/', ...more });
    await kernel.writeFile('/mnt/h/.keep', '');
    await kernel.mount({ type: 'hostfs', source: 'h', target: '/mnt/h' });
    await kernel.writeFile('/mnt/h/next', '#!/usr/bin/bash\necho next\n', { mode: 0o755 });
    let pid;
    let sent;
    folder.during(async ({ op }) => {
      if (op !== 'open' || pid === undefined || sent) return;
      lost = 1;
      on = true;
      sent = run(`kill -KILL ${pid}`);
      await sent;
    });
    const { status, signal } = await run('exec /mnt/h/next', {
      onStarted: (started) => {
        pid = started;
      },
    });
    const late = performance.now() + 5000;
    let left;
    do {
      const { stdout } = await run('cat /proc/[0-9]*/stat 2>/dev/null');
      left = stdout.split('\n').filter((line) => line.includes(') Z ')).length;
    } while (left > 0 && performance.now() < late);
    kernel.terminate();
    folder.close();
    return { status, signal, zombies: left };
  },

  async many(name, host, total, side) {
    const kernel = await booted(optionsOf(host));
    let left = Number(total);
    on = true;
    const kill = async () => {
      while (left-- > 0) {
        const terminal = await spinning(kernel, name);
        terminal.signal('SIGKILL');
        await terminal.ended;
      }
    };
    await Promise.all(Array.from({ length: Number(side) }, kill));
    const told = { kills: stops.size, running: running(), again: again() };
    kernel.terminate();
    return told;
  },

  async inline() {
    const kernel = await booted({
      blocking: 'async',
      emscripten: 'kernel',
      asyncProcess: { inline: asyncProcessEntry },
    });
    await install(kernel, 'wasm-bash', 'wasm-coreutils', 'wasm-util-linux');
    const run = (script) => kernel.run(['bash', '-c', script], { cwd: '/' });
    const held = 'exec 9>/lock; flock 9; echo $BASHPID > /pid; exec killspin';
    const piped = run(`(${held}) | cat; echo "cat ended"`);
    let pid = '';
    await until(async () => (pid = (await run('cat /pid 2>/dev/null')).stdout.trim()) !== '');
    const state = async () => (await run(`flock -n /lock echo free || echo taken`)).stdout.trim();
    await until(async () => (await run(`cat /proc/${pid}/comm`)).stdout.includes('killspin'));
    const before = await state();
    await run(`kill -KILL ${pid}`);
    const { stdout } = await piped;
    const after = await state();
    const listed = (await run(`[ -e /proc/${pid} ] && echo listed || echo gone`)).stdout.trim();
    kernel.terminate();
    return { before, stdout, after, listed };
  },
};

if (isMainThread) {
  const [name, ...args] = process.argv.slice(2);
  const told = await cases[name](...args);
  console.log(JSON.stringify(told));
}
