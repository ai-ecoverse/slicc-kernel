import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const BASE = 'e3dd4493';
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const ROWS = 'test/integration/write-during-change.test.mjs';
const CI = process.env.GITHUB_ACTIONS ? false : 'measures on CI only';
const tree = mkdtempSync(join(tmpdir(), 'write-lost-base-'));
after(() => rmSync(tree, { recursive: true, force: true }));

const env = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !/^(NODE_TEST_CONTEXT|NODE_OPTIONS|GIT_)/.test(key))
);

function run(cmd, args, cwd = ROOT, status = 0) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 1 << 28, env });
  if (status !== undefined)
    assert.equal(r.status, status, `${cmd} ${args}: ${r.stdout}${r.stderr}`);
  return r;
}

const say = (what, text) => {
  for (const line of text.trim().split('\n')) console.log(`PROBE ${what}: ${line}`);
};

test('the rows on main, 400 writes on main and with the fix, and the cost of sequential writes', {
  timeout: 1_200_000,
  skip: CI,
}, () => {
  const sha = run('git', ['ls-remote', 'origin', 'refs/heads/main']).stdout.slice(0, 40);
  run('git', ['fetch', '--quiet', '--depth=40', 'origin', sha]);
  const base = run('git', ['rev-parse', '--verify', `${BASE}^{commit}`]).stdout.trim();
  run('sh', ['-c', `git archive ${base} | tar x -C ${tree}`]);
  symlinkSync(join(ROOT, 'node_modules'), join(tree, 'node_modules'));
  cpSync(join(ROOT, ROWS), join(tree, ROWS));
  run('npm', ['run', 'build'], tree);
  say('base', base);
  const rows = run(
    process.execPath,
    ['--test', '--test-concurrency=1', '--test-timeout=240000', ROWS],
    tree,
    undefined
  );
  const lines = rows.stdout.split('\n');
  say('rows on main', lines.filter((l) => /^(✔|✖|﹣|ℹ (pass|fail|skipped))/.test(l)).join('\n'));
  say(
    'rows on main',
    lines.filter((l) => /^ {2,}[+-] {3,}|waited too long|ended before/.test(l)).join('\n')
  );
  const probe = (name, at) =>
    run(process.execPath, ['--no-warnings', `test/integration/write-lost-probe/${name}.mjs`, at]);
  for (let i = 0; i < 3; i++)
    for (const [who, at] of [
      ['main', tree],
      ['fix', ROOT],
    ])
      say(`400 writes, ${who}`, probe('lost', at).stdout);
  for (let i = 0; i < 7; i++)
    for (const [who, at] of [
      ['main', tree],
      ['fix', ROOT],
    ])
      say(`cost, ${who}`, probe('cost', at).stdout);
  assert.match(rows.stdout, /ℹ pass 0/);
});
