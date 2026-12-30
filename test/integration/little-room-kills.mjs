import { setTimeout as sleep } from 'node:timers/promises';
import { attachKernel, createNodeKernel } from '../../dist/node.js';
import { refusals, tries } from './little-room.mjs';
import { install } from './packages.mjs';

const TRIES_PER_START = 3;
const HOG = ['python3', '-c', 'import time; time.sleep(100)'];
const NEW = "python3 -c 'import time; time.sleep(90)'";
const STARTS = { exec: `exec ${NEW}`, spawn: `${NEW}; :` };

const [options, how, kill] = JSON.parse(process.argv[2]);
const kernel = await createNodeKernel(options);
await install(kernel, 'wasm-bash', 'wasm-coreutils', 'wasix-python');
const client = await attachKernel(await kernel.connect({ user: 'root' }));
const cwd = '/';
const live = async () =>
  (await kernel.run(['cat', '/proc/sys/kernel/slicc_wasm_memories'])).stdout.split(' ')[0];
const started = async () => {
  const ps = await client.ps();
  return ps.filter(({ argv }) => argv.join(' ').includes('sleep(90)') && !argv.includes('bash'));
};

async function refused(before) {
  while (refusals() < before + TRIES_PER_START) await sleep(5);
  await sleep(50);
}

const KILLS = {
  async KILL(argv, waits) {
    const old = await client.spawn(argv, { cwd });
    await waits();
    await old.signal('SIGKILL');
    return old.exited;
  },
  async TERM(argv, waits) {
    const old = await client.spawn(argv, { cwd });
    await waits();
    await old.signal('SIGTERM');
    return old.exited;
  },
  async group(argv, waits) {
    const old = await kernel.openTerminal(argv, { cwd });
    await waits();
    const { pgid } = (await client.ps()).find(({ argv }) => argv.join(' ').includes('sleep(90)'));
    await kernel.run(['bash', '-c', `kill -9 -- -${pgid}`]);
    return old.exited;
  },
  async interrupt(argv, waits) {
    const old = await kernel.openTerminal(argv, { cwd });
    await waits();
    old.write('\x03');
    return old.exited;
  },
};

const hog = await client.spawn(HOG, { cwd });
while (!(await client.ps()).some(({ pid }) => pid === hog.pid)) await sleep(5);
await sleep(300);
const before = refusals();
const exited = await KILLS[kill](['bash', '-c', STARTS[how]], () => refused(before));
const left = (await started()).length;
while (how === 'spawn' && (await started()).length > 0) await sleep(5);
const next = refusals();
const later = client.spawn(['python3', '-c', 'print("in")'], { cwd });
await refused(next);
const tried = tries();
await hog.signal('SIGKILL');
await hog.exited;
const status = await (await later).exited;
await sleep(200);
const more = tries() - tried;
const said = [
  exited.status ?? exited,
  how === 'exec' ? left : 0,
  status,
  (await started()).length,
  await live(),
  more,
];
process.stdout.write(JSON.stringify(said), () => process.exit(0));
