import { readFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import threads from 'node:worker_threads';

const [ms, host, side] = [Number(process.argv[2]), process.argv[3], Number(process.argv[4])];
const { Worker } = threads;
const workers = new Set();
threads.Worker = class extends Worker {
  constructor(...args) {
    super(...args);
    workers.add(this);
    this.once('exit', () => workers.delete(this));
  }
  terminate() {
    this.told ??= performance.now();
    return super.terminate();
  }
  again() {
    return super.terminate();
  }
};
syncBuiltinESMExports();
const { createNodeKernel } = await import('../../dist/node.js');
const wait = (time) => new Promise((resolve) => setTimeout(resolve, time));
const kernel = await createNodeKernel(
  host === 'async' ? { blocking: 'async', emscripten: 'kernel' } : {}
);
const fixture = new URL('fixtures/killspin/', import.meta.url);
for (const file of ['package.json', 'bin/killspin.wasm'])
  await kernel.writeFile(`/node_modules/killspin/${file}`, await readFile(new URL(file, fixture)));

function sample(id) {
  process.report.excludeNetwork = true;
  const found = process.report.getReport().workers.find((w) => w.header?.threadId === id);
  const stack = found?.javascriptStack;
  return `${stack?.message}: ${(stack?.stack ?? []).slice(0, 12).join(' < ')}`;
}

async function study(worker) {
  const id = worker.threadId;
  const cpu = process.cpuUsage();
  await wait(1000);
  const used = process.cpuUsage(cpu);
  console.log(
    `STUCK ${host} worker ${id}, told ${Math.round(performance.now() - worker.told)} ms ago, all threads use ${((used.user + used.system) / 1e6).toFixed(2)} cores`
  );
  for (let i = 0; i < 10; i++) {
    await wait(13);
    console.log(`  ${sample(id).replaceAll(/file:\S*\/dist\//g, '')}`);
  }
  await wait(1000);
  console.log(`  after the samples: ${worker.threadId === -1 ? 'gone' : 'still there'}`);
  for (let n = 2; n < 8 && worker.threadId !== -1; n++) {
    void worker.again();
    await wait(1000);
    console.log(
      `  after terminate() number ${n}: ${worker.threadId === -1 ? 'gone' : 'still there'}`
    );
  }
}

const until = performance.now() + ms;
let kills = 0;
let stuck = 0;
const seen = new Set();
const run = async () => {
  while (performance.now() < until && stuck < 6) {
    let shown = '';
    const terminal = await kernel.openTerminal(['killspin'], {
      cwd: '/',
      onData: (bytes) => {
        shown += new TextDecoder().decode(bytes);
      },
    });
    while (!shown.includes('spinning')) await wait(5);
    terminal.signal('SIGKILL');
    await terminal.ended;
    kills++;
  }
};
const look = async () => {
  while (performance.now() < until) {
    await wait(500);
    for (const worker of workers) {
      if (worker.threadId === -1) workers.delete(worker);
      if (worker.threadId === -1 || seen.has(worker) || !(performance.now() - worker.told > 5000))
        continue;
      seen.add(worker);
      stuck++;
      if (stuck <= 6) await study(worker);
    }
  }
};
await Promise.all([look(), ...Array.from({ length: side }, run)]);
console.log(`${process.version} ${host}, ${side} at a time: ${kills} kills, ${stuck} stuck`);
process.exit(0);
