import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { format } from 'node:util';
import {
  answers,
  fixtureName,
  main,
  PASSED,
  RUN_DIR,
  workerName,
  wranglerAt,
} from '../../../tools/cf-staging.mjs';
import {
  maskedKey,
  SECRET,
  stagingAccess,
  stagingKey,
  unusable,
  verified,
} from '../../../tools/staging-key.mjs';
import {
  client,
  deployedAt,
  keyed,
  REPO,
  skipLocally,
  startDev,
} from './cloudflare-fixture/dev.mjs';
import { stubCloudflare, TOKEN } from './staging-cloud.mjs';
import { guardLines, keyFor, leaks, SECRET_NAMES, scanEnv, wholeSecrets } from './staging-env.mjs';

const RUN = '13572468';
const FORCED = [
  'CLOUDFLARE_API_TOKEN',
  'CLOUDFLARE_ACCOUNT_ID',
  'WRANGLER_SEND_METRICS',
  'NO_COLOR',
  'CI',
];
const SYSTEM = ['__CF_USER_TEXT_ENCODING'];
const GUARD = join(REPO, 'test/integration/staging-env-guard.cjs');
const CONFIG = fileURLToPath(new URL('./cloudflare-fixture/wrangler.json', import.meta.url));
const ci = await readFile(join(REPO, '.github/workflows/ci.yml'), 'utf8');
const pkg = JSON.parse(await readFile(join(REPO, 'package.json'), 'utf8'));

function reviewPrompt(url) {
  const lines = ci.split('\n');
  const at = lines.indexOf('      review-prompt: |');
  assert.ok(at > 0, 'ci.yml has no review-prompt block');
  const extra = [];
  for (const line of lines.slice(at + 1)) {
    if (line !== '' && !line.startsWith('        ')) break;
    extra.push(line.slice(8));
  }
  return `- The service is deployed to staging at ${url}.\n\n${extra.join('\n')}`;
}

function outputsOf(text) {
  return Object.fromEntries(
    text
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split(/=(.*)/).slice(0, 2))
  );
}

function canaries(t) {
  const planted = Object.fromEntries(
    SECRET_NAMES.map((name) => [name, `canary-${randomBytes(12).toString('base64url')}`])
  );
  const before = Object.fromEntries(SECRET_NAMES.map((name) => [name, process.env[name]]));
  Object.assign(process.env, planted);
  t.after(() => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  return Object.values(planted);
}

function printed(...args) {
  return format(...args);
}

function raw(value) {
  if (Array.isArray(value)) return value.join('\n');
  return Object.entries(value ?? {})
    .map(([name, text]) => `${name}=${text}`)
    .join('\n');
}

function both(places, name, value) {
  places[`${name} (as JSON)`] = JSON.stringify(value);
  places[`${name} (as written)`] = raw(value);
}

function outside(env) {
  const allowed = [...PASSED, ...FORCED, ...SYSTEM];
  return Object.keys(env).filter((name) => !allowed.includes(name));
}

function ran(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: REPO,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

async function deployed(t) {
  const dir = await mkdtemp(join(tmpdir(), 'slicc-staging-guard-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'stub'));
  await mkdir(join(dir, 'runner', `${RUN_DIR}guard1`), { recursive: true, mode: 0o700 });
  const stub = await stubCloudflare(join(dir, 'stub'));
  const planted = canaries(t);
  const secret = randomBytes(36).toString('base64url');
  const files = {
    GITHUB_OUTPUT: join(dir, 'output'),
    GITHUB_ENV: join(dir, 'env'),
    GITHUB_STEP_SUMMARY: join(dir, 'summary'),
  };
  const env = {
    GITHUB_ACTIONS: 'true',
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_REF: 'refs/pull/7/merge',
    GITHUB_RUN_ID: RUN,
    RUNNER_TEMP: join(dir, 'runner'),
    SLICC_STAGING_SECRETS: join(dir, 'runner', `${RUN_DIR}guard1`),
    SLICC_KERNEL_CLOUDFLARE_API_TOKEN: TOKEN,
    SLICC_KERNEL_CLOUDFLARE_ACCOUNT_ID: 'acct',
    [SECRET]: secret,
    ...files,
  };
  const summary = [];
  const log = [];
  const logged = t.mock.method(console, 'log', (...args) => summary.push(printed(...args)));
  const errored = t.mock.method(console, 'error', (...args) => log.push(printed(...args)));
  await main([], env, wranglerAt(stub.bin), stub.options);
  logged.mock.restore();
  errored.mock.restore();
  const output = await readFile(files.GITHUB_OUTPUT, 'utf8');
  return {
    secret,
    key: await stagingKey(secret, RUN),
    stub,
    planted,
    files,
    runner: env.SLICC_STAGING_SECRETS,
    output,
    outputs: outputsOf(output),
    summary,
    log,
  };
}

test("the deploy step's output, summary and log, and everything its wrangler children received, hold no staging key, and the secret reaches wrangler only in a removed 0600 JSON file", async (t) => {
  const { secret, key, stub, planted, files, runner, output, outputs, summary, log } =
    await deployed(t);
  const received = await stub.calls();
  const places = {
    'the deploy output': output,
    'the step summary': summary.join('\n'),
    'the deploy log after the mask': log.slice(1).join('\n'),
    'the review prompt': reviewPrompt(outputs.url ?? ''),
    "the stub's capture": await stub.captured(),
  };
  for (const [at, { args, env }] of received.entries()) {
    both(places, `the arguments wrangler ${args[0]} (call ${at}) received`, args);
    both(places, `the environment wrangler ${args[0]} (call ${at}) received`, env);
  }
  assert.deepEqual(leaks(places, key, secret, ...planted), []);
  assert.ok(log[0] === `::add-mask::${key}`, 'the first line the deploy logs is not the mask');
  assert.deepEqual(Object.keys(outputs), ['url']);
  const url = new URL(outputs.url);
  assert.ok(
    url.origin === `https://${workerName(7)}.acct.workers.dev`,
    'the origin is not the example'
  );
  assert.deepEqual([...url.searchParams.keys()], ['fixture']);
  assert.ok(
    url.searchParams.get('fixture') === `https://${fixtureName(7)}.acct.workers.dev`,
    'the fixture parameter is not the fixture origin'
  );
  assert.equal(existsSync(files.GITHUB_ENV), false, 'the deploy wrote to GITHUB_ENV');
  assert.equal(existsSync(files.GITHUB_STEP_SUMMARY), false, 'the summary goes through stdout');
  assert.equal(summary.length, 2);
  assert.deepEqual(
    received.map(({ args }) => [args[0], args.filter((arg) => arg.startsWith('--'))]),
    [
      ['deploy', ['--config', '--name', '--var', '--var', '--secrets-file']],
      ['deploy', ['--config', '--name', '--var', '--var', '--secrets-file']],
    ]
  );
  assert.deepEqual(
    received.flatMap(({ env }) => outside(env)),
    []
  );
  for (const { file } of received) {
    assert.ok(
      file.path.startsWith(join(realpathSync(runner), 'slicc-staging-')),
      'the file is not in RUNNER_TEMP'
    );
    assert.ok(!file.path.startsWith(REPO), 'the file is in the checkout');
    assert.equal(file.mode, 0o600);
    assert.equal(file.dirMode, 0o700);
    assert.deepEqual(file.keys, ['KEY_SECRET']);
    assert.equal(existsSync(dirname(file.path)), false, 'the secrets directory stays');
  }
  assert.deepEqual(await readdir(runner), []);
  const state = await stub.state();
  assert.deepEqual(Object.keys(state).sort(), [workerName(7), fixtureName(7)].sort());
  for (const worker of Object.values(state)) {
    assert.ok(
      worker.KEY_SECRET === secret && worker.RUN === RUN,
      'a Worker lacks the run or secret'
    );
  }
});

test("wrangler's own diagnostics never reach the deploy's log or summary, and a failed upload leaves no secrets file", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'slicc-staging-guard-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'runner'));
  const said = `diagnostic-canary-${randomBytes(9).toString('base64url')}`;
  const stub = await stubCloudflare(dir, { fail: { deploy: `${said} [code: 10000]\n` } });
  const lines = [];
  t.mock.method(console, 'log', (...args) => lines.push(printed(...args)));
  t.mock.method(console, 'error', (...args) => lines.push(printed(...args)));
  const env = {
    GITHUB_REF: 'refs/pull/7/merge',
    GITHUB_RUN_ID: RUN,
    RUNNER_TEMP: join(dir, 'runner'),
    SLICC_KERNEL_CLOUDFLARE_API_TOKEN: TOKEN,
    SLICC_KERNEL_CLOUDFLARE_ACCOUNT_ID: 'acct',
    [SECRET]: randomBytes(36).toString('base64url'),
  };
  await main([], env, wranglerAt(stub.bin), stub.options);
  assert.deepEqual(leaks({ 'the deploy lines': lines.join('\n') }, said), []);
  const why = `wrangler deploy exited with 1 (Cloudflare API codes 10000), so ${workerName(7)} is deleted`;
  assert.deepEqual(lines, [
    `::warning title=Staging::${why}`,
    `No staging Worker: the deploy failed: ${why}.`,
  ]);
  assert.deepEqual(await stub.state(), {});
  const received = await stub.calls();
  assert.equal(received.filter(({ args }) => args[0] === 'deploy').length, 3);
  assert.ok(received.every(({ file }) => file === undefined || file.mode === 0o600));
  assert.deepEqual(await readdir(env.RUNNER_TEMP), []);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  test(`a deploy cancelled with ${signal} during the upload leaves no secrets file`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'slicc-staging-guard-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await mkdir(join(dir, 'runner'));
    const stub = await stubCloudflare(dir, { fail: { hang: 'deploy' } });
    const script = [
      `import { main, wranglerAt } from ${JSON.stringify(join(REPO, 'tools/cf-staging.mjs'))};`,
      `await main(['--wrangler-login'], process.env, wranglerAt(${JSON.stringify(stub.bin)}));`,
    ].join('\n');
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      cwd: REPO,
      env: {
        PATH: process.env.PATH,
        GITHUB_REF: 'refs/pull/7/merge',
        GITHUB_RUN_ID: RUN,
        RUNNER_TEMP: join(dir, 'runner'),
        [SECRET]: randomBytes(36).toString('base64url'),
      },
      stdio: 'ignore',
    });
    const exited = new Promise((resolve) =>
      child.once('exit', (code, why) => resolve(why ?? code))
    );
    let received;
    for (let tries = 0; tries < 200 && !received; tries++) {
      received = (await stub.calls())[0];
      if (!received) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    t.after(() => {
      try {
        process.kill(received.pid, 'SIGKILL');
      } catch {}
    });
    assert.ok(received?.file, 'the upload never started');
    assert.equal(existsSync(received.file.path), true);
    assert.equal(received.file.mode, 0o600);
    child.kill(signal);
    assert.equal(await exited, signal);
    assert.equal(existsSync(dirname(received.file.path)), false, 'the secrets directory stays');
    assert.deepEqual(await readdir(join(dir, 'runner')), []);
  });
}

async function wrapped(t, fail) {
  const dir = await mkdtemp(join(tmpdir(), 'slicc-staging-guard-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo');
  await mkdir(join(repo, 'tools'), { recursive: true });
  await mkdir(join(repo, 'dist'));
  await mkdir(join(repo, 'node_modules/.bin'), { recursive: true });
  for (const file of ['cf-staging.sh', 'cf-staging.mjs', 'staging-key.mjs']) {
    await copyFile(join(REPO, 'tools', file), join(repo, 'tools', file));
  }
  await writeFile(join(repo, 'dist/cloudflare.js'), '');
  const stub = await stubCloudflare(join(repo, 'node_modules/.bin'), { fail });
  const runner = join(dir, 'runner');
  await mkdir(join(runner, 'keep-me'), { recursive: true });
  const child = spawn('sh', [join(repo, 'tools/cf-staging.sh'), '--wrangler-login'], {
    cwd: repo,
    env: {
      PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
      GITHUB_ACTIONS: 'true',
      GITHUB_REF: 'refs/pull/7/merge',
      GITHUB_RUN_ID: RUN,
      RUNNER_TEMP: runner,
      [SECRET]: randomBytes(36).toString('base64url'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => {
    output += chunk;
  });
  child.stderr.on('data', (chunk) => {
    output += chunk;
  });
  const exited = new Promise((resolve) => child.once('exit', (code, why) => resolve(why ?? code)));
  return { stub, runner, child, exited, output: () => output };
}

test('the documented deploy command, tools/cf-staging.sh, removes its directory under RUNNER_TEMP when the deploy is SIGKILLed during the upload', async (t) => {
  const { stub, runner, exited } = await wrapped(t, { hang: 'deploy' });
  let received;
  for (let tries = 0; tries < 200 && !received; tries++) {
    received = (await stub.calls())[0];
    if (!received) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  t.after(() => {
    try {
      process.kill(received.pid, 'SIGKILL');
    } catch {}
  });
  assert.ok(received?.file, 'the upload never started');
  const own = dirname(dirname(received.file.path));
  assert.ok(basename(own).startsWith(RUN_DIR), 'the file is not in a directory of the wrapper');
  assert.equal(dirname(own), realpathSync(runner));
  assert.equal(received.env.SLICC_STAGING_SECRETS, undefined);
  assert.equal(existsSync(received.file.path), true);
  process.kill(received.ppid, 'SIGKILL');
  assert.equal(await exited, 137);
  assert.equal(existsSync(own), false, 'the directory of the wrapper stays');
  assert.deepEqual(await readdir(runner), ['keep-me']);
});

test('tools/cf-staging.sh passes on the deploy status and removes its directory when the deploy fails', async (t) => {
  const { stub, runner, exited, output } = await wrapped(t, { deploy: 'failed\n' });
  assert.equal(await exited, 1);
  const [received] = await stub.calls();
  assert.ok(received?.file, 'the upload never started');
  assert.equal(existsSync(dirname(dirname(received.file.path))), false);
  assert.deepEqual(await readdir(runner), ['keep-me']);
  assert.match(
    output(),
    new RegExp(
      `::error title=Staging::wrangler deploy exited with 1, and ${workerName(7)} could not be deleted`
    )
  );
});

test('a shard derives the key itself, masks it before anything else, and gets no key from the pipeline', async (t) => {
  const { secret, key, outputs } = await deployed(t);
  const script = [
    `import { stagingAccess, SECRET } from ${JSON.stringify(join(REPO, 'tools/staging-key.mjs'))};`,
    'const access = await stagingAccess(process.env);',
    'const { [SECRET]: secret, ...env } = process.env;',
    'console.log(`RESULT ${JSON.stringify({ env, origin: access.origin, fixture: access.fixture, derived: access.key?.length })}`);',
  ].join('\n');
  const shard = await ran(['--require', GUARD, '--input-type=module', '-e', script], {
    PATH: process.env.PATH,
    GITHUB_ACTIONS: 'true',
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_RUN_ID: RUN,
    STAGING_URL: outputs.url,
    [SECRET]: secret,
  });
  const result = JSON.parse(shard.stdout.match(/^RESULT (.*)$/m)?.[1] ?? '{}');
  const masks = shard.stderr.split('\n').filter((line) => line.startsWith('::add-mask::'));
  const unmasked = `${shard.stdout}\n${shard.stderr}`
    .split('\n')
    .filter((line) => !line.startsWith('::add-mask::'))
    .join('\n');
  const places = {
    'the environment the shard received (as JSON)': JSON.stringify(result.env ?? {}),
    'the environment the shard received (as written)': raw(result.env),
    'the shard output after the masks': unmasked,
  };
  assert.deepEqual(leaks(places, key, secret), []);
  assert.equal(shard.code, 0);
  assert.equal(masks.length, 2);
  assert.ok(
    masks.every((line) => line === `::add-mask::${key}`) && shard.stderr.startsWith(masks[0]),
    'the shard printed something before the mask, or masked another value'
  );
  assert.match(shard.stdout, /^staging env guard: scanned \d+ variables: /m);
  assert.equal(result.derived, 64);
  assert.ok(
    result.origin === `https://${workerName(7)}.acct.workers.dev` &&
      result.fixture === `https://${fixtureName(7)}.acct.workers.dev`,
    'the shard read other origins'
  );
});

test('a request with the staging key follows no redirect, so the key never reaches a second origin', async (t) => {
  const seen = [];
  const second = createServer((request, response) => {
    seen.push(request.headers);
    response.end('second');
  });
  const asked = [];
  const first = createServer((request, response) => {
    asked.push({ url: request.url, key: request.headers['x-slicc-key'] });
    response.writeHead(307, { location: `${origin(second)}${request.url}` });
    response.end();
  });
  const origin = (server) => `http://127.0.0.1:${server.address().port}`;
  await Promise.all(
    [second, first].map((server) => new Promise((go) => server.listen(0, '127.0.0.1', go)))
  );
  t.after(() =>
    Promise.all([first, second].map((server) => new Promise((go) => server.close(go))))
  );
  const key = randomBytes(32).toString('hex');
  const url = origin(first);
  await assert.rejects(
    client({ url, key })('/ready'),
    /answered 307: a request with the staging key follows no redirect/
  );
  assert.deepEqual(leaks({ 'the request URL': asked[0].url }, key), []);
  assert.ok(asked[0].key === key, 'the key is not in the x-slicc-key header');
  assert.equal(await answers(url, key, { tries: 1 }), false);
  const headers = { 'x-slicc-key': key, authorization: `Bearer ${key}` };
  await assert.rejects(keyed(fetch)(`${url}/x`, { headers }), /answered 307/);
  const dev = await startDev(CONFIG, { remote: { url, key } });
  await assert.rejects(dev.fetch(`${url}/y`, { headers }), /answered 307/);
  assert.equal(seen.length, 0, 'a request with the key reached the second origin');
  await (await fetch(`${url}/followed`, { headers })).text();
  assert.equal(seen.length, 1, 'the control request did not follow the redirect');
  assert.ok(seen[0]['x-slicc-key'] === key, 'the redirecting stub did not see a followed key');
});

test('local wrangler dev gets only the allowed variables: no pipeline or declared secret arrives', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'slicc-staging-guard-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stub = await stubCloudflare(dir);
  const planted = canaries(t);
  const dev = await startDev(CONFIG, { bin: stub.bin, timeoutMs: 10_000 });
  assert.match(dev.skip ?? '', /^wrangler dev did not start, it exited \(0\)/);
  const [received, ...more] = await stub.calls();
  assert.deepEqual(more, []);
  assert.equal(received.args[0], 'dev');
  const places = {};
  both(places, 'the arguments wrangler dev received', received.args);
  both(places, 'the environment wrangler dev received', received.env);
  assert.deepEqual(leaks(places, ...planted), []);
  assert.deepEqual(outside(received.env), []);
  assert.ok(received.args.includes('--env-file'), 'the dev secret is not in an env file');
  assert.ok(!JSON.stringify(received.args).includes('KEY_SECRET'), 'the dev secret is an argument');
});

test('no key is derived from a missing, empty, short or borrowed secret: a staging row skips, and on a pull request with a deploy URL it fails', async (t) => {
  const said = [];
  t.mock.method(console, 'error', (...args) => said.push(printed(...args)));
  const token = `cloudflare-token-${'t'.repeat(32)}`;
  const base = { STAGING_URL: 'https://w.a.workers.dev/', GITHUB_RUN_ID: RUN };
  for (const given of [
    {},
    { [SECRET]: '' },
    { [SECRET]: '   ' },
    { [SECRET]: 'x'.repeat(31) },
    { [SECRET]: token, SLICC_KERNEL_CLOUDFLARE_API_TOKEN: token },
    { [SECRET]: token, CLOUDFLARE_API_TOKEN: token },
  ]) {
    const env = { ...base, ...given, GITHUB_ACTIONS: 'true' };
    const why = unusable(env);
    assert.ok(why, JSON.stringify(Object.keys(given)));
    const local = await stagingAccess(env);
    assert.deepEqual(local, {
      origin: 'https://w.a.workers.dev',
      fixture: undefined,
      skip: `${why}: the shards derive the staging key from ${SECRET} and GITHUB_RUN_ID`,
    });
    const pull = await stagingAccess({ ...env, GITHUB_EVENT_NAME: 'pull_request' });
    assert.equal(pull.fail, local.skip);
    assert.equal(pull.key, undefined);
    await assert.rejects(maskedKey(env), /^Error: no staging key: /);
    if (given[SECRET] !== token) await assert.rejects(stagingKey(env[SECRET], RUN), TypeError);
    const reason = `${why}: a deployed Worker takes only the key derived from it`;
    assert.deepEqual(await deployedAt(base.STAGING_URL, env), {
      url: base.STAGING_URL,
      skip: reason,
    });
    const failing = await deployedAt(base.STAGING_URL, {
      ...env,
      GITHUB_EVENT_NAME: 'pull_request',
    });
    assert.deepEqual(failing, { url: base.STAGING_URL, fail: reason });
    assert.deepEqual(await startDev(CONFIG, { remote: { url: base.STAGING_URL, skip: reason } }), {
      skip: reason,
    });
    await assert.rejects(startDev(CONFIG, { remote: failing }), { message: reason });
  }
  assert.deepEqual(said, []);
  assert.deepEqual(await deployedAt(undefined, {}), {});
  const key = await stagingKey('x'.repeat(32), RUN);
  const request = new Request('https://w.a.workers.dev/', { headers: { 'x-slicc-key': key } });
  for (const env of [
    {},
    { RUN },
    { KEY_SECRET: '', RUN },
    { KEY_SECRET: 'x'.repeat(31), RUN },
    { KEY_SECRET: 'x'.repeat(32) },
    { KEY_SECRET: 'x'.repeat(32), RUN: 'r' },
  ]) {
    assert.equal(await verified(request, env), false, JSON.stringify(Object.keys(env)));
  }
  const worker = { KEY_SECRET: 'x'.repeat(32), RUN };
  assert.equal(await verified(request, worker), true);
  for (const query of ['?key=1', '?key=', '?a=1&key=2']) {
    const asked = new Request(`https://w.a.workers.dev/${query}`, {
      headers: { 'x-slicc-key': key },
    });
    assert.equal(await verified(asked, worker), false, query);
  }
});

test('a deployed Worker without a usable secret skips its rows outside a pull request, also on CI, while any other reason to skip still fails on CI', async (t) => {
  const before = process.env.CI;
  process.env.CI = '1';
  t.after(() => {
    if (before === undefined) delete process.env.CI;
    else process.env.CI = before;
  });
  const skipped = [];
  const row = { skip: (why) => skipped.push(why) };
  const env = { GITHUB_EVENT_NAME: 'merge_group', GITHUB_RUN_ID: RUN };
  const remote = await deployedAt('https://w.a.workers.dev/', env);
  const dev = await startDev(CONFIG, { remote });
  assert.equal(skipLocally(row, dev.skip), true);
  assert.deepEqual(skipped, [remote.skip]);
  assert.equal(skipLocally(row, undefined), false);
  assert.throws(() => skipLocally(row, 'wrangler dev did not start'), {
    message: 'wrangler dev did not start',
  });
  assert.equal(skipped.length, 1);
});

test('the scan finds a key, also split across lines, "key=", a copy of the secret and the secrets object wherever they are', () => {
  const key = 'ab'.repeat(32);
  assert.deepEqual(
    leaks({ a: 'https://w/?key=1', b: `x${key.toUpperCase()}x`, c: 'the s3cret' }, 's3cret'),
    [
      'a holds "key="',
      'b holds something shaped like a staging key (64 hex characters)',
      'c holds the staging key or its secret',
    ]
  );
  const halves = `${key.slice(0, 30)}\n${key.slice(30)}`;
  assert.deepEqual(
    leaks({
      d: `x ${halves} y`,
      e: `${key.slice(0, 20)}\r\n${key.slice(20, 50)}\n${key.slice(50)}`,
    }),
    ['d holds a staging key split across lines', 'e holds a staging key split across lines']
  );
  assert.deepEqual(leaks({ f: 'the s3\ncret' }, 's3cret'), [
    'f holds the staging key or its secret',
  ]);
  const shas = `${'1'.repeat(40)}\n${'2'.repeat(40)}\n${'3'.repeat(20)}`;
  assert.deepEqual(leaks({ g: shas, h: `${'a'.repeat(63)}\nzz` }), []);
  const inputs = { GITHUB_ACTION_INPUTS: '{"github_token":true,"anthropic_api_key":false}' };
  assert.deepEqual(wholeSecrets({ ...inputs, A: '{ "github_token": "***", "B": "x" }' }), ['A']);
  assert.deepEqual(wholeSecrets(inputs), []);
});

test("every shard's env guard skips without the secret, saying so, and otherwise finds each leak", async () => {
  const secret = randomBytes(36).toString('base64url');
  assert.equal(keyFor(` ${secret}\n`, RUN), await stagingKey(secret, RUN));
  const key = keyFor(secret, RUN);
  const actions = { GITHUB_ACTIONS: 'true', GITHUB_RUN_ID: RUN };
  const armed = { ...actions, [SECRET]: secret };
  assert.deepEqual(scanEnv({}), { skipped: 'outside GitHub Actions' });
  assert.match(
    scanEnv(actions).skipped,
    new RegExp(`^${SECRET} is not set, as on a run without secrets`)
  );
  assert.deepEqual(scanEnv({ ...armed, STAGING_URL: 'https://w/' }), {
    key,
    unusable: undefined,
    scanned: 3,
    problems: [],
  });
  const deployed = { ...actions, STAGING_URL: 'https://w/', GITHUB_EVENT_NAME: 'pull_request' };
  assert.deepEqual(scanEnv(deployed).problems, [
    `a pull request with a deploy URL needs its staging secret: ${SECRET} is not set`,
  ]);
  assert.deepEqual(scanEnv({ ...deployed, [SECRET]: '' }).problems, [
    `a pull request with a deploy URL needs its staging secret: ${SECRET} is not set`,
  ]);
  assert.deepEqual(
    scanEnv({ ...armed, GH_TOKEN: 'x', SECRETS: '{"github_token":"***"}' }).problems,
    [
      `GH_TOKEN is set, but the shards declare only ${SECRET}`,
      `SECRETS is set, but the shards declare only ${SECRET}`,
      'SECRETS holds the whole secrets object',
    ]
  );
  assert.deepEqual(
    scanEnv({ ...armed, A: 'b'.repeat(64), B: 'x?key=1', C: secret, D: `Bearer ${key}` }).problems,
    [
      'A holds something shaped like a staging key (64 hex characters)',
      'B holds "key="',
      'C holds the staging key or its secret',
      'D holds something shaped like a staging key (64 hex characters)',
      'D holds the staging key or its secret',
    ]
  );
  const short = scanEnv({ ...actions, [SECRET]: 'short' });
  assert.deepEqual(short, {
    key: undefined,
    unusable: `${SECRET} is shorter than 32 characters`,
    scanned: 2,
    problems: [],
  });
  assert.deepEqual(guardLines(short).out, [
    `staging env guard: scanned 2 variables: nothing shaped like a staging key, no undeclared secret, the secret only under its name, and no key: ${SECRET} is shorter than 32 characters.`,
  ]);
});

test('npm test loads the env guard in every shard, and the guard fails the run on a leak without printing it', async () => {
  assert.ok(pkg.scripts.test.startsWith('node --test '), pkg.scripts.test);
  assert.ok(
    pkg.scripts.test.includes(' --require=./test/integration/staging-env-guard.cjs '),
    pkg.scripts.test
  );
  const secret = randomBytes(36).toString('base64url');
  const base = { PATH: process.env.PATH, GITHUB_ACTIONS: 'true', GITHUB_RUN_ID: RUN };
  const go = (env) => ran(['--require', GUARD, '-e', 'console.log("the tests ran")'], env);
  const bare = await go(base);
  assert.equal(bare.code, 0);
  assert.match(
    bare.stdout,
    /^staging env guard: skipped: SLICC_KERNEL_STAGING_KEY_SECRET is not set, as on a run without secrets/
  );
  assert.match(bare.stdout, /^the tests ran$/m);
  const clean = await go({ ...base, [SECRET]: secret });
  assert.equal(clean.code, 0);
  assert.match(
    clean.stdout,
    /^staging env guard: scanned \d+ variables: nothing shaped like a staging key/
  );
  assert.ok(
    clean.stderr === `::add-mask::${keyFor(secret, RUN)}\n`,
    'the guard printed more than the mask'
  );
  const leaked = await go({ ...base, [SECRET]: secret, COPY: secret, SLICC_ISSUES_TOKEN: 'x' });
  assert.equal(leaked.code, 1);
  assert.doesNotMatch(leaked.stdout, /the tests ran/);
  assert.deepEqual(
    leaks(
      { 'the guard output': `${leaked.stdout}${leaked.stderr.split('\n').slice(1).join('\n')}` },
      secret
    ),
    []
  );
  assert.match(
    leaked.stderr,
    /^::error title=Staging env guard::SLICC_ISSUES_TOKEN is set, but the shards declare only SLICC_KERNEL_STAGING_KEY_SECRET; COPY holds the staging key or its secret$/m
  );
  const child = await go({
    ...base,
    [SECRET]: secret,
    COPY: secret,
    NODE_TEST_CONTEXT: 'child-v8',
  });
  assert.deepEqual([child.code, child.stdout, child.stderr], [0, 'the tests ran\n', '']);
});
