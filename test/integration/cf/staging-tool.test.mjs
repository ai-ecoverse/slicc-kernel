import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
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
  assert.equal(stagingUrl('https://w.a.workers.dev', 'k'), 'https://w.a.workers.dev/?key=k');
  assert.equal(fixtureName(7), `${PREFIX}7-waits`);
  const both = new URL(stagingUrl('https://w.a.workers.dev', 'k', 'https://f.a.workers.dev'));
  assert.equal(both.origin, 'https://w.a.workers.dev');
  assert.equal(both.searchParams.get('key'), 'k');
  assert.equal(both.searchParams.get('fixture'), 'https://f.a.workers.dev');
});

function fakeWrangler({ silent = [] } = {}) {
  const calls = [];
  const run = async (args, env, input) => {
    calls.push({ args, env, input });
    const name = args[args.indexOf('--name') + 1];
    if (args[0] !== 'deploy' || silent.includes(name)) return 'Uploaded\n';
    return `Uploaded ${name}\n  https://${name}.acct.workers.dev\nCurrent Version ID: x\n`;
  };
  return { run, calls };
}

const PULL = { GITHUB_REF: 'refs/pull/7/merge', SLICC_KERNEL_CLOUDFLARE_ACCOUNT_ID: 'acct' };

test('a pull request deploys the example and the frozen-clock fixture with one key, and hands both in one address', async () => {
  const { run, calls } = fakeWrangler();
  const result = await staging(PULL, true, run);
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
    assert.equal(args.at(-1), `EXPIRES:${result.expires}`);
  }
  const [, first, , second] = calls;
  assert.match(first.input, /^[0-9a-f]{48}$/);
  assert.equal(second.input, first.input);
  assert.deepEqual(first.env, { CLOUDFLARE_ACCOUNT_ID: 'acct' });
  const url = new URL(result.url);
  assert.equal(url.origin, `https://${example}.acct.workers.dev`);
  assert.equal(url.searchParams.get('key'), first.input);
  assert.equal(url.searchParams.get('fixture'), `https://${fixture}.acct.workers.dev`);
  assert.deepEqual(result.fixture, {
    name: fixture,
    origin: `https://${fixture}.acct.workers.dev`,
  });
});

test('a fixture that does not deploy leaves the example staged and its address without a fixture', async () => {
  const { run } = fakeWrangler({ silent: [fixtureName(7)] });
  const result = await staging(PULL, true, run);
  assert.equal(new URL(result.url).searchParams.get('fixture'), null);
  assert.equal(result.fixture.origin, undefined);
  assert.match(result.fixture.failed, /printed no workers\.dev address for .*-waits$/);
});

test('the deploy step writes the address to its output and names both Workers in its summary, or warns', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'slicc-staging-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lines = [];
  t.mock.method(console, 'log', (line) => lines.push(line));
  t.mock.method(console, 'error', (line) => lines.push(line));
  const output = join(dir, 'output');
  await main(['--wrangler-login'], { ...PULL, GITHUB_OUTPUT: output }, fakeWrangler().run);
  const written = (await readFile(output, 'utf8')).match(/^url=(\S+)\n$/)?.[1];
  assert.equal(
    new URL(written).searchParams.get('fixture'),
    `https://${fixtureName(7)}.acct.workers.dev`
  );
  assert.match(lines[0], new RegExp(`^Staging Worker \`${workerName(7)}\` at `));
  assert.match(lines[1], new RegExp(`^Frozen-clock fixture \`${fixtureName(7)}\` at https://`));
  lines.length = 0;
  const silent = fakeWrangler({ silent: [fixtureName(7)] }).run;
  await main(['--wrangler-login'], { ...PULL, GITHUB_OUTPUT: output }, silent);
  assert.match(
    lines[1],
    /^::warning title=Staging::no frozen-clock fixture: wrangler deploy printed/
  );
  lines.length = 0;
  await main(['--wrangler-login'], PULL, fakeWrangler({ silent: [workerName(7)] }).run);
  assert.deepEqual(lines, [
    `::warning title=Staging::wrangler deploy printed no workers.dev address for ${workerName(7)}`,
    `No staging Worker: the deploy failed: wrangler deploy printed no workers.dev address for ${workerName(7)}.`,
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

test('without a token, or outside a pull request, nothing is deployed', async () => {
  assert.match(
    (await staging({ GITHUB_REF: 'refs/pull/1/merge' })).skipped,
    /API_TOKEN is not set/
  );
  const env = { SLICC_KERNEL_CLOUDFLARE_API_TOKEN: 'x', GITHUB_REF: 'refs/heads/main' };
  assert.match((await staging(env)).skipped, /not a pull request/);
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
