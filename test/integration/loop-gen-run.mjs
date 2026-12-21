import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';
import { OPTIONS, withLoopChecks } from './loop-gen-proto.mjs';

const MODULES = fileURLToPath(new URL('../../node_modules/@ai-ecoverse/', import.meta.url));
const EVAL = 19208;
export const VARIANTS = {
  base: null,
  all: {},
  count: { count: true },
  blocks: { zero: true },
  skipeval: { keep: (i) => i !== EVAL },
  onlyeval: { keep: (i) => i === EVAL },
};
const WORK = {
  gen: 'sum(i*i for i in range(3_000_000))',
  for: 's=0\nfor i in range(3_000_000): s += i',
  sumrange: 'sum(range(10_000_000))',
};
const RESET = {
  keep: undefined,
  count: false,
  zero: false,
  pad: 0,
  nocall: false,
  nohint: false,
  global: undefined,
  ifcall: undefined,
};

async function install(kernel, base, to) {
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(to + relative(base, file), await readFile(file));
  }
}

export async function measure(names, rounds) {
  const src = new Uint8Array(await readFile(join(MODULES, 'wasix-python/bin/python.wasm')));
  const kernel = await createNodeKernel();
  const home = '/node_modules/@ai-ecoverse/wasix-python/';
  await install(kernel, join(MODULES, 'wasix-python/'), home);
  for (const name of names) {
    const variant = VARIANTS[name];
    let bytes = src;
    if (variant) {
      Object.assign(OPTIONS, RESET, variant);
      bytes = withLoopChecks(src);
    }
    await kernel.writeFile(`/node_modules/yv-${name}/bin/python.wasm`, bytes);
    await kernel.writeFile(
      `/node_modules/yv-${name}/package.json`,
      JSON.stringify({
        name: `yv-${name}`,
        slicc: {
          abi: 'wasi',
          commands: {
            [`python-${name}`]: {
              wasm: 'bin/python.wasm',
              argv0Path: true,
              env: { PYTHONHOME: home, PYTHONDONTWRITEBYTECODE: '1' },
              args: ['-X', `slicc_home=${home}`],
            },
          },
        },
      })
    );
  }
  const results = {};
  try {
    for (const [work, line] of Object.entries(WORK)) {
      const code = `import time\nt=time.perf_counter()\n${line}\nprint(round(time.perf_counter()-t, 4))`;
      for (let r = 0; r <= rounds; r++) {
        for (const name of names) {
          const got = await kernel.run([`python-${name}`, '-c', code], { cwd: '/tmp' });
          if (got.status !== 0) throw new Error(`${name}: ${got.stderr}`);
          if (r > 0) ((results[work] ??= {})[name] ??= []).push(Number(got.stdout) * 1000);
        }
      }
    }
  } finally {
    kernel.terminate();
  }
  return results;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const names = process.argv[2].split(',');
  const rounds = Number(process.argv[3]);
  process.stdout.write(`${JSON.stringify(await measure(names, rounds))}\n`);
  process.exit(0);
}
