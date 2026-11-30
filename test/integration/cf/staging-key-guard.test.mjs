import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixtureName, main, workerName } from '../../../tools/cf-staging.mjs';
import {
  maskedKey,
  SECRET,
  stagingAccess,
  stagingKey,
  unusable,
  verified,
} from '../../../tools/staging-key.mjs';
import { client, deployedAt } from './cloudflare-fixture/dev.mjs';
import { fakeCloudflare } from './staging-cloud.mjs';

const SHAPES = [
  [/[0-9a-f]{64}/i, 'something shaped like a staging key (64 hex characters)'],
  [/key=/i, '"key="'],
];
const UNDECLARED = [
  'SLICC_KERNEL_CLOUDFLARE_API_TOKEN',
  'SLICC_KERNEL_CLOUDFLARE_ACCOUNT_ID',
  'CLOUDFLARE_API_TOKEN',
  'AWS_BEARER_TOKEN_BEDROCK',
  'SLICC_ISSUES_TOKEN',
  'SECRETS',
];
const RUN = '13572468';
const ci = await readFile(new URL('../../../.github/workflows/ci.yml', import.meta.url), 'utf8');

function leaks(places, ...exact) {
  const found = [];
  for (const [place, text] of Object.entries(places)) {
    for (const [shape, what] of SHAPES) if (shape.test(text)) found.push(`${place} holds ${what}`);
    if (exact.some((value) => value && text.includes(value))) {
      found.push(`${place} holds the staging key or its secret`);
    }
  }
  return found;
}

function wholeSecrets(env) {
  return Object.keys(env).filter((name) => /"github_token"\s*:\s*"/.test(env[name]));
}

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

async function deployed(t) {
  const dir = await mkdtemp(join(tmpdir(), 'slicc-staging-guard-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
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
    SLICC_KERNEL_CLOUDFLARE_ACCOUNT_ID: 'acct',
    [SECRET]: secret,
    ...files,
  };
  const cloud = fakeCloudflare();
  const summary = [];
  const log = [];
  const logged = t.mock.method(console, 'log', (line) => summary.push(String(line)));
  const errored = t.mock.method(console, 'error', (line) => log.push(String(line)));
  await main(['--wrangler-login'], env, cloud.run, cloud.probe);
  logged.mock.restore();
  errored.mock.restore();
  const output = await readFile(files.GITHUB_OUTPUT, 'utf8');
  return {
    secret,
    key: await stagingKey(secret, RUN),
    cloud,
    files,
    output,
    outputs: outputsOf(output),
    summary,
    log,
  };
}

test("the deploy step's output, summary and log hold no staging key, and its log masks the key before anything else", async (t) => {
  const { secret, key, cloud, files, output, outputs, summary, log } = await deployed(t);
  assert.deepEqual(Object.keys(outputs), ['url']);
  const url = new URL(outputs.url);
  assert.equal(url.origin, `https://${workerName(7)}.acct.workers.dev`);
  assert.equal(url.searchParams.get('fixture'), `https://${fixtureName(7)}.acct.workers.dev`);
  assert.equal(existsSync(files.GITHUB_ENV), false, 'the deploy wrote to GITHUB_ENV');
  assert.equal(existsSync(files.GITHUB_STEP_SUMMARY), false, 'the summary goes through stdout');
  assert.equal(summary.length, 2);
  assert.ok(log[0] === `::add-mask::${key}`, 'the first line the deploy logs is not the mask');
  const places = {
    'the deploy output': output,
    'environment.url': outputs.url,
    'the step summary': summary.join('\n'),
    'the deploy log after the mask': log.slice(1).join('\n'),
    "the shards' STAGING_URL": outputs.url,
    "the reviewers' STAGING_URL": outputs.url,
    'the review prompt': reviewPrompt(outputs.url),
    'the wrangler arguments': JSON.stringify(cloud.calls.map(({ args }) => args)),
    'the wrangler environment': JSON.stringify(cloud.calls.map(({ env }) => env)),
  };
  assert.deepEqual(leaks(places, key, secret), []);
  const given = cloud.calls.filter(({ input }) => input !== undefined);
  assert.deepEqual(
    given.map(({ args }) => args.slice(0, 3)),
    [
      ['secret', 'put', 'KEY_SECRET'],
      ['secret', 'put', 'KEY_SECRET'],
    ]
  );
  assert.ok(
    given.every(({ input }) => input === secret),
    'the secret goes to each Worker as is'
  );
  for (const worker of cloud.workers.values()) {
    assert.ok(!Object.values(worker).includes(key), 'a Worker holds the staging key');
    assert.equal(worker.RUN, RUN);
  }
});

test('a shard derives the key itself, masks it before anything else, and sends it only in a header', async (t) => {
  const { secret, key, cloud, outputs } = await deployed(t);
  const env = {
    STAGING_URL: outputs.url,
    GITHUB_ACTIONS: 'true',
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_RUN_ID: RUN,
    [SECRET]: secret,
  };
  const printed = [];
  t.mock.method(console, 'log', (line) => printed.push(['log', String(line)]));
  t.mock.method(console, 'error', (line) => printed.push(['error', String(line)]));
  const access = await stagingAccess(env);
  assert.ok(access.key === key, 'the shard derived another key');
  assert.ok(
    printed.length === 1 && printed[0][0] === 'error' && printed[0][1] === `::add-mask::${key}`,
    'the shard printed something other than the mask'
  );
  assert.deepEqual(leaks({ origin: access.origin, fixture: access.fixture }, key, secret), []);
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    sent.push({ url: String(url), headers: init.headers });
    return cloud.call(url, init);
  });
  assert.equal((await client({ url: access.fixture, key: access.key })('/ready')).status, 404);
  const remote = await deployedAt(access.origin, env);
  assert.ok(remote.key === key && remote.url === access.origin);
  assert.equal(sent.length, 1);
  assert.deepEqual(leaks({ 'the request URL': sent[0].url }, key, secret), []);
  assert.ok(sent[0].headers['x-slicc-key'] === key, 'the key is not in the header');
});

test('no key is derived from a missing, empty, short or borrowed secret: a staging row skips, and on a pull request with a deploy URL it fails', async (t) => {
  const printed = [];
  t.mock.method(console, 'error', (line) => printed.push(String(line)));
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
  }
  assert.deepEqual(printed, []);
  const request = new Request('https://w.a.workers.dev/', {
    headers: { 'x-slicc-key': await stagingKey('x'.repeat(32), RUN) },
  });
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
  assert.equal(await verified(request, { KEY_SECRET: 'x'.repeat(32), RUN }), true);
});

test('the scan finds a key, "key=", a copy of the secret and the secrets object wherever they are', () => {
  const key = 'ab'.repeat(32);
  assert.deepEqual(
    leaks({ a: 'https://w/?key=1', b: `x${key.toUpperCase()}x`, c: 'the s3cret' }, 's3cret'),
    [
      'a holds "key="',
      'b holds something shaped like a staging key (64 hex characters)',
      'c holds the staging key or its secret',
    ]
  );
  const inputs = { GITHUB_ACTION_INPUTS: '{"github_token":true,"anthropic_api_key":false}' };
  assert.deepEqual(wholeSecrets({ ...inputs, A: '{ "github_token": "***", "B": "x" }' }), ['A']);
  assert.deepEqual(wholeSecrets(inputs), []);
});

test("this shard's own environment holds nothing shaped like a staging key, and with the secret, no secret it was not given and the secret only under its name", async (t) => {
  const env = process.env;
  if (env.GITHUB_ACTIONS !== 'true') {
    t.skip('outside GitHub Actions: the row reads the environment the pipeline gave the shard');
    return;
  }
  const whole = wholeSecrets(env);
  assert.deepEqual(whole, [], `the shard got the whole secrets object: ${whole.join(' ')}`);
  const why = unusable(env);
  if (env.STAGING_URL && env.GITHUB_EVENT_NAME === 'pull_request') {
    assert.equal(why, undefined, 'a pull request with a deploy URL needs its staging secret');
  }
  const places = Object.fromEntries(Object.entries(env).filter(([name]) => name !== SECRET));
  t.diagnostic(
    `scanned ${Object.keys(places).length} variables of this shard for a key's shape and key=`
  );
  assert.deepEqual(leaks(places), []);
  if (env[SECRET] === undefined) {
    t.diagnostic(`${SECRET} is not set, so no checks of the secret`);
    return;
  }
  const undeclared = UNDECLARED.filter((name) => env[name] !== undefined);
  assert.deepEqual(undeclared, [], `the shard got undeclared secrets: ${undeclared.join(' ')}`);
  const key = why ? undefined : await maskedKey(env);
  assert.deepEqual(leaks(places, key, env[SECRET].trim()), []);
  t.diagnostic(`checked the secret and ${key ? 'the key' : 'no key'} against those variables`);
});
