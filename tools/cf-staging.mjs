import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, lstatSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { chmod, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HEADER, maskedKey, SECRET, unusable } from './staging-key.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const CHECKOUT = realpathSync(REPO);
export const RUN_DIR = 'slicc-staging-run-';
export const RUN_DIR_NAME = new RegExp(`^${RUN_DIR}[A-Za-z0-9]{6}$`);
export const STALE_DIR_MS = 60 * 60 * 1000;
const CONFIG = 'examples/cloudflare-computer/wrangler.json';
const FIXTURE = 'test/integration/cf/cloudflare-fixture/wrangler.json';
const API = 'https://api.cloudflare.com/client/v4';
const headline = (message) => String(message).split('\n')[0];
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
  const init = { headers, redirect: 'manual', signal: AbortSignal.timeout(10_000) };
  return call(url, init).then(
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
    if (refused === 403 && allowed === 404) return true;
    if (left > 1) await new Promise((resolve) => setTimeout(resolve, pauseMs));
  }
  return false;
}

export const PASSED = [
  'PATH',
  'HOME',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_RUNTIME_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
];

export function childEnv(inherited, extra = {}) {
  const env = {};
  for (const name of PASSED) if (typeof inherited[name] === 'string') env[name] = inherited[name];
  return { ...env, ...extra, WRANGLER_SEND_METRICS: 'false', NO_COLOR: '1', CI: '1' };
}

export function apiCodes(output) {
  return [...new Set([...output.matchAll(/\[code: (\d+)\]/g)].map((found) => Number(found[1])))];
}

export const wranglerAt = (bin) => (args, env) =>
  new Promise((done, reject) => {
    const child = spawn(bin, args, {
      cwd: REPO,
      env: childEnv(process.env, env),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk;
    });
    child.stderr.on('data', (chunk) => {
      output += chunk;
    });
    child.on('error', () => reject(new Error(`wrangler ${args[0]} did not start`)));
    child.on('close', (code) => {
      if (code === 0) return done(output);
      const codes = apiCodes(output);
      const said = codes.length > 0 ? ` (Cloudflare API codes ${codes.join(', ')})` : '';
      reject(Object.assign(new Error(`wrangler ${args[0]} exited with ${code}${said}`), { codes }));
    });
  });

export const wrangler = wranglerAt(`${REPO}node_modules/.bin/wrangler`);

async function retried(work, pauseMs = 5000, tries = 3) {
  for (let left = tries; ; left--) {
    try {
      return await work();
    } catch (error) {
      if (left <= 1) throw error;
      await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
  }
}

function asked(path, token, method, call) {
  return call(`${API}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}` },
    redirect: 'manual',
    signal: AbortSignal.timeout(30_000),
  });
}

async function api(path, token, { method = 'GET', call = fetch } = {}) {
  const response = await asked(path, token, method, call);
  const body = response.ok ? await response.json().catch(() => undefined) : undefined;
  if (!body?.success) {
    if (!response.bodyUsed) await response.body?.cancel();
    throw new Error(`${method} ${path}: ${response.status}`);
  }
  return body.result;
}

async function accountOf(token, given, call) {
  if (given) return given;
  const accounts = await api('/accounts', token, { call });
  return accounts.length === 1 ? accounts[0].id : undefined;
}

export async function absent(token, account, name, call = fetch) {
  if (!token || !account) return false;
  try {
    const response = await asked(
      `/accounts/${account}/workers/scripts/${name}`,
      token,
      'GET',
      call
    );
    const status = response.status;
    await response.body?.cancel();
    return status === 404;
  } catch {
    return false;
  }
}

const real = (path) => (path && existsSync(path) ? realpathSync(path) : undefined);

export function sweptRoot(env) {
  const root = real(env.RUNNER_TEMP);
  if (!root || `${root}/`.startsWith(`${CHECKOUT}/`)) return undefined;
  return root;
}

function newest(path, stat) {
  let at = stat.mtimeMs;
  for (const entry of readdirSync(path)) {
    const inner = lstatSync(join(path, entry), { throwIfNoEntry: false });
    if (inner && inner.mtimeMs > at) at = inner.mtimeMs;
  }
  return at;
}

export function staleRunDirs(env, now = Date.now()) {
  const root = sweptRoot(env);
  if (!root) return [];
  const own = real(env.SLICC_STAGING_SECRETS);
  const gone = [];
  for (const name of readdirSync(root).filter((entry) => RUN_DIR_NAME.test(entry))) {
    const path = join(root, name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isDirectory() || path === own || now - newest(path, stat) <= STALE_DIR_MS) continue;
    rmSync(path, { recursive: true, force: true });
    gone.push(name);
  }
  return gone;
}

export function secretsBase(env) {
  const given = env.SLICC_STAGING_SECRETS;
  if (env.GITHUB_ACTIONS !== 'true') return { at: given || env.RUNNER_TEMP || tmpdir() };
  try {
    const at = realpathSync(given);
    if (dirname(at) === realpathSync(env.RUNNER_TEMP) && RUN_DIR_NAME.test(basename(at))) {
      return { at };
    }
  } catch {}
  return {
    skipped:
      'on GitHub Actions the deploy runs through tools/cf-staging.sh, which gives it its own directory under RUNNER_TEMP',
  };
}

export async function withSecrets(secrets, base, work) {
  const root = await realpath(base);
  if (`${root}/`.startsWith(`${CHECKOUT}/`))
    throw new Error('the secrets file must live outside the checkout');
  const dir = await mkdtemp(join(root, 'slicc-staging-'));
  const drop = () => rmSync(dir, { recursive: true, force: true });
  const signals = ['SIGINT', 'SIGTERM'];
  const quiet = () => {
    for (const name of signals) process.off(name, stopped);
    process.off('exit', drop);
  };
  const stopped = (signal) => {
    drop();
    quiet();
    process.kill(process.pid, signal);
  };
  for (const name of signals) process.on(name, stopped);
  process.on('exit', drop);
  try {
    await chmod(dir, 0o700);
    const file = join(dir, 'secrets.json');
    await writeFile(file, JSON.stringify(secrets), { mode: 0o600, flag: 'wx' });
    return await work(file);
  } finally {
    quiet();
    drop();
  }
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

async function removed(run, config, name, given, options) {
  const args = ['delete', name, '--config', config, '--force'];
  await retried(() => run(args, given.auth), options.retryMs).catch(() => undefined);
  return absent(given.token, given.account, name, options.api);
}

async function deployed(run, config, name, given, options) {
  const { expires, runId, auth, secret, key, temp } = given;
  let armed = false;
  try {
    const args = ['deploy', '--config', config, '--name', name];
    const vars = ['--var', `EXPIRES:${expires}`, '--var', `RUN:${runId}`];
    const printed = await withSecrets({ KEY_SECRET: secret }, temp, (file) => {
      armed = true;
      return retried(() => run([...args, ...vars, '--secrets-file', file], auth), options.retryMs);
    });
    const origin = deployedOrigin(printed, name);
    if (!origin) throw new Error(`wrangler deploy printed no workers.dev address for ${name}`);
    if (!(await answers(origin, key, options))) {
      throw new Error(
        `${name} does not refuse a request without the run's staging key and take one with it`
      );
    }
    return origin;
  } catch (error) {
    const why = headline(error?.message);
    if (!armed) throw new Error(`${why}, before any upload of ${name}`);
    if (await removed(run, config, name, given, options)) {
      throw new Error(`${why}, so ${name} is deleted`);
    }
    throw Object.assign(new Error(`${why}, and ${name} could not be deleted`), { stranded: true });
  }
}

export async function staging(env = process.env, login = false, run = wrangler, options = {}) {
  staleRunDirs(env);
  const token = env.SLICC_KERNEL_CLOUDFLARE_API_TOKEN;
  if (!token && !login) return { skipped: 'SLICC_KERNEL_CLOUDFLARE_API_TOKEN is not set' };
  const pr = pullRequestOf(env.GITHUB_REF);
  if (pr === undefined) return { skipped: `${env.GITHUB_REF || 'this run'} is not a pull request` };
  if (!existsSync(`${REPO}dist/cloudflare.js`)) return { skipped: 'dist/cloudflare.js is missing' };
  const unfit = unusable(env);
  if (unfit) return { skipped: unfit };
  const base = secretsBase(env);
  if (base.skipped) return base;
  const key = await maskedKey(env);
  const secret = env[SECRET].trim();
  const runId = env.GITHUB_RUN_ID;
  const name = workerName(pr);
  const account = token
    ? await accountOf(token, env.SLICC_KERNEL_CLOUDFLARE_ACCOUNT_ID, options.api)
    : env.SLICC_KERNEL_CLOUDFLARE_ACCOUNT_ID;
  const auth = {
    ...(token ? { CLOUDFLARE_API_TOKEN: token } : {}),
    ...(account ? { CLOUDFLARE_ACCOUNT_ID: account } : {}),
  };
  const expires = Date.now() + LIFETIME_MS;
  const temp = base.at;
  const given = { expires, runId, auth, secret, key, temp, token, account };
  const origin = await deployed(run, CONFIG, name, given, options);
  const waits = fixtureName(pr);
  const fixture = await deployed(run, FIXTURE, waits, given, options).then(
    (at) => ({ name: waits, origin: at }),
    (error) => {
      if (error.stranded) throw error;
      return { name: waits, failed: error.message };
    }
  );
  const none = { gone: [], kept: [] };
  const swept =
    token && account
      ? await sweep(token, account, name, options.api).catch((error) => ({
          gone: [],
          kept: [headline(error.message)],
        }))
      : none;
  const url = stagingUrl(origin, fixture.origin);
  return { name, origin, url, expires, fixture, swept };
}

export async function main(argv = process.argv, env = process.env, run = wrangler, options = {}) {
  const login = argv.includes('--wrangler-login');
  let result;
  try {
    result = await staging(env, login, run, options);
  } catch (error) {
    result = { skipped: `the deploy failed: ${headline(error.message)}` };
    const level = error.stranded ? 'error' : 'warning';
    console.error(`::${level} title=Staging::${headline(error.message)}`);
    if (error.stranded) process.exitCode = 1;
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
  if (fixture.origin) {
    console.log(`Frozen-clock fixture \`${fixture.name}\` at ${fixture.origin}, until ${until}.`);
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

const started = existsSync(process.argv[1] ?? '') ? realpathSync(process.argv[1]) : undefined;
if (started === fileURLToPath(import.meta.url)) await main();
