import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

const script = join(root, '.bb-env-setup.sh');
const lock = '{"name":"x","lockfileVersion":3,"packages":{}}\n';
const otherLock = '{"name":"x","lockfileVersion":3,"packages":{"node_modules/y":{}}}\n';

const stubs = {
  mktemp:
    '[ -z "${STUB_MKTEMP_FAIL:-}" ] || { echo "mktemp: mkstemp failed" >&2; exit 1; }; exec /usr/bin/mktemp "$@"',
  rm: 'echo "rm $*" >>"$STUB_LOG"; exec /bin/rm "$@"',
  uname: 'echo "${STUB_UNAME:-Darwin}"',
  stat: 'case "$3" in *"/${STUB_OTHER_DEV:-//}") echo 2 ;; *) echo 1 ;; esac',
  df: 'echo "Filesystem 512-blocks Used Available Capacity Mounted on"; echo "/dev/disk1 1 1 1 1% ${STUB_MP:-/stubmp}"',
  mount: [
    'echo "/dev/disk10 on /decoy (apfs, local, journaled)"',
    'echo "/dev/disk1 on ${STUB_MP:-/stubmp} (${STUB_FS:-apfs}, local, journaled)"',
  ].join('\n'),
  cp: [
    'echo "cp $*" >>"$STUB_LOG"',
    'if [ -n "${STUB_CP_FAIL:-}" ]; then mkdir -p "$4"; touch "$4/partial"; echo "cp: clonefile failed" >&2; exit 1; fi',
    'exec /bin/cp -R "$3" "$4"',
  ].join('\n'),
  npm: [
    'echo "npm $*" >>"$STUB_LOG"',
    'case "$1" in',
    '  install) echo "rewritten" >>package-lock.json; touch node_modules/.installed ;;',
    '  ci) mkdir -p node_modules; touch node_modules/.from-ci ;;',
    'esac',
    'case " ${STUB_NPM_FAIL:-} " in *" $1 "*) echo "npm error lifecycle script failed"; exit 1 ;; esac',
  ].join('\n'),
};

function git(cwd, ...args) {
  return execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...args],
    {
      cwd,
      encoding: 'utf8',
      env: cleanEnv(),
    }
  );
}

function cleanEnv(extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      key === 'CI' ||
      key === 'NODE_ENV' ||
      key.startsWith('BB_') ||
      key.startsWith('GIT_') ||
      key.startsWith('STUB_')
    )
      continue;
    env[key] = value;
  }
  return { ...env, ...extra };
}

function install(dir, name, finished = true) {
  mkdirSync(join(dir, 'node_modules/dep'), { recursive: true });
  writeFileSync(join(dir, 'node_modules/dep/index.js'), `${name}\n`);
  if (finished) writeFileSync(join(dir, 'node_modules/.package-lock.json'), lock);
}

function setup(t, { mainModules = true, mainLock = lock } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'bb env setup ')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const main = join(dir, 'main');
  const wt = join(dir, 'new wt');
  const bin = join(dir, 'bin');
  mkdirSync(main);
  writeFileSync(join(main, 'package-lock.json'), lock);
  git(main, 'init', '-q');
  git(main, 'add', 'package-lock.json');
  git(main, 'commit', '-q', '-m', 'init');
  git(main, 'worktree', 'add', '-q', '--detach', wt);
  if (mainLock !== lock) writeFileSync(join(main, 'package-lock.json'), mainLock);
  if (mainModules) install(main, 'main');
  const worktree = (name, { lock: wtl = lock, finished = true } = {}) => {
    const path = join(dir, name);
    git(main, 'worktree', 'add', '-q', '--detach', path);
    if (wtl !== lock) writeFileSync(join(path, 'package-lock.json'), wtl);
    install(path, name, finished);
    return path;
  };
  mkdirSync(bin);
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const log = join(dir, 'calls.log');
  const run = (extra = {}, cwd = wt) => {
    writeFileSync(log, '');
    const r = spawnSync('bash', [script], {
      cwd,
      encoding: 'utf8',
      env: cleanEnv({ PATH: `${bin}${delimiter}${process.env.PATH}`, STUB_LOG: log, ...extra }),
    });
    const lines = readFileSync(log, 'utf8').trim().split('\n').filter(Boolean);
    return {
      ...r,
      calls: lines.filter((c) => !c.startsWith('rm ')),
      rms: lines.filter((c) => c.startsWith('rm ')),
    };
  };
  return { main, wt, worktree, run };
}

const cloned = (r, src) => {
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, `.bb-env-setup.sh: cloned node_modules from ${src}\n`);
  assert.deepEqual(r.calls, [
    `cp -c -R ${src}/node_modules node_modules`,
    'npm install --prefer-offline --no-audit --no-fund',
  ]);
};

const ranCi = (r, wt) => {
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.deepEqual(r.calls, ['npm ci --no-audit --no-fund']);
  assert.ok(existsSync(join(wt, 'node_modules/.from-ci')));
};

const clean = (wt) => assert.equal(git(wt, 'status', '--porcelain', '--', 'package-lock.json'), '');

test('.bb-env-setup.sh clones the main checkout node_modules on APFS and keeps the tracked lockfile', (t) => {
  const { main, wt, run } = setup(t);
  const r = run();
  cloned(r, main);
  assert.equal(readFileSync(join(wt, 'node_modules/dep/index.js'), 'utf8'), 'main\n');
  assert.ok(existsSync(join(wt, 'node_modules/.installed')));
  assert.equal(readFileSync(join(wt, 'package-lock.json'), 'utf8'), lock);
  assert.equal(git(wt, 'status', '--porcelain', '--', 'package-lock.json'), '');
  clean(wt);
});

test('.bb-env-setup.sh clones from another worktree with the same lockfile when the main checkout has a different one', (t) => {
  const { wt, worktree, run } = setup(t, { mainLock: otherLock });
  worktree('old wt', { lock: otherLock });
  const src = worktree('same lock wt');
  const r = run();
  cloned(r, src);
  assert.equal(readFileSync(join(wt, 'node_modules/dep/index.js'), 'utf8'), 'same lock wt\n');
  clean(wt);
});

test('.bb-env-setup.sh skips a worktree whose install has not finished', (t) => {
  const { wt, worktree, run } = setup(t, { mainModules: false });
  worktree('unfinished wt', { finished: false });
  const src = worktree('finished wt');
  cloned(run(), src);
  assert.equal(readFileSync(join(wt, 'node_modules/dep/index.js'), 'utf8'), 'finished wt\n');
});

test('.bb-env-setup.sh runs npm ci when the only matching install has not finished', (t) => {
  const { wt, worktree, run } = setup(t, { mainModules: false });
  worktree('unfinished wt', { finished: false });
  ranCi(run(), wt);
});

test('.bb-env-setup.sh skips a candidate on another device', (t) => {
  const { wt, worktree, run } = setup(t);
  const src = worktree('same device wt');
  cloned(run({ STUB_OTHER_DEV: 'main' }), src);
  assert.equal(readFileSync(join(wt, 'node_modules/dep/index.js'), 'utf8'), 'same device wt\n');
});

test('.bb-env-setup.sh never clones a checkout from itself', (t) => {
  const { main, worktree, run } = setup(t, { mainModules: false });
  const src = worktree('other wt');
  cloned(run({}, main), src);
  assert.equal(readFileSync(join(main, 'node_modules/dep/index.js'), 'utf8'), 'other wt\n');
});

test('.bb-env-setup.sh runs npm ci when no checkout has a finished install from the same lockfile', (t) => {
  const { wt, worktree, run } = setup(t, { mainLock: otherLock });
  worktree('other lock wt', { lock: otherLock });
  worktree('unfinished wt', { finished: false });
  ranCi(run(), wt);
  clean(wt);
});

test('.bb-env-setup.sh finds the APFS volume of a mount point with spaces', (t) => {
  const { main, run } = setup(t);
  cloned(run({ STUB_MP: '/Volumes/Work Disk' }), main);
});

test('.bb-env-setup.sh runs npm ci on a mount point with spaces that is not APFS', (t) => {
  const { wt, run } = setup(t);
  ranCi(run({ STUB_MP: '/Volumes/Work Disk', STUB_FS: 'hfs' }), wt);
});

for (const [what, opts, env] of [
  ['off macOS', {}, { STUB_UNAME: 'Linux' }],
  [
    'on a volume that is not APFS, even when a device with a longer name is',
    {},
    { STUB_FS: 'hfs' },
  ],
  ['when the main checkout is on another volume', {}, { STUB_OTHER_DEV: 'main' }],
  ['when the lockfiles differ', { mainLock: `${lock} ` }, {}],
  ['when the main checkout has no node_modules', { mainModules: false }, {}],
]) {
  test(`.bb-env-setup.sh runs npm ci and does not clone ${what}`, (t) => {
    const { wt, run } = setup(t, opts);
    ranCi(run(env), wt);
    clean(wt);
  });
}

test('.bb-env-setup.sh leaves an existing node_modules to npm ci', (t) => {
  const { wt, run } = setup(t);
  mkdirSync(join(wt, 'node_modules'));
  writeFileSync(join(wt, 'node_modules/own'), '');
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.calls, ['npm ci --no-audit --no-fund']);
  assert.ok(existsSync(join(wt, 'node_modules/own')));
});

test('.bb-env-setup.sh removes a failed clone and falls back to npm ci', (t) => {
  const { wt, run } = setup(t);
  const r = run({ STUB_CP_FAIL: '1' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /clone failed, falling back to npm ci/);
  assert.equal(r.calls.length, 2);
  assert.match(r.calls[0], /^cp -c -R /);
  assert.equal(r.calls[1], 'npm ci --no-audit --no-fund');
  assert.ok(!existsSync(join(wt, 'node_modules/partial')));
  assert.ok(existsSync(join(wt, 'node_modules/.from-ci')));
});

test('.bb-env-setup.sh keeps the clone and exits 0 when npm install fails after it', (t) => {
  const { main, wt, run } = setup(t);
  const r = run({ STUB_NPM_FAIL: 'install' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(
    r.stderr,
    /'npm install --prefer-offline --no-audit --no-fund' failed:\nnpm error lifecycle script failed\n/
  );
  assert.ok(
    r.stderr.includes(`kept the node_modules clone of ${main}; run 'npm install' by hand`),
    r.stderr
  );
  assert.equal(r.calls.filter((c) => c.startsWith('npm ci')).length, 0);
  assert.equal(readFileSync(join(wt, 'node_modules/dep/index.js'), 'utf8'), 'main\n');
  assert.equal(readFileSync(join(wt, 'package-lock.json'), 'utf8'), lock);
  clean(wt);
});

test('.bb-env-setup.sh exits 0 when npm ci fails', (t) => {
  const { run } = setup(t, { mainModules: false });
  const r = run({ STUB_NPM_FAIL: 'ci' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(
    r.stderr,
    /'npm ci --no-audit --no-fund' failed:\nnpm error lifecycle script failed\n/
  );
  assert.match(r.stderr, /npm ci failed; run it by hand/);
});

test('.bb-env-setup.sh still installs, and removes no file it did not create, when mktemp fails', (t) => {
  const { wt, run } = setup(t);
  const r = run({ STUB_MKTEMP_FAIL: '1', STUB_NPM_FAIL: 'install' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /'npm install --prefer-offline --no-audit --no-fund' failed:\n/);
  assert.doesNotMatch(r.stderr, /mktemp/);
  assert.deepEqual(r.rms, []);
  assert.ok(existsSync(join(wt, 'node_modules/.installed')));
});

test('.bb-env-setup.sh installs nothing under CI', (t) => {
  const { wt, run } = setup(t);
  const r = run({ CI: 'true' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.deepEqual(r.calls, []);
  assert.ok(!existsSync(join(wt, 'node_modules')));
});

test('.bb-env-setup.sh is not shipped in the package', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.ok(!pkg.files.some((f) => f.includes('bb-env')));
  assert.ok(!Object.values(pkg.scripts).some((s) => s.includes('bb-env')));
});
