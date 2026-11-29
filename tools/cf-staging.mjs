import { spawn } from 'node:child_process';
import { appendFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { HEADER, maskedKey, SECRET, unusable } from './staging-key.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const CONFIG = 'examples/cloudflare-computer/wrangler.json';
const FIXTURE = 'test/integration/cf/cloudflare-fixture/wrangler.json';
const API = 'https://api.cloudflare.com/client/v4';
export const PREFIX = 'slicc-kernel-do-pr-';
export const LIFETIME_MS = 24 * 60 * 60 * 1000;
export const STALE_MS = LIFETIME_MS;

export function pullRequestOf(ref) {
  const found = /^refs\/pull\/(\d+)\//.exec(ref ?? '');
  return found ? Number(found[1]) : undefined;
}

export function workerName(pr) {
  return `${PREFIX}${pr}`;
}

export function fixtureName(pr) {
  return `${workerName(pr)}-waits`;
}

export function deployedOrigin(output, name) {
  const found = new RegExp(`https://${name}\\.[a-z0-9-]+\\.workers\\.dev`).exec(output);
  return found?.[0];
}

export function staleWorkers(scripts, keep, now = Date.now()) {
  return scripts
    .filter((script) => typeof script.id === 'string' && script.id.startsWith(PREFIX))
    .filter((script) => script.id !== keep)
    .filter((script) => now - Date.parse(script.modified_on) > STALE_MS)
    .map((script) => script.id);
}

export function stagingUrl(origin, fixture) {
  const url = new URL(`${origin}/`);
  if (fixture) url.searchParams.set('fixture', fixture);
  return url.href;
}

async function status(call, url, headers) {
  return call(url, { headers, signal: AbortSignal.timeout(10_000) }).then(
    async (response) => {
      await response.body?.cancel();
      return response.status;
    },
    () => undefined
  );
}

export async function answers(origin, key, { call = fetch, tries = 12, pauseMs = 5000 } = {}) {
  const url = `${origin}/ready`;
  for (let left = tries; left > 0; left--) {
    const refused = await status(call, url, {});
    const allowed = await status(call, url, { [HEADER]: key });
    if (refused === 403 && allowed !== undefined && allowed !== 403 && allowed !== 410) return true;
    if (left > 1) await new Promise((resolve) => setTimeout(resolve, pauseMs));
  }
  return false;
}

export function childEnv(inherited, extra) {
  const env = { ...inherited, ...extra, WRANGLER_SEND_METRICS: 'false', NO_COLOR: '1', CI: '1' };
  delete env[SECRET];
  return env;
}

export function wrangler(args, env, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(`${REPO}node_modules/.bin/wrangler`, args, {
      cwd: REPO,
      env: childEnv(process.env, env),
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
      else reject(new Error(`wrangler ${args[0]} exited with ${code}: ${output.slice(-2000)}`));
    });
    if (input !== undefined) child.stdin.end(input);
  });
}

async function retried(work, tries = 3, pauseMs = 5000) {
  for (let left = tries; ; left--) {
    try {
      return await work();
    } catch (error) {
      if (left <= 1) throw error;
      await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
  }
}

async function api(path, token, { method = 'GET', call = fetch } = {}) {
  const response = await call(`${API}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(30_000),
  });
  const body = await response.json();
  if (!response.ok || !body.success) throw new Error(`${method} ${path}: ${response.status}`);
  return body.result;
}

async function accountOf(token, given) {
  if (given) return given;
  const accounts = await api('/accounts', token);
  return accounts.length === 1 ? accounts[0].id : undefined;
}

export async function sweep(token, account, keep, call = fetch) {
  const scripts = await api(`/accounts/${account}/workers/scripts`, token, { call });
  const gone = [];
  const kept = [];
  for (const name of staleWorkers(scripts, keep)) {
    const path = `/accounts/${account}/workers/scripts/${name}?force=true`;
    await api(path, token, { method: 'DELETE', call }).then(
      () => gone.push(name),
      (error) => kept.push(`${name}: ${error.message}`)
    );
  }
  return { gone, kept };
}

async function deployed(run, config, name, { expires, runId, auth, secret }) {
  const vars = ['--var', `EXPIRES:${expires}`, '--var', `RUN:${runId}`];
  const printed = await retried(() =>
    run(['deploy', '--config', config, '--name', name, ...vars], auth)
  );
  const origin = deployedOrigin(printed, name);
  if (!origin) throw new Error(`wrangler deploy printed no workers.dev address for ${name}`);
  const put = ['secret', 'put', 'KEY_SECRET', '--config', config, '--name', name];
  await retried(() => run(put, auth, secret));
  return origin;
}

export async function staging(env = process.env, login = false, run = wrangler, probe = {}) {
  const token = env.SLICC_KERNEL_CLOUDFLARE_API_TOKEN;
  if (!token && !login) return { skipped: 'SLICC_KERNEL_CLOUDFLARE_API_TOKEN is not set' };
  const pr = pullRequestOf(env.GITHUB_REF);
  if (pr === undefined) return { skipped: `${env.GITHUB_REF || 'this run'} is not a pull request` };
  if (!existsSync(`${REPO}dist/cloudflare.js`)) return { skipped: 'dist/cloudflare.js is missing' };
  const unfit = unusable(env);
  if (unfit) return { skipped: unfit };
  const key = await maskedKey(env);
  const secret = env[SECRET].trim();
  const runId = env.GITHUB_RUN_ID;
  const name = workerName(pr);
  const account = token
    ? await accountOf(token, env.SLICC_KERNEL_CLOUDFLARE_ACCOUNT_ID)
    : env.SLICC_KERNEL_CLOUDFLARE_ACCOUNT_ID;
  const auth = {
    ...(token ? { CLOUDFLARE_API_TOKEN: token } : {}),
    ...(account ? { CLOUDFLARE_ACCOUNT_ID: account } : {}),
  };
  const expires = Date.now() + LIFETIME_MS;
  const given = { expires, runId, auth, secret };
  const origin = await deployed(run, CONFIG, name, given);
  const waits = fixtureName(pr);
  const fixture = await deployed(run, FIXTURE, waits, given).then(
    (at) => ({ name: waits, origin: at }),
    (error) => ({ name: waits, failed: error.message })
  );
  const answered = await answers(origin, key, probe);
  if (fixture.origin) fixture.answered = await answers(fixture.origin, key, probe);
  const none = { gone: [], kept: [] };
  const swept =
    token && account
      ? await sweep(token, account, name).catch((error) => ({ gone: [], kept: [error.message] }))
      : none;
  const url = stagingUrl(origin, fixture.origin);
  return { name, origin, url, answered, expires, fixture, swept };
}

const headline = (message) => String(message).split('\n')[0];

export async function main(argv = process.argv, env = process.env, run = wrangler, probe = {}) {
  const login = argv.includes('--wrangler-login');
  let result;
  try {
    result = await staging(env, login, run, probe);
  } catch (error) {
    result = { skipped: `the deploy failed: ${error.message}` };
    console.error(`::warning title=Staging::${headline(error.message)}`);
  }
  if (result.skipped) {
    console.log(`No staging Worker: ${result.skipped}.`);
    return;
  }
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `url=${result.url}\n`);
  else console.log(result.url);
  const until = new Date(result.expires).toISOString();
  console.log(`Staging Worker \`${result.name}\` at ${result.origin}, until ${until}.`);
  const { fixture } = result;
  if (!result.answered) {
    console.error(`::warning title=Staging::${result.name} does not answer the run's staging key`);
  }
  if (fixture.origin) {
    console.log(`Frozen-clock fixture \`${fixture.name}\` at ${fixture.origin}, until ${until}.`);
    if (!fixture.answered) {
      console.error(
        `::warning title=Staging::${fixture.name} does not answer the run's staging key`
      );
    }
  } else {
    console.error(`::warning title=Staging::no frozen-clock fixture: ${headline(fixture.failed)}`);
  }
  for (const name of result.swept.gone) {
    console.log(`Deleted the expired staging Worker \`${name}\`.`);
  }
  for (const why of result.swept.kept) {
    console.error(`::warning title=Staging::an expired staging Worker stays: ${why}`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
