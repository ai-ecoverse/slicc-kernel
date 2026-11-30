import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  answers,
  childEnv,
  deployedOrigin,
  fixtureName,
  main,
  PREFIX,
  pullRequestOf,
  STALE_MS,
  staging,
  stagingUrl,
  staleWorkers,
  sweep,
  workerName,
} from '../../../tools/cf-staging.mjs';
import { SECRET, stagingKey } from '../../../tools/staging-key.mjs';
import { fakeCloudflare } from './staging-cloud.mjs';

test('a pull request ref names its staging Worker, and nothing else does', () => {
  assert.equal(pullRequestOf('refs/pull/1815/merge'), 1815);
  assert.equal(pullRequestOf('refs/heads/main'), undefined);
  assert.equal(pullRequestOf('gh-readonly-queue/main/pr-1815-abc'), undefined);
  assert.equal(pullRequestOf(undefined), undefined);
  assert.equal(workerName(1815), `${PREFIX}1815`);
});

test('the address comes from what wrangler deploy printed for that Worker', () => {
  const name = workerName(7);
  const printed = `Uploaded ${name} (5 sec)\n  https://${name}.some-account.workers.dev\nCurrent Version ID: x`;
  assert.equal(deployedOrigin(printed, name), `https://${name}.some-account.workers.dev`);
  assert.equal(deployedOrigin(printed, workerName(70)), undefined);
  assert.equal(stagingUrl('https://w.a.workers.dev'), 'https://w.a.workers.dev/');
  assert.equal(fixtureName(7), `${PREFIX}7-waits`);
  const both = new URL(stagingUrl('https://w.a.workers.dev', 'https://f.a.workers.dev'));
  assert.equal(both.origin, 'https://w.a.workers.dev');
  assert.deepEqual([...both.searchParams.keys()], ['fixture']);
  assert.equal(both.searchParams.get('fixture'), 'https://f.a.workers.dev');
});

const RUN = '24681357';
const FAKE = `fake-staging-secret-${'s'.repeat(24)}`;
const PULL = {
  GITHUB_REF: 'refs/pull/7/merge',
  GITHUB_RUN_ID: RUN,
  SLICC_KERNEL_CLOUDFLARE_ACCOUNT_ID: 'acct',
  [SECRET]: FAKE,
};

test('a pull request deploys the example and the frozen-clock fixture with the run and the staging secret, and hands out both origins without a key', async () => {
  const { run, calls, options } = fakeCloudflare();
  const result = await staging({ ...PULL, [SECRET]: `${FAKE}\n` }, true, run, options);
  const example = workerName(7);
  const fixture = fixtureName(7);
  assert.deepEqual(
    calls.map(({ args }) => [
      args[0],
      args[args.indexOf('--config') + 1],
      args[args.indexOf('--name') + 1],
    ]),
    [
      ['deploy', 'examples/cloudflare-computer/wrangler.json', example],
      ['secret', 'examples/cloudflare-computer/wrangler.json', example],
      ['deploy', 'test/integration/cf/cloudflare-fixture/wrangler.json', fixture],
      ['secret', 'test/integration/cf/cloudflare-fixture/wrangler.json', fixture],
    ]
  );
  for (const { args } of calls.filter(({ args }) => args[0] === 'deploy')) {
    assert.deepEqual(args.slice(-4), ['--var', `EXPIRES:${result.expires}`, '--var', `RUN:${RUN}`]);
  }
  const key = await stagingKey(FAKE, RUN);
  for (const { args, env, input } of calls) {
    assert.ok(!JSON.stringify(args).includes(FAKE) && !JSON.stringify(args).includes(key));
    assert.deepEqual(env, { CLOUDFLARE_ACCOUNT_ID: 'acct' });
    assert.equal(input, args[0] === 'secret' ? FAKE : undefined);
    if (args[0] === 'secret') assert.equal(args[2], 'KEY_SECRET');
  }
  const url = new URL(result.url);
  assert.equal(url.origin, `https://${example}.acct.workers.dev`);
  assert.deepEqual([...url.searchParams.keys()], ['fixture']);
  assert.equal(url.searchParams.get('fixture'), `https://${fixture}.acct.workers.dev`);
  assert.deepEqual(result.fixture, {
    name: fixture,
    origin: `https://${fixture}.acct.workers.dev`,
  });
});

test('a fixture that does not deploy leaves the example staged and its address without a fixture', async () => {
  const { run, options } = fakeCloudflare({ silent: [fixtureName(7)] });
  const result = await staging(PULL, true, run, options);
  assert.equal(new URL(result.url).searchParams.get('fixture'), null);
  assert.equal(result.fixture.origin, undefined);
  assert.equal(
    result.fixture.failed,
    `wrangler deploy printed no workers.dev address for ${fixtureName(7)}, so ${fixtureName(7)} is deleted`
  );
});

const OLD = { KEY_SECRET: 'the-old-secret-of-an-earlier-run-xyz', RUN: '1', EXPIRES: '9' };

test('a failed secret put on an existing Worker deletes it, and the deploy hands out no address', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'slicc-staging-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lines = [];
  t.mock.method(console, 'log', (line) => lines.push(line));
  t.mock.method(console, 'error', (line) => lines.push(line));
  const output = join(dir, 'output');
  const example = workerName(7);
  const cloud = fakeCloudflare({ fail: { secret: [example] }, existing: { [example]: OLD } });
  await main(['--wrangler-login'], { ...PULL, GITHUB_OUTPUT: output }, cloud.run, cloud.options);
  assert.equal(cloud.workers.has(example), false);
  assert.deepEqual(
    cloud.calls.map(({ args }) => args[0]),
    ['deploy', 'secret', 'secret', 'secret', 'delete']
  );
  assert.deepEqual(cloud.calls.at(-1).args, [
    'delete',
    example,
    '--config',
    'examples/cloudflare-computer/wrangler.json',
    '--force',
  ]);
  assert.equal(await readFile(output, 'utf8').catch(() => undefined), undefined);
  assert.deepEqual(lines, [
    `::warning title=Staging::wrangler secret exited with 1, so ${example} is deleted`,
    `No staging Worker: the deploy failed: wrangler secret exited with 1, so ${example} is deleted.`,
  ]);
  assert.equal(process.exitCode, undefined);
  const fixture = fixtureName(7);
  const waits = fakeCloudflare({ fail: { secret: [fixture] }, existing: { [fixture]: OLD } });
  const result = await staging(PULL, true, waits.run, waits.options);
  assert.equal(waits.workers.has(fixture), false);
  assert.equal(new URL(result.url).searchParams.get('fixture'), null);
  assert.equal(result.fixture.failed, `wrangler secret exited with 1, so ${fixture} is deleted`);
});

test('a Worker that cannot be deleted after a failure fails the deploy step, and the shards get no address', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'slicc-staging-'));
  t.after(() => {
    process.exitCode = undefined;
    return rm(dir, { recursive: true, force: true });
  });
  const lines = [];
  t.mock.method(console, 'log', (line) => lines.push(line));
  t.mock.method(console, 'error', (line) => lines.push(line));
  const output = join(dir, 'output');
  for (const name of [workerName(7), fixtureName(7)]) {
    lines.length = 0;
    process.exitCode = undefined;
    const fail = { secret: [name], delete: [name] };
    const cloud = fakeCloudflare({ fail, existing: { [name]: OLD } });
    await main(['--wrangler-login'], { ...PULL, GITHUB_OUTPUT: output }, cloud.run, cloud.options);
    assert.equal(cloud.workers.get(name)?.KEY_SECRET, OLD.KEY_SECRET);
    assert.equal(cloud.calls.filter(({ args }) => args[0] === 'delete').length, 3);
    assert.equal(await readFile(output, 'utf8').catch(() => undefined), undefined);
    const why = `wrangler secret exited with 1, and ${name} could not be deleted`;
    assert.deepEqual(lines, [
      `::error title=Staging::${why}`,
      `No staging Worker: the deploy failed: ${why}.`,
    ]);
    assert.equal(process.exitCode, 1);
  }
});

test('a Worker whose deploy failed before it existed counts as deleted', async () => {
  const example = workerName(7);
  const cloud = fakeCloudflare({ fail: { deploy: [example] } });
  await assert.rejects(staging(PULL, true, cloud.run, cloud.options), {
    message: `wrangler deploy exited with 1, so ${example} is deleted`,
  });
  assert.equal(cloud.calls.filter(({ args }) => args[0] === 'delete').length, 1);
});

test('the deploy step writes the address to its output and names both Workers in its summary, or warns', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'slicc-staging-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lines = [];
  t.mock.method(console, 'log', (line) => lines.push(line));
  t.mock.method(console, 'error', (line) => lines.push(line));
  const output = join(dir, 'output');
  const staged = (given) => {
    const { run, options } = fakeCloudflare(given);
    return [run, options];
  };
  await main(['--wrangler-login'], { ...PULL, GITHUB_OUTPUT: output }, ...staged());
  const written = (await readFile(output, 'utf8')).match(/^url=(\S+)\n$/)?.[1];
  assert.equal(
    new URL(written).searchParams.get('fixture'),
    `https://${fixtureName(7)}.acct.workers.dev`
  );
  assert.equal(lines.length, 2);
  assert.match(lines[0], new RegExp(`^Staging Worker \`${workerName(7)}\` at `));
  assert.match(lines[1], new RegExp(`^Frozen-clock fixture \`${fixtureName(7)}\` at https://`));
  lines.length = 0;
  const silent = staged({ silent: [fixtureName(7)] });
  await main(['--wrangler-login'], { ...PULL, GITHUB_OUTPUT: output }, ...silent);
  assert.match(
    lines[1],
    /^::warning title=Staging::no frozen-clock fixture: wrangler deploy printed/
  );
  lines.length = 0;
  const deaf = fakeCloudflare({ deaf: [fixtureName(7)] });
  await main(['--wrangler-login'], { ...PULL, GITHUB_OUTPUT: output }, deaf.run, deaf.options);
  assert.equal(deaf.workers.has(fixtureName(7)), false);
  assert.equal(
    lines[1],
    `::warning title=Staging::no frozen-clock fixture: ${fixtureName(7)} does not refuse a request without the run's staging key and take one with it, so ${fixtureName(7)} is deleted`
  );
  lines.length = 0;
  await main(['--wrangler-login'], PULL, ...staged({ silent: [workerName(7)] }));
  const why = `wrangler deploy printed no workers.dev address for ${workerName(7)}, so ${workerName(7)} is deleted`;
  assert.deepEqual(lines, [
    `::warning title=Staging::${why}`,
    `No staging Worker: the deploy failed: ${why}.`,
  ]);
});

test('only staging Workers of other pull requests, deployed longer ago than they answer, are stale', () => {
  const now = Date.parse('2026-11-20T00:00:00Z');
  const old = new Date(now - STALE_MS - 1000).toISOString();
  const fresh = new Date(now - 1000).toISOString();
  const scripts = [
    { id: `${PREFIX}1`, modified_on: old },
    { id: `${PREFIX}2`, modified_on: fresh },
    { id: `${PREFIX}3`, modified_on: old },
    { id: fixtureName(1), modified_on: old },
    { id: fixtureName(2), modified_on: fresh },
    { id: 'slicc-kernel-do-computer-example', modified_on: old },
    { id: 'another-worker', modified_on: old },
  ];
  assert.deepEqual(staleWorkers(scripts, `${PREFIX}3`, now), [`${PREFIX}1`, fixtureName(1)]);
});

test('without a token, outside a pull request, or without a staging secret of its own, nothing is deployed', async () => {
  assert.match(
    (await staging({ GITHUB_REF: 'refs/pull/1/merge' })).skipped,
    /API_TOKEN is not set/
  );
  const env = { SLICC_KERNEL_CLOUDFLARE_API_TOKEN: 'x', GITHUB_REF: 'refs/heads/main' };
  assert.match((await staging(env)).skipped, /not a pull request/);
  const token = `cloudflare-token-${'t'.repeat(32)}`;
  for (const [given, why] of [
    [{ [SECRET]: undefined }, `${SECRET} is not set`],
    [{ [SECRET]: ' \n' }, `${SECRET} is not set`],
    [{ [SECRET]: 'short' }, `${SECRET} is shorter than 32 characters`],
    [
      { [SECRET]: token, SLICC_KERNEL_CLOUDFLARE_API_TOKEN: token },
      `${SECRET} must be a secret of its own, not the Cloudflare token`,
    ],
    [{ GITHUB_RUN_ID: undefined }, 'GITHUB_RUN_ID is not set'],
  ]) {
    const { run, calls } = fakeCloudflare();
    assert.deepEqual(await staging({ ...PULL, ...given }, true, run), { skipped: why });
    assert.deepEqual(calls, []);
  }
});

test("the probe waits for a Worker that refuses no key and takes the run's, follows no redirect, and gives up on one that never does", async () => {
  const seen = [];
  const answer = (statuses) => async (url, init) => {
    assert.equal(init.redirect, 'manual');
    seen.push([url, init.headers['x-slicc-key'] ?? '']);
    const status = statuses.shift();
    if (status === undefined) throw new Error('unreachable');
    return new Response('x', { status });
  };
  assert.equal(
    await answers('https://w', 'k', { call: answer([404, 404, 403, 404]), pauseMs: 0 }),
    true
  );
  assert.deepEqual(seen, [
    ['https://w/ready', ''],
    ['https://w/ready', 'k'],
    ['https://w/ready', ''],
    ['https://w/ready', 'k'],
  ]);
  for (const statuses of [[403, 403], [403, 410], [403], [], [403, 302], [403, 307]]) {
    assert.equal(await answers('https://w', 'k', { call: answer(statuses), tries: 1 }), false);
  }
});

test('wrangler gets only the allowed variables and the Cloudflare login it is handed', () => {
  const env = childEnv(
    { PATH: '/bin', HOME: '/h', [SECRET]: FAKE, CLOUDFLARE_API_TOKEN: 'inherited', OTHER: 'x' },
    { CLOUDFLARE_ACCOUNT_ID: 'acct', CLOUDFLARE_API_TOKEN: 'handed' }
  );
  assert.deepEqual(env, {
    PATH: '/bin',
    HOME: '/h',
    CLOUDFLARE_ACCOUNT_ID: 'acct',
    CLOUDFLARE_API_TOKEN: 'handed',
    WRANGLER_SEND_METRICS: 'false',
    NO_COLOR: '1',
    CI: '1',
  });
  assert.deepEqual(childEnv({ [SECRET]: FAKE }), {
    WRANGLER_SEND_METRICS: 'false',
    NO_COLOR: '1',
    CI: '1',
  });
});

test('the sweep deletes every expired staging Worker through the API, and reports one it could not', async () => {
  const old = new Date(Date.now() - STALE_MS - 60_000).toISOString();
  const calls = [];
  const answer = (status, body) => ({ ok: status < 400, status, json: async () => body });
  const call = async (url, init) => {
    const path = new URL(url).pathname + new URL(url).search;
    calls.push(`${init.method} ${path}`);
    assert.equal(init.headers.authorization, 'Bearer t');
    if (init.method === 'GET') {
      return answer(200, {
        success: true,
        result: [
          { id: `${PREFIX}1`, modified_on: old },
          { id: `${PREFIX}2`, modified_on: old },
          { id: `${PREFIX}3`, modified_on: old },
          { id: `${PREFIX}9`, modified_on: old },
          { id: 'another-worker', modified_on: old },
        ],
      });
    }
    if (path.includes(`${PREFIX}2?`)) return answer(403, { success: false, errors: [] });
    return answer(200, { success: true, result: null });
  };
  const swept = await sweep('t', 'acct', `${PREFIX}9`, call);
  assert.deepEqual(swept.gone, [`${PREFIX}1`, `${PREFIX}3`]);
  assert.equal(swept.kept.length, 1);
  assert.match(swept.kept[0], new RegExp(`^${PREFIX}2: DELETE .*: 403$`));
  assert.deepEqual(calls, [
    'GET /client/v4/accounts/acct/workers/scripts',
    `DELETE /client/v4/accounts/acct/workers/scripts/${PREFIX}1?force=true`,
    `DELETE /client/v4/accounts/acct/workers/scripts/${PREFIX}2?force=true`,
    `DELETE /client/v4/accounts/acct/workers/scripts/${PREFIX}3?force=true`,
  ]);
});
