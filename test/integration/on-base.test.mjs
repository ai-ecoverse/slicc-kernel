import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { commitAll, initFixtureRepo } from '@ai-ecoverse/slicc-shared-web/testing';

const TOOL = fileURLToPath(new URL('../../tools/on-base.mjs', import.meta.url));
const scratch = await mkdtemp(join(tmpdir(), 'slicc-on-base-test-'));
after(() => rm(scratch, { recursive: true, force: true }));

const BUILD = "import { cpSync } from 'node:fs'; cpSync('src', 'dist', { recursive: true });\n";
const ADD = (body) => `export const add = (a, b) => ${body};\n`;
const ROWS = (rows) =>
  [
    "import assert from 'node:assert/strict';",
    "import { test } from 'node:test';",
    "import { add } from '../../dist/add.mjs';",
    ...rows,
  ].join('\n');
const FIXED = "test('adds', () => assert.equal(add(2, 3), 5));";
const KEPT = "test('adds zero', () => assert.equal(add(2, 0), 2));";

function git(dir, ...args) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))
  );
  const run = spawnSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    env: { ...env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1' },
  });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
}

async function put(dir, files) {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(dir, path, '..'), { recursive: true });
    await writeFile(join(dir, path), text);
  }
}

async function fixture(name, extra = {}) {
  const dir = join(scratch, name);
  await mkdir(dir);
  initFixtureRepo(dir, { hooks: false });
  await put(dir, {
    'package.json': JSON.stringify({ type: 'module', scripts: { build: 'node build.mjs' } }),
    'build.mjs': BUILD,
    'src/add.mjs': ADD('a - b'),
    'test/integration/add.test.mjs': ROWS([KEPT]),
    ...extra,
  });
  commitAll(dir, 'base');
  const base = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'update-ref', 'refs/remotes/origin/main', base);
  git(dir, 'checkout', '-q', '-b', 'fix');
  await put(dir, { 'src/add.mjs': ADD('a + b') });
  return { dir, base };
}

function onBase(dir, ...args) {
  const run = spawnSync(process.execPath, [TOOL, ...args], { cwd: dir, encoding: 'utf8' });
  const scratchDir = run.stdout.match(/^on-base: base \w+, in (.+)$/m)?.[1];
  return {
    status: run.status,
    out: run.stdout,
    gone: scratchDir ? !existsSync(scratchDir) : undefined,
  };
}

test("a fix's new row fails on the merge base with origin/main and an old row passes there: PASS, and the scratch tree is removed", async () => {
  const { dir, base } = await fixture('fixed');
  await put(dir, { 'test/integration/add.test.mjs': ROWS([FIXED, KEPT]) });
  const run = onBase(dir, 'test/integration/add.test.mjs');
  assert.equal(run.status, 0, run.out);
  assert.match(run.out, new RegExp(`^on-base: base ${base.slice(0, 12)}, in `, 'm'));
  assert.match(run.out, /^on-base: fails on base: adds \(.+\)$/m);
  assert.match(run.out, /^on-base: passes on base: adds zero$/m);
  assert.match(run.out, /^on-base: PASS 1 of 2 tests fail on base$/m);
  assert.equal(run.gone, true);
});

test('a row that also passes on base fails the check, for a committed head named with --head', async () => {
  const { dir, base } = await fixture('unproven');
  await put(dir, {
    'test/integration/add.test.mjs': ROWS([
      KEPT,
      "test('adds one', () => assert.equal(typeof add(1, 1), 'number'));",
    ]),
  });
  commitAll(dir, 'fix');
  const head = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'checkout', '-q', base);
  const run = onBase(
    dir,
    '--base',
    base,
    '--head',
    head,
    '--name',
    'adds',
    'test/integration/add.test.mjs'
  );
  assert.equal(run.status, 1, run.out);
  assert.match(run.out, /^on-base: passes on base: adds one$/m);
  assert.match(
    run.out,
    /^on-base: FAIL none of 2 tests fails on base, so none shows the change is needed$/m
  );
  assert.equal(run.gone, true);
});

test("a new test file and its new helper go into the base tree, and a file that can't load there doesn't count as failing", async () => {
  const { dir } = await fixture('unloaded');
  await put(dir, {
    'test/integration/helper.mjs': 'export const two = 2;\n',
    'test/integration/new.test.mjs': [
      "import assert from 'node:assert/strict';",
      "import { test } from 'node:test';",
      "import { two } from './helper.mjs';",
      "test('uses the helper', () => assert.equal(two, 3));",
    ].join('\n'),
    'test/integration/later.test.mjs': "import '../../src/later.mjs';\n",
    'src/later.mjs': 'export {};\n',
  });
  const run = onBase(dir, 'test/integration/new.test.mjs', 'test/integration/later.test.mjs');
  assert.equal(run.status, 0, run.out);
  assert.match(run.out, /^on-base: fails on base: uses the helper \(.+\)$/m);
  assert.match(
    run.out,
    /^on-base: didn't load on base, so it doesn't count: test\/integration\/later\.test\.mjs/m
  );
  assert.match(run.out, /^on-base: PASS 1 of 1 tests fail on base$/m);
});

test('a base with another package-lock.json gets its own npm ci', async () => {
  const lock = (name) =>
    JSON.stringify({ name, lockfileVersion: 3, requires: true, packages: { '': { name } } });
  const { dir } = await fixture('locked', { 'package-lock.json': lock('locked') });
  await put(dir, {
    'package-lock.json': lock('relocked'),
    'test/integration/add.test.mjs': ROWS([FIXED]),
  });
  const run = onBase(dir, 'test/integration/add.test.mjs');
  assert.equal(run.status, 0, run.out);
  assert.match(
    run.out,
    /^on-base: the base has another package-lock\.json, so npm ci runs there$/m
  );
  assert.match(run.out, /^on-base: PASS 1 of 1 tests fail on base$/m);
});

test('a base that does not build fails the check with the build error', async () => {
  const { dir, base } = await fixture('broken', { 'build.mjs': "throw new Error('no build');\n" });
  await put(dir, { 'test/integration/add.test.mjs': ROWS([FIXED]) });
  const run = onBase(dir, '--base', base, 'test/integration/add.test.mjs');
  assert.equal(run.status, 1, run.out);
  assert.match(run.out, /^on-base: FAIL npm run build on base: /m);
  assert.equal(run.gone, true);
});

test('a test file that drives Chrome is refused, as are a missing file list and an unknown option', async () => {
  const { dir } = await fixture('chrome', {
    'test/integration/tab-page.test.mjs': "import { launch } from './chrome.mjs';\n",
    'test/integration/tabs.test.mjs':
      "import { launch } from '@ai-ecoverse/slicc-shared-web/harness';\n",
  });
  const chrome = onBase(
    dir,
    'test/integration/tab-page.test.mjs',
    'test/integration/tabs.test.mjs'
  );
  assert.equal(chrome.status, 2, chrome.out);
  assert.match(
    chrome.out,
    /^on-base: test\/integration\/tab-page\.test\.mjs, test\/integration\/tabs\.test\.mjs drives Chrome: run its rows on CI, not on this host$/m
  );
  assert.doesNotMatch(chrome.out, /on-base: base /);
  for (const args of [[], ['--fast', 'test/integration/add.test.mjs'], ['--base']]) {
    const run = onBase(dir, ...args);
    assert.equal(run.status, 2, run.out);
    assert.match(run.out, /^usage: node tools\/on-base\.mjs /m);
  }
});
