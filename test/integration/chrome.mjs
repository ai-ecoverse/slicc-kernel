import { realpathSync } from 'node:fs';
import { argv, env } from 'node:process';
import { fileURLToPath } from 'node:url';
import { serve, launch as start } from '@ai-ecoverse/slicc-shared-web/harness';

const options = {
  roots: [
    ['/dist/', 'dist/'],
    ['/node_modules/@ai-ecoverse/', 'node_modules/@ai-ecoverse/'],
    ['/fixtures/', 'test/integration/fixtures/'],
    ['/registry/', 'test/integration/.registry/'],
    ['/', 'test/integration/page/'],
  ],
  isolated: true,
  timeout: 150000,
  coverage: env.SLICC_COVERAGE ? ['/dist/'] : [],
  ...(env.SLICC_COVERAGE
    ? { exits: { '/dist/process-worker.js': [/WASM_PROCESS_EXIT, code/, /WASM_PROCESS_ERROR,$/] } }
    : {}),
};

export const launch = (args = [], more = {}) => start({ ...options, ...more, args });

const real = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

if (argv[1] && real(argv[1]) === real(fileURLToPath(import.meta.url))) {
  const { url } = await serve({ ...options, port: Number(env.PORT ?? 8080) });
  console.log(`slicc-kernel test page on ${url}`);
}
