import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { deployedOrigin } from '../../../../tools/cf-staging.mjs';

const REPO = fileURLToPath(new URL('../../../../', import.meta.url));
const CONFIG = 'test/integration/cf/cloudflare-fixture/wrangler.json';
const NAME = 'slicc-kernel-probe-1927';
const API = 'https://api.cloudflare.com/client/v4';
const OWN = ['SLICC_KERNEL_CLOUDFLARE_API_TOKEN', 'SLICC_KERNEL_CLOUDFLARE_ACCOUNT_ID'];

const token = process.env.SLICC_KERNEL_CLOUDFLARE_API_TOKEN;
const account = process.env.SLICC_KERNEL_CLOUDFLARE_ACCOUNT_ID;
if (!token || !account) throw new Error('the staging secrets are not set');
const auth = { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account };

function run(command, args, env, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: REPO,
      env,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk;
    });
    child.stderr.on('data', (chunk) => {
      output += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(output);
      else reject(new Error(`${args[0]} exited with ${code}: ${output.slice(-2000)}`));
    });
    if (input !== undefined) child.stdin.end(input);
  });
}

const wrangler = (args, input) =>
  run(
    `${REPO}node_modules/.bin/wrangler`,
    args,
    { ...process.env, ...auth, WRANGLER_SEND_METRICS: 'false', NO_COLOR: '1', CI: '1' },
    input
  );

function probe(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        '--test',
        '--test-timeout=900000',
        '--test-reporter=spec',
        'test/integration/cf/frozen-clock/probe.test.mjs',
      ],
      { cwd: REPO, env, stdio: 'inherit' }
    );
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
  });
}

async function script() {
  const response = await fetch(`${API}/accounts/${account}/workers/scripts/${NAME}/settings`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(30_000),
  });
  return response.status;
}

let status = 1;
try {
  const deployed = await wrangler(['deploy', '--config', CONFIG, '--name', NAME]);
  const origin = deployedOrigin(deployed, NAME);
  if (!origin) throw new Error(`wrangler deploy printed no workers.dev address for ${NAME}`);
  console.log(`deployed ${NAME} at ${origin}`);
  const key = randomBytes(24).toString('hex');
  console.log(`::add-mask::${key}`);
  await wrangler(['secret', 'put', 'KEY', '--config', CONFIG, '--name', NAME], key);
  for (let tries = 0; tries < 60; tries++) {
    const answer = await fetch(`${origin}/ready?do=ready`, {
      headers: { 'x-slicc-key': key },
      signal: AbortSignal.timeout(30_000),
    }).catch(() => undefined);
    if (answer && answer.status !== 403 && answer.status < 500) break;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  const env = { ...process.env, SLICC_CF_FIXTURE_URL: origin, SLICC_CF_FIXTURE_KEY: key };
  for (const name of OWN) delete env[name];
  status = await probe(env);
} finally {
  const removed = await wrangler(['delete', NAME, '--config', CONFIG, '--force']).catch(
    (error) => `the delete failed: ${error.message}`
  );
  console.log(removed.split('\n').slice(-6).join('\n'));
  const after = await script().catch((error) => error.message);
  console.log(`${NAME} after the delete: ${after}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n${NAME} after the delete: ${after}\n`);
  }
}
process.exitCode = status;
