import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';

const read = (path) => readFile(new URL(`../../${path}`, import.meta.url), 'utf8');
const ci = await read('.github/workflows/ci.yml');
const pkg = JSON.parse(await read('package.json'));
const input = (name) => ci.match(new RegExp(`\\n {6}${name}: (.+)\\n`))?.[1];
const secretsOf = () => {
  const block = ci.match(/\n {4}secrets:\n((?: {6}.+\n)+) {4}with:\n/)?.[1] ?? '';
  const lines = block.split('\n').filter(Boolean);
  const pairs = lines.map((line) =>
    line.match(/^ {6}([A-Z][A-Z0-9_]*): \$\{\{ secrets\.([A-Z][A-Z0-9_]*) \}\}$/)
  );
  assert.ok(pairs.length > 0 && pairs.every(Boolean), block);
  assert.equal(new Set(pairs.map(([, slot]) => slot)).size, pairs.length, block);
  return Object.fromEntries(pairs.map(([, slot, from]) => [slot, from]));
};

test('CI is one caller of slicc-shared-web pipeline.yml, at the release of the harness the tests use', async () => {
  assert.deepEqual(await readdir(new URL('../../.github/workflows/', import.meta.url)), ['ci.yml']);
  assert.deepEqual(await readdir(new URL('../../.github/', import.meta.url)), ['workflows']);
  const version = pkg.devDependencies['@ai-ecoverse/slicc-shared-web'];
  assert.match(version, /^3\.\d+\.\d+$/);
  assert.match(
    ci,
    new RegExp(
      `\\njobs:\\n {2}ci:\\n {4}uses: ai-ecoverse/slicc-shared-web/\\.github/workflows/pipeline\\.yml@v${version.replaceAll('.', '\\.')}\\n {4}secrets:\\n(?: {6}.+\\n)+ {4}with:\\n`
    )
  );
  assert.doesNotMatch(ci, /secrets: inherit/);
  assert.deepEqual(ci.split('\njobs:\n')[1].match(/^ {2}[a-z-]+:$/gm), ['  ci:']);
});

test('CI grants the pipeline the permissions its jobs ask for, attestations for the release included', () => {
  assert.match(
    ci,
    /\npermissions:\n {2}contents: write\n {2}actions: read\n {2}issues: write\n {2}pull-requests: write\n {2}statuses: write\n {2}id-token: write\n {2}attestations: write\n\n/
  );
});

test('CI runs on pull requests, merge groups and pushes to main, and cancels a superseded run only within the same pull request', () => {
  assert.match(
    ci,
    /\non:\n {2}pull_request:\n {4}types: \[opened, synchronize, reopened, ready_for_review\]\n {2}merge_group:\n {2}push:\n {4}branches: \[main\]\n/
  );
  assert.match(
    ci,
    /\nconcurrency:\n {2}group: ci-\$\{\{ github\.event\.pull_request\.number \|\| github\.ref \}\}\n {2}cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}\n/
  );
  assert.doesNotMatch(ci, /workflow_dispatch|schedule:|workflow_run/);
});

test('the pipeline picks its runners and reviews no Renovate pull request, and nothing runs after a release', () => {
  for (const name of ['runs-on', 'after-release', 'review-renovate', 'release-environment']) {
    assert.equal(input(name), undefined, name);
  }
  assert.doesNotMatch(ci, /vars\./);
  assert.equal(input('shards'), '16');
  assert.equal(input('timeout-minutes'), '30');
  assert.match(input('review-prompt'), /^\|$/);
});

test('a pull request deploys staging through tools/cf-staging.sh, and the deploy and the shards get their secrets only through numbered slots', () => {
  assert.equal(input('deploy'), 'sh tools/cf-staging.sh >> "$GITHUB_STEP_SUMMARY"');
  assert.equal(
    input('deploy-secrets'),
    'SLICC_KERNEL_CLOUDFLARE_API_TOKEN SLICC_KERNEL_CLOUDFLARE_ACCOUNT_ID SLICC_KERNEL_STAGING_KEY_SECRET'
  );
  assert.equal(input('test-secrets'), 'SLICC_KERNEL_STAGING_KEY_SECRET');
  assert.equal(input('release-secrets'), undefined);
  assert.deepEqual(secretsOf(), {
    AWS_BEARER_TOKEN_BEDROCK: 'AWS_BEARER_TOKEN_BEDROCK',
    SLICC_ISSUES_TOKEN: 'SLICC_ISSUES_TOKEN',
    CLOUDFLARE_API_TOKEN: 'CLOUDFLARE_API_TOKEN',
    PIPELINE_DEPLOY_SECRET_1: 'SLICC_KERNEL_CLOUDFLARE_API_TOKEN',
    PIPELINE_DEPLOY_SECRET_2: 'SLICC_KERNEL_CLOUDFLARE_ACCOUNT_ID',
    PIPELINE_DEPLOY_SECRET_3: 'SLICC_KERNEL_STAGING_KEY_SECRET',
    PIPELINE_TEST_SECRET_1: 'SLICC_KERNEL_STAGING_KEY_SECRET',
  });
});

test('the formal models are strict tests next to the pipeline default guard and security globs, pull requests skip quiet tests, and the guard, security and staging rows and the tests whose inputs are repo files always run', () => {
  assert.match(
    ci,
    /\n {6}strict-tests: \|\n {8}\*\*\/\*guard\*\.test\.\*\n {8}\*\*\/\*security\*\.test\.\*\n {8}test\/integration\/models\.test\.mjs\n {6}[a-z]/
  );
  assert.equal(input('test-model'), 'select');
  const always = (/\n {6}test-model-always: \|\n((?: {8}\S.*\n)+)/.exec(ci)?.[1] ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  for (const entry of [
    '**/*guard*.test.*',
    '**/*security*.test.*',
    'test/integration/models.test.mjs',
    'test/integration/lead-signals-tabs.test.mjs',
    'test/integration/workflows.test.mjs',
    'test/integration/cf/staging-tool.test.mjs',
    'test/integration/cf/staging-key-guard.test.mjs',
    'test/integration/cf/computer-cloudflare-staging.test.mjs',
    'test/integration/cf/frozen-clock-staging.test.mjs',
  ])
    assert.ok(always.includes(entry), entry);
  for (const entry of always.filter((entry) => !entry.includes('*')))
    assert.ok(existsSync(new URL(`../../${entry}`, import.meta.url)), entry);
});

test('every shard runs npm test, whose test script loads the staging env guard', () => {
  assert.equal(input('test'), undefined);
  assert.match(pkg.scripts.test, /^node --test /);
  assert.ok(
    pkg.scripts.test.split(' ').includes('--require=./test/integration/staging-env-guard.cjs'),
    pkg.scripts.test
  );
});

test('the shards split exactly the files npm test runs, on a Node that semantic-release 26 and the package both accept', async () => {
  assert.equal(input('test'), undefined);
  assert.equal(input('test-glob'), 'test/integration/{,cf/}*.test.mjs');
  assert.ok(pkg.scripts.test.endsWith(` '${input('test-glob')}'`), pkg.scripts.test);
  assert.doesNotMatch(pkg.scripts.test, /NODE_OPTIONS/);
  assert.equal(input('node-version'), "'>=26.13.0 <27'");
  assert.equal(pkg.engines.node, '>=26.12.1');
  const releaser = JSON.parse(await read('node_modules/semantic-release/package.json'));
  assert.match(releaser.engines.node, /^>=26\.13(\.0)?$/);

  assert.match(pkg.scripts.pretest, /slicc-cdp install-browser/);
  assert.equal(pkg.devDependencies['playwright-core'], undefined);
});

test('semantic-release publishes to npm from the trusted ci.yml, with provenance', async () => {
  assert.equal(pkg.fledgling.workflow, 'ci.yml');
  assert.equal(pkg.fledgling.repo, 'ai-ecoverse/slicc-kernel');
  assert.equal(pkg.publishConfig.provenance, true);
  const release = JSON.parse(await read('.releaserc.json'));
  assert.deepEqual(release.branches, ['main']);
  assert.ok(release.plugins.includes('@semantic-release/npm'));
  assert.doesNotMatch(JSON.stringify(release), /npmPublish/);
});

test('the workflow has no comments but renovate annotations', () => {
  for (const line of ci.split('\n')) {
    if (/^\s*#/.test(line)) assert.match(line, /^\s*# renovate:/);
  }
});

test('Renovate auto-merges its PRs once CI is green, except majors and updates under .github/, which open as drafts and wait for the Kernel Coordinator, and moves slicc-shared-web and its pipeline ref in one PR', async () => {
  const config = JSON.parse(await read('renovate.json'));
  assert.deepEqual(config.extends, ['github>ai-ecoverse/slicc-shared-web']);
  assert.equal(config.labels, undefined);
  assert.equal(config.automerge, true);
  assert.equal(config.platformAutomerge, true);
  const held = (match) =>
    config.packageRules.find(
      (rule) => JSON.stringify(rule).includes(match) && rule.automerge === false
    );
  assert.equal(held('"major"')?.draftPR, true);
  assert.equal(held('".github/**"')?.draftPR, true);
  assert.doesNotMatch(JSON.stringify(config), /merge-ok|cert-review|reviewer/);
  const shared = config.packageRules.find((rule) => rule.groupSlug === 'slicc-shared-web');
  assert.deepEqual(shared?.matchPackageNames, [
    '@ai-ecoverse/slicc-shared-web',
    'ai-ecoverse/slicc-shared-web',
  ]);
  assert.equal(shared.groupName, 'slicc-shared-web');
});
