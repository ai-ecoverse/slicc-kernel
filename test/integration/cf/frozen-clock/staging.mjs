import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { deployedOrigin } from '../../../../tools/cf-staging.mjs';
import { REPO, until } from '../cloudflare-fixture/dev.mjs';

const {
  GITHUB_RUN_ID: run,
  GITHUB_RUN_ATTEMPT: attempt,
  SLICC_KERNEL_CLOUDFLARE_API_TOKEN: token,
  SLICC_KERNEL_CLOUDFLARE_ACCOUNT_ID: account,
  ...env
} = process.env;
if (!token || !account) throw new Error('the Cloudflare staging credentials are missing');
if (!/^\d+$/.test(run ?? '') || !/^\d+$/.test(attempt ?? '')) {
  throw new Error('the staging fixture requires a GitHub run ID and attempt');
}

const name = `slicc-kernel-waits-${run}-${attempt}`;
const key = randomBytes(24).toString('hex');
const config = ['--config', 'test/integration/cf/cloudflare-fixture/wrangler.json'];
const exec = promisify(execFile);
const wrangler = (verb, args) =>
  exec(join(REPO, 'node_modules/.bin/wrangler'), [verb, ...args, ...config], {
    cwd: REPO,
    env: {
      ...env,
      CLOUDFLARE_API_TOKEN: token,
      CLOUDFLARE_ACCOUNT_ID: account,
      WRANGLER_SEND_METRICS: 'false',
    },
    timeout: 120_000,
  }).catch(() => {
    throw new Error(`wrangler ${verb} failed for ${name}`);
  });

const scratch = await mkdtemp(join(tmpdir(), 'slicc-frozen-clock-'));
try {
  const secrets = join(scratch, 'secrets.json');
  await writeFile(secrets, JSON.stringify({ KEY: key }), { mode: 0o600 });
  try {
    const { stdout } = await wrangler('deploy', ['--name', name, '--secrets-file', secrets]);
    const origin = deployedOrigin(stdout, name);
    if (!origin) throw new Error(`missing workers.dev address for ${name}`);
    await until(
      async () => {
        const response = await fetch(`${origin}/ready?do=ready`, {
          headers: { 'x-slicc-key': key },
          signal: AbortSignal.timeout(10_000),
        }).catch(() => undefined);
        return (
          response?.status === 404 &&
          (await response.json().catch(() => null))?.error === 'unknown route'
        );
      },
      { timeoutMs: 90_000, everyMs: 1000 }
    );
    const row = fileURLToPath(new URL('./sigwait.test.mjs', import.meta.url));
    const status = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--test', '--test-concurrency=1', row], {
        cwd: REPO,
        env: { ...env, SLICC_CF_FIXTURE_URL: origin, SLICC_CF_FIXTURE_KEY: key },
        stdio: 'inherit',
      });
      child.once('error', reject);
      child.once('close', resolve);
    });
    process.exitCode = status ?? 1;
  } finally {
    await wrangler('delete', [name, '--force']);
    console.log(`Deleted ${name}`);
  }
} finally {
  await rm(scratch, { recursive: true, force: true });
}
