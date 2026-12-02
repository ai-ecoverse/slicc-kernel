import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const USAGE =
  'usage: node tools/on-base.mjs [--base <ref>] [--head <ref>] [--name <pattern>] <test file>...';

export default async function* reporter(source) {
  for await (const event of source) {
    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue;
    const { name, file, details, skip, todo } = event.data;
    if (details?.type !== 'test') continue;
    const failed = event.type === 'test:fail';
    const loaded = !(failed && file?.endsWith(`/${name}`));
    const status = !loaded ? 'load' : skip || todo ? 'skip' : failed ? 'fail' : 'pass';
    const error = details.error?.cause ?? details.error;
    const reason = failed
      ? String(error?.message ?? error ?? '')
          .split('\n')[0]
          .slice(0, 160)
      : '';
    yield `${JSON.stringify({ status, name, reason })}\n`;
  }
}

export function parse(argv) {
  const options = { base: undefined, head: undefined, name: undefined, files: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--base' || arg === '--head' || arg === '--name') {
      const value = argv[++i];
      if (!value) throw new Error(`${arg} needs a value`);
      options[arg.slice(2)] = value;
    } else if (arg.startsWith('-')) {
      throw new Error(`unknown option ${arg}`);
    } else {
      options.files.push(arg);
    }
  }
  if (options.files.length === 0) throw new Error('name at least one test file');
  return options;
}

export function summarize(lines) {
  const rows = lines
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line));
  const failed = rows.filter((row) => row.status === 'fail');
  const counted = rows.filter((row) => row.status === 'fail' || row.status === 'pass');
  const out = [];
  for (const row of rows) {
    const label = {
      fail: 'fails on base',
      pass: 'passes on base',
      skip: 'skipped on base',
      load: "didn't load on base, so it doesn't count",
    }[row.status];
    out.push(`on-base: ${label}: ${row.name}${row.reason ? ` (${row.reason})` : ''}`);
  }
  const ok = failed.length > 0;
  out.push(
    ok
      ? `on-base: PASS ${failed.length} of ${counted.length} tests fail on base`
      : `on-base: FAIL none of ${counted.length} tests fails on base, so none shows the change is needed`
  );
  return { ok, text: out.join('\n') };
}

const unscoped = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))
);

function run(cmd, args, options) {
  return spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 28, env: unscoped, ...options });
}

const last = (text) =>
  String(text ?? '')
    .trim()
    .split('\n')
    .at(-1);

function git(root, args, extra = {}) {
  const result = run('git', args, { cwd: root, env: { ...unscoped, ...extra } });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${last(result.stderr)}`);
  return result.stdout;
}

function changedTests(root, base, head) {
  const tracked = git(root, [
    'diff',
    '--name-only',
    '--diff-filter=AMR',
    base,
    ...(head ? [head] : []),
    '--',
    'test',
  ])
    .split('\n')
    .filter(Boolean);
  const untracked = head
    ? []
    : git(root, ['ls-files', '--others', '--exclude-standard', '--', 'test'])
        .split('\n')
        .filter(Boolean);
  return [...new Set([...tracked, ...untracked])].filter((path) => !path.startsWith('test/unit/'));
}

export async function main(argv, { cwd = process.cwd(), log = console.log } = {}) {
  let options;
  try {
    options = parse(argv);
  } catch (error) {
    log(`on-base: ${error.message}\n${USAGE}`);
    return 2;
  }
  let dir;
  try {
    const root = git(cwd, ['rev-parse', '--show-toplevel']).trim();
    const read = (path) => {
      if (!options.head) return readFileSync(join(root, path));
      const shown = spawnSync('git', ['show', `${options.head}:${path}`], {
        cwd: root,
        env: unscoped,
        maxBuffer: 1 << 28,
      });
      if (shown.status !== 0)
        throw new Error(`git show ${options.head}:${path}: ${shown.stderr}`.trim());
      return shown.stdout;
    };
    const files = options.files.map((file) => relative(root, resolve(realpathSync(cwd), file)));
    const chrome = files.filter((file) =>
      /from '(?:\.\/chrome\.mjs|@ai-ecoverse\/slicc-shared-web\/harness)'/.test(String(read(file)))
    );
    if (chrome.length > 0) {
      log(`on-base: ${chrome.join(', ')} drives Chrome: run its rows on CI, not on this host`);
      return 2;
    }
    const ref =
      options.base ?? git(root, ['merge-base', options.head ?? 'HEAD', 'origin/main']).trim();
    const base = git(root, ['rev-parse', '--verify', `${ref}^{commit}`]).trim();
    dir = mkdtempSync(join(tmpdir(), 'slicc-on-base-'));
    log(`on-base: base ${base.slice(0, 12)}, in ${dir}`);
    const tree = join(dir, 'tree');
    const index = { GIT_INDEX_FILE: join(dir, 'index') };
    git(root, ['read-tree', base], index);
    git(root, ['checkout-index', '--all', `--prefix=${tree}/`], index);
    for (const path of changedTests(root, base, options.head)) {
      mkdirSync(dirname(join(tree, path)), { recursive: true });
      writeFileSync(join(tree, path), read(path));
    }
    const lock = (from) => (existsSync(from) ? readFileSync(from, 'utf8') : '');
    const sameLock =
      lock(join(root, 'package-lock.json')) === lock(join(tree, 'package-lock.json'));
    if (sameLock && existsSync(join(root, 'node_modules'))) {
      symlinkSync(join(root, 'node_modules'), join(tree, 'node_modules'));
    } else if (!sameLock) {
      log('on-base: the base has another package-lock.json, so npm ci runs there');
      const ci = run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: tree });
      if (ci.status !== 0) throw new Error(`npm ci on base: ${last(ci.stderr)}`);
    }
    const build = run('npm', ['run', 'build'], { cwd: tree });
    if (build.status !== 0) throw new Error(`npm run build on base: ${last(build.stderr)}`);
    const { NODE_TEST_CONTEXT, SLICC_UNIT_TESTS, ...env } = unscoped;
    const test = run(
      process.execPath,
      [
        '--test',
        '--test-concurrency=1',
        '--test-timeout=180000',
        `--test-reporter=${fileURLToPath(import.meta.url)}`,
        ...(options.name ? [`--test-name-pattern=${options.name}`] : []),
        ...files,
      ],
      { cwd: tree, env: { ...env, NODE_NO_WARNINGS: '1' } }
    );
    const { ok, text } = summarize(test.stdout);
    log(text);
    return ok ? 0 : 1;
  } catch (error) {
    log(`on-base: FAIL ${error.message}`);
    return 1;
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

process.exitCode = import.meta.main ? await main(process.argv.slice(2)) : process.exitCode;
