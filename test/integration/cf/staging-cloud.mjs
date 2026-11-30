import { readFileSync, statSync } from 'node:fs';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { verified } from '../../../tools/staging-key.mjs';

export const TOKEN = 'fake-cloudflare-token-for-the-staging-rows';

function answerer(workerOf, deaf = []) {
  return async (url, init) => {
    const name = new URL(url).hostname.split('.')[0];
    const allowed = await verified(new Request(url, init), (await workerOf(name)) ?? {});
    if (deaf.includes(name) || allowed) return new Response('unknown route', { status: 404 });
    return new Response('forbidden\n', { status: 403 });
  };
}

function cloudApi(workerOf, asked, { lookup = {}, remove } = {}) {
  return async (url, init) => {
    const { hostname, pathname } = new URL(url);
    const authorized = init.headers?.authorization === `Bearer ${TOKEN}`;
    asked.push({ hostname, pathname, method: init.method, redirect: init.redirect, authorized });
    if (hostname !== 'api.cloudflare.com' || !authorized) return new Response('', { status: 403 });
    const name = /\/workers\/scripts\/([^/?]+)$/.exec(pathname)?.[1];
    if (name === undefined) return Response.json({ success: true, result: [] });
    if (init.method === 'DELETE') {
      await remove?.(name);
      return Response.json({ success: true, result: null });
    }
    const given = lookup[name];
    if (typeof given === 'number') return new Response('', { status: given });
    if (given?.thrown) {
      return {
        get status() {
          throw new Error('the connection reset');
        },
      };
    }
    if (given?.broken) {
      const cancel = () => Promise.reject(new Error('the connection reset'));
      return { status: given.status, body: { cancel } };
    }
    const present = (await workerOf(name)) !== undefined;
    return new Response(present ? 'script' : '{"success":false}', { status: present ? 200 : 404 });
  };
}

export function secretsFileOf(args) {
  const at = args.indexOf('--secrets-file');
  if (at < 0) return undefined;
  const path = args[at + 1];
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  return {
    path,
    mode: statSync(path).mode & 0o777,
    dirMode: statSync(dirname(path)).mode & 0o777,
    keys: Object.keys(parsed),
    parsed,
  };
}

function failure(command, codes = []) {
  const said = codes.length > 0 ? ` (Cloudflare API codes ${codes.join(', ')})` : '';
  return Object.assign(new Error(`wrangler ${command} exited with 1${said}`), { codes });
}

export function fakeCloudflare({
  silent = [],
  deaf = [],
  fail = {},
  codes = {},
  existing = {},
  lookup = {},
} = {}) {
  const calls = [];
  const asked = [];
  const files = [];
  const workers = new Map(Object.entries(existing).map(([name, worker]) => [name, { ...worker }]));
  const run = async (args, env) => {
    const file = secretsFileOf(args);
    if (file) files.push(file);
    calls.push({ args, env });
    const name = args[0] === 'delete' ? args[1] : args[args.indexOf('--name') + 1];
    if (fail[args[0]]?.includes(name)) throw failure(args[0], codes[args[0]]);
    if (args[0] === 'delete') {
      if (!workers.delete(name)) throw failure('delete', [10090]);
      return 'Successfully deleted\n';
    }
    const worker = { ...workers.get(name) };
    if (args[0] !== 'deploy' || silent.includes(name)) {
      workers.set(name, worker);
      return 'Uploaded\n';
    }
    for (let at = args.indexOf('--var'); at >= 0; at = args.indexOf('--var', at + 1)) {
      const [binding, value] = args[at + 1].split(/:(.*)/);
      worker[binding] = value;
    }
    Object.assign(worker, file?.parsed);
    workers.set(name, worker);
    return `Uploaded ${name}\n  https://${name}.acct.workers.dev\nCurrent Version ID: x\n`;
  };
  const call = answerer((name) => workers.get(name), deaf);
  const api = cloudApi((name) => workers.get(name), asked, {
    lookup,
    remove: (name) => workers.delete(name),
  });
  return {
    run,
    calls,
    asked,
    files,
    workers,
    call,
    options: { call, api, pauseMs: 0, tries: 2, retryMs: 0 },
  };
}

const STUB = `#!/usr/bin/env node
const { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } = require('node:fs');
const { dirname, join } = require('node:path');
const dir = __dirname;
const args = process.argv.slice(2);
const read = (file, fallback) => existsSync(join(dir, file)) ? JSON.parse(readFileSync(join(dir, file), 'utf8')) : fallback;
const state = read('state.json', {});
const fail = read('fail.json', {});
const at = args.indexOf('--secrets-file');
let file;
let parsed = {};
if (at >= 0) {
  const path = args[at + 1];
  parsed = JSON.parse(readFileSync(path, 'utf8'));
  file = { path, mode: statSync(path).mode & 0o777, dirMode: statSync(dirname(path)).mode & 0o777, keys: Object.keys(parsed) };
}
appendFileSync(join(dir, 'calls.jsonl'), JSON.stringify({ pid: process.pid, ppid: process.ppid, args, env: process.env, file }) + '\\n');
const name = args[0] === 'delete' ? args[1] : args[args.indexOf('--name') + 1];
if (fail.hang === args[0]) {
  setTimeout(() => process.exit(3), 60000);
} else if (fail[args[0]] !== undefined) {
  process.stdout.write(fail[args[0]]);
  process.exit(1);
} else {
  if (args[0] === 'deploy') {
    state[name] = { ...state[name], ...parsed };
    for (let at = args.indexOf('--var'); at >= 0; at = args.indexOf('--var', at + 1)) {
      const [binding, value] = args[at + 1].split(/:(.*)/);
      state[name][binding] = value;
    }
    process.stdout.write('Uploaded ' + name + '\\n  https://' + name + '.acct.workers.dev\\n');
  }
  if (args[0] === 'delete') delete state[name];
  writeFileSync(join(dir, 'state.json'), JSON.stringify(state));
}
`;

export async function stubCloudflare(dir, { fail } = {}) {
  const bin = join(dir, 'wrangler');
  await writeFile(bin, STUB);
  await chmod(bin, 0o755);
  if (fail) await writeFile(join(dir, 'fail.json'), JSON.stringify(fail));
  const state = async () =>
    JSON.parse(await readFile(join(dir, 'state.json'), 'utf8').catch(() => '{}'));
  const captured = () => readFile(join(dir, 'calls.jsonl'), 'utf8').catch(() => '');
  const calls = async () =>
    (await captured())
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  const workerOf = async (name) => (await state())[name];
  const asked = [];
  const call = answerer(workerOf);
  const api = cloudApi(workerOf, asked);
  return {
    bin,
    calls,
    captured,
    state,
    asked,
    call,
    options: { call, api, pauseMs: 0, tries: 2, retryMs: 0 },
  };
}
