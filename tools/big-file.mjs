import { existsSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const MiB = 2 ** 20;
const SAFE = 256 * MiB;

const WARNING = `
  Refusing to write more than ${SAFE / MiB} MiB.

  A 1.1 GiB file through tmpfs peaked at 18 GB of RSS (about 16x the file),
  enough to take a laptop down. Do NOT run the >1 GiB case on a workstation,
  and never on Lars's Mac. Measure a small file and extrapolate instead.

  Only on a disposable machine with the memory to spare:
    SLICC_BIG_FILE_I_HAVE_THE_RAM=1 node --max-old-space-size=8192 --import fake-indexeddb/auto tools/big-file.mjs <bytes>
`;

async function install(kernel, name) {
  const pkg = '@ai-ecoverse/wasm-' + name;
  for (const file of ['package.json', 'bin/' + name, 'bin/' + name + '.wasm']) {
    const bytes = await readFile(new URL('../node_modules/' + pkg + '/' + file, import.meta.url));
    await kernel.writeFile('/node_modules/' + pkg + '/' + file, bytes);
  }
}

async function startKernel() {
  const { createNodeKernel } = await import('@ai-ecoverse/slicc-kernel/node');
  return createNodeKernel();
}

async function measure(size, start) {
  const kernel = await start();
  try {
    await install(kernel, 'bash');
    await install(kernel, 'coreutils');
    const dir = await kernel.run(['mkdir', '-p', '/mnt/t']);
    if (dir.status !== 0) throw new Error(dir.stderr || 'cannot create mount point');
    await kernel.mount({
      type: 'tmpfs',
      source: 'none',
      target: '/mnt/t',
      options: { maxfile: String(Math.max(size, MiB)) },
    });
    const run = (bytes) =>
      kernel.run([
        'bash',
        '-c',
        `head -c ${bytes} /dev/urandom > /mnt/t/big && wc -c < /mnt/t/big && rm /mnt/t/big`,
      ]);
    const warm = await run(MiB);
    if (warm.status !== 0 || Number(warm.stdout.trim()) !== MiB)
      throw new Error(warm.stderr || 'warm-up failed');
    const before = process.resourceUsage().maxRSS * 1024;
    const started = Date.now();
    const result = await run(size);
    const peak = process.resourceUsage().maxRSS * 1024;
    return {
      size,
      status: result.status,
      read: Number(result.stdout.trim()),
      seconds: (Date.now() - started) / 1000,
      peakRss: peak,
      rssBefore: before,
      ratio: Number(((peak - before) / size).toFixed(2)),
    };
  } finally {
    await kernel.terminate();
  }
}

export async function main(arg, { env = process.env, output = console, start = startKernel } = {}) {
  const size = Number(arg ?? 64 * MiB);
  if (!Number.isSafeInteger(size) || size <= 0) {
    output.error('usage: node --import fake-indexeddb/auto tools/big-file.mjs [bytes]');
    return 2;
  }
  if (size > SAFE && env.SLICC_BIG_FILE_I_HAVE_THE_RAM !== '1') {
    output.error(WARNING);
    return 2;
  }
  try {
    const result = await measure(size, start);
    output.log(JSON.stringify(result));
    return result.status === 0 && result.read === size ? 0 : 1;
  } catch (error) {
    output.error(error.message);
    return 1;
  }
}

const started = process.argv[1];
if (started && existsSync(started) && realpathSync(started) === fileURLToPath(import.meta.url))
  process.exitCode = await main(process.argv[2]);
