import assert from 'node:assert/strict';
import { existsSync, realpathSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import {
  absent,
  answers,
  childEnv,
  deployedOrigin,
  fixtureName,
  main,
  PREFIX,
  pullRequestOf,
  RUN_DIR,
  STALE_DIR_MS,
  STALE_MS,
  staging,
  stagingUrl,
  staleWorkers,
  sweep,
  workerName,
} from '../../../tools/cf-staging.mjs';
import { SECRET, stagingKey } from '../../../tools/staging-key.mjs';
import { REPO } from './cloudflare-fixture/dev.mjs';
import { fakeCloudflare, TOKEN } from './staging-cloud.mjs';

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
  SLICC_KERNEL_CLOUDFLARE_API_TOKEN: TOKEN,
  SLICC_KERNEL_CLOUDFLARE_ACCOUNT_ID: 'acct',
  [SECRET]: FAKE,
};
const AUTH = { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: 'acct' };
const EXAMPLE = 'examples/cloudflare-computer/wrangler.json';
const FIXTURE = 'test/integration/cf/cloudflare-fixture/wrangler.json';
const OLD = { KEY_SECRET: 'the-old-secret-of-an-earlier-run-xyz', RUN: '1', EXPIRES: '9' };

function collect(t) {
  const lines = [];
  t.mock.method(console, 'log', (line) => lines.push(line));
  t.mock.method(console, 'error', (line) => lines.push(line));
  t.after(() => {
    process.exitCode = undefined;
  });
  return lines;
}

async function outputFile(t) {
  const dir = await mkdtemp(join(tmpdir(), 'slicc-staging-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'output');
}

const written = (output) => readFile(output, 'utf8').catch(() => undefined);
const verbs = (cloud) => cloud.calls.map(({ args }) => args[0]);

test('a pull request deploys each Worker in one upload that carries the run, the expiry and the secret file, and hands out both origins without a key', async () => {
  const cloud = fakeCloudflare();
  const result = await staging({ ...PULL, [SECRET]: `${FAKE}\n` }, true, cloud.run, cloud.options);
  const example = workerName(7);
  const fixture = fixtureName(7);
  const [first, second] = cloud.files;
  assert.deepEqual(
    cloud.calls.map(({ args }) => args),
    [
      [
        'deploy',
        '--config',
        EXAMPLE,
        '--name',
        example,
        '--var',
        `EXPIRES:${result.expires}`,
        '--var',
        `RUN:${RUN}`,
        '--secrets-file',
        first.path,
      ],
      [
        'deploy',
        '--config',
        FIXTURE,
        '--name',
        fixture,
        '--var',
        `EXPIRES:${result.expires}`,
        '--var',
        `RUN:${RUN}`,
        '--secrets-file',
        second.path,
      ],
    ]
  );
  const key = await stagingKey(FAKE, RUN);
  for (const { args, env } of cloud.calls) {
    assert.ok(!JSON.stringify(args).includes(FAKE) && !JSON.stringify(args).includes(key));
    assert.deepEqual(env, AUTH);
  }
  for (const file of cloud.files) {
    assert.equal(file.mode, 0o600);
    assert.equal(file.dirMode, 0o700);
    assert.deepEqual(file.keys, ['KEY_SECRET']);
    assert.ok(file.parsed.KEY_SECRET === FAKE, 'the file holds another secret');
    assert.ok(
      file.path.startsWith(join(realpathSync(tmpdir()), 'slicc-staging-')),
      'the file is elsewhere'
    );
    assert.equal(existsSync(dirname(file.path)), false, 'the secrets directory stays');
  }
  assert.notEqual(dirname(first.path), dirname(second.path));
  for (const name of [example, fixture]) {
    const worker = cloud.workers.get(name);
    assert.ok(worker.KEY_SECRET === FAKE && worker.RUN === RUN, `${name} lacks its run or secret`);
    assert.equal(worker.EXPIRES, String(result.expires));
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

test('the secrets file lives under RUNNER_TEMP, never in the checkout, also through a symlink, and a refused base touches no Worker', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'slicc-staging-temp-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cloud = fakeCloudflare();
  await staging({ ...PULL, RUNNER_TEMP: dir }, true, cloud.run, cloud.options);
  assert.ok(
    cloud.files.every((file) => file.path.startsWith(join(realpathSync(dir), 'slicc-staging-'))),
    'a secrets file is outside RUNNER_TEMP'
  );
  await symlink(join(REPO, 'node_modules'), join(dir, 'link'));
  for (const base of [join(REPO, 'node_modules'), REPO, join(dir, 'link'), join(dir, 'missing')]) {
    const example = workerName(7);
    const fixture = fixtureName(7);
    const inside = fakeCloudflare({ existing: { [example]: OLD, [fixture]: OLD } });
    const at = { ...PULL, RUNNER_TEMP: base };
    await assert.rejects(staging(at, true, inside.run, inside.options), (error) => {
      assert.match(error.message, new RegExp(`, before any upload of ${example}$`));
      assert.equal(error.stranded, undefined);
      return true;
    });
    assert.deepEqual(inside.calls, [], base);
    assert.deepEqual(inside.asked, [], base);
    assert.ok(inside.workers.get(example)?.KEY_SECRET === OLD.KEY_SECRET, 'the Worker was touched');
  }
  const inside = fakeCloudflare({ existing: { [fixtureName(7)]: OLD } });
  const mixed = async (args, env) => {
    if (args[0] === 'deploy' && args[4] === fixtureName(7)) throw new Error('no fixture run');
    return inside.run(args, env);
  };
  const result = await staging({ ...PULL, RUNNER_TEMP: dir }, true, mixed, inside.options);
  assert.equal(result.fixture.failed, `no fixture run, so ${fixtureName(7)} is deleted`);
  assert.equal(inside.workers.has(fixtureName(7)), false);
});

test('on GitHub Actions the deploy runs only in the directory tools/cf-staging.sh made under RUNNER_TEMP', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'slicc-staging-temp-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const own = await mkdtemp(join(dir, RUN_DIR));
  const elsewhere = await mkdtemp(join(tmpdir(), RUN_DIR));
  t.after(() => rm(elsewhere, { recursive: true, force: true }));
  await mkdir(join(dir, 'other'));
  await mkdir(join(dir, `${RUN_DIR}abc`));
  const actions = { ...PULL, GITHUB_ACTIONS: 'true', RUNNER_TEMP: dir };
  const why =
    'on GitHub Actions the deploy runs through tools/cf-staging.sh, which gives it its own directory under RUNNER_TEMP';
  for (const given of [
    {},
    { SLICC_STAGING_SECRETS: join(dir, 'other') },
    { SLICC_STAGING_SECRETS: elsewhere },
    { SLICC_STAGING_SECRETS: join(dir, `${RUN_DIR}gone`) },
    { SLICC_STAGING_SECRETS: join(dir, `${RUN_DIR}abc`) },
    { SLICC_STAGING_SECRETS: own, RUNNER_TEMP: undefined },
  ]) {
    const cloud = fakeCloudflare();
    assert.deepEqual(await staging({ ...actions, ...given }, true, cloud.run, cloud.options), {
      skipped: why,
    });
    assert.deepEqual(cloud.calls, []);
  }
  t.mock.method(console, 'error', () => {});
  const cloud = fakeCloudflare();
  await staging({ ...actions, SLICC_STAGING_SECRETS: own }, true, cloud.run, cloud.options);
  assert.ok(
    cloud.files.every((file) => file.path.startsWith(join(realpathSync(own), 'slicc-staging-'))),
    'a secrets file is outside the directory of tools/cf-staging.sh'
  );
});

const HOUR = 60 * 60 * 1000;

async function aged(path, ms) {
  const at = new Date(Date.now() - ms);
  await utimes(path, at, at);
}

async function runDir(root, name, ms, inner = ms) {
  await mkdir(join(root, name));
  await writeFile(join(root, name, 'secrets.json'), '{}');
  await aged(join(root, name, 'secrets.json'), inner);
  await aged(join(root, name), ms);
}

const started = (env) => staging({ ...PULL, ...env, GITHUB_REF: 'refs/heads/main' }, true);

test('the startup sweep deletes only directories named exactly as tools/cf-staging.sh names them, never files, symlinks or other names', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'slicc-staging-temp-'));
  const outside = await mkdtemp(join(tmpdir(), 'slicc-staging-temp-'));
  t.after(() => Promise.all([dir, outside].map((at) => rm(at, { recursive: true, force: true }))));
  await runDir(dir, `${RUN_DIR}aB3xY9`, 2 * HOUR);
  await runDir(dir, `${RUN_DIR}abc`, 2 * HOUR);
  await runDir(dir, `${RUN_DIR}abcdefg`, 2 * HOUR);
  await runDir(dir, `${RUN_DIR}ab-cde`, 2 * HOUR);
  await runDir(dir, 'other-old', 2 * HOUR);
  await writeFile(join(dir, `${RUN_DIR}file01`), 'x');
  await aged(join(dir, `${RUN_DIR}file01`), 2 * HOUR);
  await writeFile(join(outside, 'kept'), 'x');
  await symlink(outside, join(dir, `${RUN_DIR}link01`));
  assert.deepEqual(await started({ RUNNER_TEMP: dir }), {
    skipped: 'refs/heads/main is not a pull request',
  });
  assert.deepEqual((await readdir(dir)).sort(), [
    'other-old',
    `${RUN_DIR}ab-cde`,
    `${RUN_DIR}abc`,
    `${RUN_DIR}abcdefg`,
    `${RUN_DIR}file01`,
    `${RUN_DIR}link01`,
  ]);
  assert.deepEqual(await readdir(outside), ['kept']);
});

test('the startup sweep validates RUNNER_TEMP by its real path first, and sweeps nothing inside the checkout, through a symlink either', async (t) => {
  await mkdir(join(REPO, 'node_modules/.cache'), { recursive: true });
  const inside = await mkdtemp(join(REPO, 'node_modules/.cache/slicc-staging-sweep-'));
  const dir = await mkdtemp(join(tmpdir(), 'slicc-staging-temp-'));
  t.after(() => Promise.all([inside, dir].map((at) => rm(at, { recursive: true, force: true }))));
  await runDir(inside, `${RUN_DIR}inside`, 2 * HOUR);
  await symlink(inside, join(dir, 'to-checkout'));
  for (const root of [inside, join(dir, 'to-checkout'), join(dir, 'missing'), REPO]) {
    await started({ RUNNER_TEMP: root });
    assert.deepEqual(await readdir(inside), [`${RUN_DIR}inside`], root);
  }
  const real = await mkdtemp(join(tmpdir(), 'slicc-staging-temp-'));
  t.after(() => rm(real, { recursive: true, force: true }));
  await runDir(real, `${RUN_DIR}linked`, 2 * HOUR);
  await symlink(real, join(dir, 'to-real'));
  await started({ RUNNER_TEMP: join(dir, 'to-real') });
  assert.deepEqual(await readdir(real), []);
});

test('a live run directory stays: the sweep removes one only past an hour, twice the deploy job limit, counting its newest entry, and never its own', async (t) => {
  const ci = await readFile(join(REPO, '.github/workflows/ci.yml'), 'utf8');
  const limit = Number(ci.match(/\n {6}timeout-minutes: (\d+)\n/)?.[1]);
  assert.equal(limit, 30);
  assert.ok(
    STALE_DIR_MS >= 2 * limit * 60_000,
    'the sweep could remove the directory of a live deploy'
  );
  const dir = await mkdtemp(join(tmpdir(), 'slicc-staging-temp-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await runDir(dir, `${RUN_DIR}live30`, limit * 60_000);
  await runDir(dir, `${RUN_DIR}busy01`, 3 * HOUR, 60_000);
  await runDir(dir, `${RUN_DIR}ownown`, 3 * HOUR);
  await runDir(dir, `${RUN_DIR}gone01`, HOUR + 60_000);
  await started({ RUNNER_TEMP: dir, SLICC_STAGING_SECRETS: join(dir, `${RUN_DIR}ownown`) });
  assert.deepEqual((await readdir(dir)).sort(), [
    `${RUN_DIR}busy01`,
    `${RUN_DIR}live30`,
    `${RUN_DIR}ownown`,
  ]);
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

test('a failed upload deletes the Worker, proven by a 404 from the API, removes the secrets file, and hands out no address', async (t) => {
  const lines = collect(t);
  const output = await outputFile(t);
  const example = workerName(7);
  const cloud = fakeCloudflare({ fail: { deploy: [example] }, existing: { [example]: OLD } });
  await main(['--wrangler-login'], { ...PULL, GITHUB_OUTPUT: output }, cloud.run, cloud.options);
  assert.equal(cloud.workers.has(example), false);
  assert.deepEqual(verbs(cloud), ['deploy', 'deploy', 'deploy', 'delete']);
  assert.deepEqual(cloud.calls.at(-1).args, ['delete', example, '--config', EXAMPLE, '--force']);
  assert.deepEqual(cloud.asked.at(-1), {
    hostname: 'api.cloudflare.com',
    pathname: `/client/v4/accounts/acct/workers/scripts/${example}`,
    method: 'GET',
    redirect: 'manual',
    authorized: true,
  });
  assert.equal(cloud.files.length, 3);
  assert.ok(
    cloud.files.every((file) => !existsSync(dirname(file.path))),
    'a secrets file stays'
  );
  assert.equal(await written(output), undefined);
  assert.deepEqual(lines, [
    `::warning title=Staging::wrangler deploy exited with 1, so ${example} is deleted`,
    `No staging Worker: the deploy failed: wrangler deploy exited with 1, so ${example} is deleted.`,
  ]);
  assert.equal(process.exitCode, undefined);
  const fixture = fixtureName(7);
  const waits = fakeCloudflare({ fail: { deploy: [fixture] }, existing: { [fixture]: OLD } });
  const result = await staging(PULL, true, waits.run, waits.options);
  assert.equal(waits.workers.has(fixture), false);
  assert.equal(new URL(result.url).searchParams.get('fixture'), null);
  assert.equal(result.fixture.failed, `wrangler deploy exited with 1, so ${fixture} is deleted`);
});

test('a delete that fails, even naming a missing Worker, or that no 404 confirms, or whose lookup errors in its body, strands the Worker: the step fails and the shards get no address', async (t) => {
  const lines = collect(t);
  const output = await outputFile(t);
  for (const name of [workerName(7), fixtureName(7)]) {
    for (const [given, deletes] of [
      [{ fail: { deploy: [name], delete: [name] }, codes: { delete: [10000, 10090] } }, 3],
      [{ fail: { deploy: [name] }, lookup: { [name]: 200 } }, 1],
      [{ fail: { deploy: [name] }, lookup: { [name]: 302 } }, 1],
      [{ fail: { deploy: [name] }, lookup: { [name]: 500 } }, 1],
      [
        {
          fail: { deploy: [name], delete: [name] },
          lookup: { [name]: { status: 200, broken: true } },
        },
        3,
      ],
      [{ fail: { deploy: [name] }, lookup: { [name]: { status: 404, broken: true } } }, 1],
      [{ fail: { deploy: [name] }, lookup: { [name]: { status: 404, thrown: true } } }, 1],
    ]) {
      lines.length = 0;
      process.exitCode = undefined;
      const cloud = fakeCloudflare({ ...given, existing: { [name]: OLD } });
      await main(
        ['--wrangler-login'],
        { ...PULL, GITHUB_OUTPUT: output },
        cloud.run,
        cloud.options
      );
      assert.equal(verbs(cloud).filter((verb) => verb === 'delete').length, deletes);
      assert.ok(
        cloud.asked.every(({ redirect }) => redirect === 'manual'),
        'a lookup followed'
      );
      assert.equal(await written(output), undefined);
      const why = `wrangler deploy exited with 1, and ${name} could not be deleted`;
      assert.deepEqual(lines, [
        `::error title=Staging::${why}`,
        `No staging Worker: the deploy failed: ${why}.`,
      ]);
      assert.equal(process.exitCode, 1);
    }
  }
  lines.length = 0;
  process.exitCode = undefined;
  const { SLICC_KERNEL_CLOUDFLARE_API_TOKEN: _, ...login } = PULL;
  const unseen = fakeCloudflare({ fail: { deploy: [workerName(7)] } });
  await main(['--wrangler-login'], login, unseen.run, unseen.options);
  assert.deepEqual(unseen.asked, []);
  assert.equal(
    lines[0],
    `::error title=Staging::wrangler deploy exited with 1, and ${workerName(7)} could not be deleted`
  );
  assert.equal(process.exitCode, 1);
});

test('the lookup of a deleted Worker proves nothing when its answer errors, even a 404', async () => {
  for (const given of [
    { status: 404, broken: true },
    { status: 200, broken: true },
    { status: 404, thrown: true },
  ]) {
    const cloud = fakeCloudflare({ lookup: { w: given } });
    assert.equal(await absent(TOKEN, 'acct', 'w', cloud.options.api), false);
  }
  assert.equal(await absent(TOKEN, 'acct', 'w', fakeCloudflare().options.api), true);
});

test('a Worker whose upload failed before it existed counts as deleted once the API answers 404', async () => {
  const example = workerName(7);
  const cloud = fakeCloudflare({ fail: { deploy: [example] } });
  await assert.rejects(staging(PULL, true, cloud.run, cloud.options), {
    message: `wrangler deploy exited with 1, so ${example} is deleted`,
  });
  assert.deepEqual(verbs(cloud), ['deploy', 'deploy', 'deploy', 'delete', 'delete', 'delete']);
  assert.equal(cloud.asked.at(-1).pathname, `/client/v4/accounts/acct/workers/scripts/${example}`);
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

test('neither wrangler config names an account, so the deploy and the lookup of a deleted Worker use the same one', async () => {
  for (const config of [EXAMPLE, FIXTURE]) {
    const text = await readFile(join(REPO, config), 'utf8');
    assert.doesNotMatch(text, /account_id/, config);
    assert.equal(JSON.parse(text).account_id, undefined, config);
  }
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

test("the probe waits for a Worker that refuses no key with 403 and answers the run's with the authenticated 404 of /ready, follows no redirect, and gives up on one that never does", async () => {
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
  for (const statuses of [
    [403, 403],
    [403, 410],
    [403],
    [],
    [403, 302],
    [403, 307],
    [403, 401],
    [403, 500],
    [403, 200],
    [401, 404],
  ]) {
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
