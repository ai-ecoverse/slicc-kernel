import { chmod, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { verified } from '../../../tools/staging-key.mjs';

function answerer(workerOf, deaf = []) {
  return async (url, init) => {
    const name = new URL(url).hostname.split('.')[0];
    const allowed = await verified(new Request(url, init), (await workerOf(name)) ?? {});
    if (deaf.includes(name) || allowed) return new Response('unknown route', { status: 404 });
    return new Response('forbidden\n', { status: 403 });
  };
}

function failure(command, codes = []) {
  const said = codes.length > 0 ? ` (Cloudflare API codes ${codes.join(', ')})` : '';
  return Object.assign(new Error(`wrangler ${command} exited with 1${said}`), { codes });
}

export function fakeCloudflare({ silent = [], deaf = [], fail = {}, existing = {} } = {}) {
  const calls = [];
  const workers = new Map(Object.entries(existing).map(([name, worker]) => [name, { ...worker }]));
  const run = async (args, env, input) => {
    calls.push({ args, env, input });
    const name = args[0] === 'delete' ? args[1] : args[args.indexOf('--name') + 1];
    if (fail[args[0]]?.includes(name)) throw failure(args[0]);
    if (args[0] === 'delete') {
      if (!workers.delete(name)) throw failure('delete', [10090]);
      return 'Successfully deleted\n';
    }
    const worker = workers.get(name) ?? {};
    workers.set(name, worker);
    if (args[0] === 'secret') worker.KEY_SECRET = input;
    if (args[0] !== 'deploy' || silent.includes(name)) return 'Uploaded\n';
    for (let at = args.indexOf('--var'); at >= 0; at = args.indexOf('--var', at + 1)) {
      const [binding, value] = args[at + 1].split(/:(.*)/);
      worker[binding] = value;
    }
    return `Uploaded ${name}\n  https://${name}.acct.workers.dev\nCurrent Version ID: x\n`;
  };
  const call = answerer((name) => workers.get(name), deaf);
  return { run, calls, workers, call, options: { call, pauseMs: 0, tries: 2, retryMs: 0 } };
}

const STUB = `#!/usr/bin/env node
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const dir = __dirname;
const args = process.argv.slice(2);
let input;
try { input = readFileSync(0, 'utf8'); } catch {}
appendFileSync(join(dir, 'calls.jsonl'), JSON.stringify({ args, env: process.env, input }) + '\\n');
const state = existsSync(join(dir, 'state.json')) ? JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) : {};
const fail = existsSync(join(dir, 'fail.json')) ? JSON.parse(readFileSync(join(dir, 'fail.json'), 'utf8')) : {};
const name = args[0] === 'delete' ? args[1] : args[args.indexOf('--name') + 1];
if (fail[args[0]] !== undefined) {
  process.stdout.write(fail[args[0]]);
  process.exit(1);
}
if (args[0] === 'deploy') {
  state[name] = { ...state[name] };
  for (let at = args.indexOf('--var'); at >= 0; at = args.indexOf('--var', at + 1)) {
    const [binding, value] = args[at + 1].split(/:(.*)/);
    state[name][binding] = value;
  }
  process.stdout.write('Uploaded ' + name + '\\n  https://' + name + '.acct.workers.dev\\n');
}
if (args[0] === 'secret') {
  state[name] = { ...state[name], KEY_SECRET: input };
  process.stdout.write('Success! Uploaded secret KEY_SECRET\\n');
}
if (args[0] === 'delete') delete state[name];
writeFileSync(join(dir, 'state.json'), JSON.stringify(state));
`;

export async function stubCloudflare(dir, { fail } = {}) {
  const bin = join(dir, 'wrangler');
  await writeFile(bin, STUB);
  await chmod(bin, 0o755);
  if (fail) await writeFile(join(dir, 'fail.json'), JSON.stringify(fail));
  const state = async () =>
    JSON.parse(await readFile(join(dir, 'state.json'), 'utf8').catch(() => '{}'));
  const calls = async () =>
    (await readFile(join(dir, 'calls.jsonl'), 'utf8').catch(() => ''))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  const call = answerer(async (name) => (await state())[name]);
  return { bin, calls, state, call, options: { call, pauseMs: 0, tries: 2, retryMs: 0 } };
}
