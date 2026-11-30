import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { childEnv } from '../../../../tools/cf-staging.mjs';
import { maskedKey, stagingKey, unusable } from '../../../../tools/staging-key.mjs';

export const REPO = fileURLToPath(new URL('../../../../', import.meta.url));

export function keyed(send = fetch) {
  return async (url, init) => {
    const response = await send(url, { ...init, redirect: 'manual' });
    if (response.status < 300 || response.status >= 400) return response;
    await response.body?.cancel();
    throw new Error(
      `${new URL(url).pathname} answered ${response.status}: a request with the staging key follows no redirect`
    );
  };
}

export function resetRetried(send = fetch, { tries = 3, waitMs = 250, onRetry = () => {} } = {}) {
  return async (url, init) => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await send(url, init);
      } catch (err) {
        if (attempt >= tries || err?.cause?.code !== 'ECONNRESET') throw err;
        onRetry(err, { url, method: init?.method ?? 'GET', attempt });
        await new Promise((resolve) => setTimeout(resolve, waitMs * attempt));
      }
    }
  };
}

function noteRetry(err, { url, method, attempt }) {
  const { pathname } = new URL(url);
  process.stderr.write(
    `${method} ${pathname}: ${err.cause.code} before any answer on try ${attempt}; trying again on a new connection\n`
  );
}

function readyUrl(log) {
  return log.match(/Ready on \S*?(http:\/\/127\.0\.0\.1:\d+)/)?.[1];
}

const unreachable = new Set();

export function skipLocally(t, why) {
  if (!why) return false;
  if (process.env.CI && !unreachable.has(why)) throw new Error(why);
  t.skip(why);
  return true;
}

function signal(group, name) {
  try {
    process.kill(-group, name);
    return true;
  } catch {
    return false;
  }
}

async function reaped(group, { graceMs = 5000, timeoutMs = 10_000 } = {}) {
  const started = Date.now();
  while (signal(group, 0) && Date.now() - started < timeoutMs) {
    if (Date.now() - started >= graceMs) signal(group, 'SIGKILL');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function accessOf(dir, plainKey) {
  if (plainKey) {
    const key = crypto.randomUUID();
    return { key, vars: ['--var', `KEY:${key}`] };
  }
  const secret = `${crypto.randomUUID()}${crypto.randomUUID()}`;
  const run = String(Date.now());
  const file = join(dir, 'staging.env');
  await writeFile(file, `KEY_SECRET=${secret}\n`, { mode: 0o600 });
  const key = await stagingKey(secret, run);
  return { key, secret, run, vars: ['--env-file', file, '--var', `RUN:${run}`] };
}

export async function startDev(
  config,
  {
    timeoutMs = 90_000,
    remote,
    persist,
    plainKey,
    bin = join(REPO, 'node_modules/.bin/wrangler'),
  } = {}
) {
  if (remote?.fail) throw new Error(remote.fail);
  if (remote?.skip) return { skip: remote.skip };
  if (remote?.url && remote?.key) {
    return {
      url: remote.url,
      key: remote.key,
      stop: async () => {},
      fetch: keyed(resetRetried(fetch, { onRetry: noteRetry })),
    };
  }
  if (!existsSync(join(REPO, 'dist/cloudflare.js'))) {
    return { skip: 'dist/cloudflare.js is missing; run npm run build first' };
  }
  if (!existsSync(join(REPO, 'node_modules/.bin/wrangler'))) {
    return { skip: 'wrangler is not installed; run npm install' };
  }
  const dir = await mkdtemp(join(tmpdir(), 'slicc-cf-'));
  const { vars, ...access } = await accessOf(dir, plainKey);
  const child = spawn(
    bin,
    [
      'dev',
      '--config',
      config,
      '--ip',
      '127.0.0.1',
      '--port',
      '0',
      '--inspector-port',
      '0',
      '--persist-to',
      persist ?? join(dir, 'state'),
      ...vars,
      '--show-interactive-dev-session=false',
    ],
    {
      cwd: dirname(config),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: childEnv(process.env),
    }
  );
  let log = '';
  const gather = (chunk) => {
    log += chunk.toString();
  };
  child.stdout.on('data', gather);
  child.stderr.on('data', gather);
  const exited = new Promise((resolve) =>
    child.once('exit', (code, cause) => resolve(cause ?? code))
  );
  const reap = () => signal(child.pid, 'SIGKILL');
  process.once('exit', reap);
  let stopping;
  const halt = async () => {
    signal(child.pid, 'SIGTERM');
    const timer = setTimeout(() => signal(child.pid, 'SIGKILL'), 5000);
    await exited;
    clearTimeout(timer);
    await reaped(child.pid);
    process.off('exit', reap);
    await rm(dir, { recursive: true, force: true });
  };
  const stop = () => {
    stopping ??= halt();
    return stopping;
  };
  const deadline = Date.now() + timeoutMs;
  let ended;
  void exited.then((why) => {
    ended = `it exited (${why})`;
  });
  while (Date.now() < deadline && !ended) {
    const url = readyUrl(log);
    if (url) {
      try {
        await fetch(`${url}/ready`);
        return { url, ...access, stop, log: () => log, fetch: keyed(fetch) };
      } catch {}
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const why = ended ?? `it was not ready in ${timeoutMs} ms`;
  await stop();
  return { skip: `wrangler dev did not start, ${why}:\n${log.split('\n').slice(-20).join('\n')}` };
}

export async function deployedAt(url, env = process.env) {
  if (!url) return {};
  const why = unusable(env);
  if (!why) return { url, key: await maskedKey(env) };
  const reason = `${why}: a deployed Worker takes only the key derived from it`;
  if (env.GITHUB_EVENT_NAME === 'pull_request') return { url, fail: reason };
  unreachable.add(reason);
  return { url, skip: reason };
}

export function client({ url, key }, scope = crypto.randomUUID()) {
  return async (path, body, { raw, query = '' } = {}) => {
    const joined = `${query}${query ? '&' : '?'}do=${scope}`;
    const response = await keyed(fetch)(`${url}${path}${joined}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'x-slicc-key': key },
      ...(body === undefined ? {} : { body: raw ? body : JSON.stringify(body) }),
    });
    const text = await response.text();
    try {
      return { status: response.status, ...JSON.parse(text) };
    } catch {
      return { status: response.status, text };
    }
  };
}

export async function until(check, { timeoutMs = 20_000, everyMs = 100 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, everyMs));
  }
}
