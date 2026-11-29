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
const deploy = (secrets) =>
  exec(
    join(REPO, 'node_modules/.bin/wrangler'),
    ['deploy', '--name', name, '--secrets-file', secrets, ...config],
    {
      cwd: REPO,
      env: {
        ...env,
        CLOUDFLARE_API_TOKEN: token,
        CLOUDFLARE_ACCOUNT_ID: account,
        WRANGLER_SEND_METRICS: 'false',
      },
      timeout: 120_000,
    }
  ).catch(() => {
    throw new Error(`wrangler deploy failed for ${name}`);
  });

async function removeWorker() {
  const url = `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/${name}`;
  const headers = { authorization: `Bearer ${token}` };
  const response = await fetch(`${url}?force=true`, {
    method: 'DELETE',
    headers,
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok && response.status !== 404) {
    throw new Error(`deleting ${name} returned HTTP ${response.status}`);
  }
  await until(
    async () => {
      const settings = await fetch(`${url}/settings`, {
        headers,
        signal: AbortSignal.timeout(10_000),
      });
      return settings.status === 404;
    },
    { timeoutMs: 30_000, everyMs: 1000 }
  );
  console.log(`Deleted ${name} (verified HTTP 404)`);
}

const scratch = await mkdtemp(join(tmpdir(), 'slicc-frozen-clock-'));
try {
  const secrets = join(scratch, 'secrets.json');
  await writeFile(secrets, JSON.stringify({ KEY: key }), { mode: 0o600 });
  try {
    const { stdout } = await deploy(secrets);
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
    await removeWorker();
  }
} finally {
  await rm(scratch, { recursive: true, force: true });
}
