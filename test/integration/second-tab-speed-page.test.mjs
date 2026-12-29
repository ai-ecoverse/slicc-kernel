import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { launch as start } from '@ai-ecoverse/slicc-shared-web/harness';
import { releasedKernel } from './released-kernel.mjs';

const ROUNDS = 9;
const FILES = 3000;
const PACKAGES = ['wasm-bash', 'wasm-coreutils', 'wasm-git', 'wasi-ripgrep', 'wasix-python'];
const BUILDS = ['prev', 'dist'];
const JSH = 'https://registry.npmjs.org/@ai-ecoverse/slicc-jsh/-/slicc-jsh-0.65.2.tgz';
const JOBS = {
  [`rg over ${FILES} small files`]: 'rg -c needle /srv/work/many | wc -l',
  'rg over this repository': 'rg -l openedAs /srv/work/repo | wc -l',
  'git status in this repository': 'cd /srv/work/repo && git status --short | wc -l',
  'node with 600 modules': 'cd /srv/work/app && node main.js',
  'a JS program that reads 800 files, one after the other': 'modules /srv/work/many 800',
  'python3 with many imports':
    'python3 -c "import asyncio, email.mime.text, http.server, unittest.mock, xml.dom.minidom, json; print(1)" 2>&1 | tail -1',
  'ls -l of 3000 files': 'ls -l /srv/work/many | wc -l',
  'cat of 1000 files': 'cat /srv/work/many/f1* | wc -c',
};
const MODULES = `export default async function main(ctx) {
  const [, dir, count] = ctx.argv;
  let n = 0;
  for (let i = 1; i <= Number(count); i++) n += ctx.sync.fs.readFile(dir + '/f' + i + '.js').length;
  await ctx.write(1, n + '\\n');
}`;

let prev;
let chrome;

before(async () => {
  const { version, tarball } = await releasedKernel();
  console.log(`before is ${version}`);
  prev = await mkdtemp(join(tmpdir(), 'slicc-prev-kernel-'));
  await writeFile(join(prev, 'kernel.tgz'), tarball);
  execFileSync('tar', ['-xzf', join(prev, 'kernel.tgz'), '-C', prev]);
  await writeFile(join(prev, 'jsh.tgz'), Buffer.from(await (await fetch(JSH)).arrayBuffer()));
  await mkdir(join(prev, 'jsh'));
  execFileSync('tar', ['-xzf', join(prev, 'jsh.tgz'), '-C', join(prev, 'jsh')]);
  chrome = await start({
    roots: [
      ['/dist/', 'dist/'],
      ['/prev/', join(prev, 'package', 'dist')],
      ['/node_modules/@ai-ecoverse/', 'node_modules/@ai-ecoverse/'],
      ['/jsh/', join(prev, 'jsh', 'package')],
      ['/repo/', '.'],
      ['/', 'test/integration/page/'],
    ],
    isolated: true,
    timeout: 300000,
    coverage: [],
  });
});

after(async () => {
  await chrome?.close();
  if (prev) await rm(prev, { recursive: true, force: true });
});

async function filesIn(base, from, to) {
  const all = await readdir(base, { recursive: true, withFileTypes: true });
  return all
    .filter((e) => e.isFile() && !/libpython[^/]*\.a$/.test(e.name))
    .map((e) => join(e.parentPath, e.name).slice(base.length))
    .map((path) => [`${from}${path}`, `${to}${path}`]);
}

const filesOf = (name) => {
  const at = `/node_modules/@ai-ecoverse/${name}/`;
  return filesIn(fileURLToPath(new URL(`../..${at}`, import.meta.url)), at, at);
};

function repository() {
  const cwd = fileURLToPath(new URL('../../', import.meta.url));
  const names = execFileSync('git', ['ls-files'], { cwd, encoding: 'utf8' }).trim().split('\n');
  return names
    .filter((name) => /\.(ts|mjs|js|tla|cfg|json|md|yml)$/.test(name) && !/ /.test(name))
    .map((name) => [`/repo/${name}`, `/srv/work/repo/${name}`]);
}

const boot = (tab, build) =>
  tab.evaluate(async (name) => {
    const mod = await import(`/${name}/index.js`);
    const top = await navigator.storage.getDirectory();
    const root = await top.getDirectoryHandle(`speed-${name}`, { create: true });
    window[name] = await mod.createKernel({ root, users: 'enforce', holdFiles: true });
    window[`attach-${name}`] = mod.attachKernel;
  }, build);

const connect = (tab, build) =>
  tab.evaluate(async (name) => {
    window[`cone-${name}`] = await window[`attach-${name}`](
      await window[name].connect({ user: 'cone' })
    );
  }, build);

const median = (all) => [...all].sort((a, b) => a - b)[Math.floor(all.length / 2)];

test('how fast a second tab leaves searches, git and program starts', {
  timeout: 1_700_000,
}, async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const other = await page.tab();
  await other.goto('/');
  const files = [
    ...(await Promise.all(PACKAGES.map(filesOf))).flat(),
    ...(await filesIn(
      join(prev, 'jsh', 'package/'),
      '/jsh/',
      '/node_modules/@ai-ecoverse/slicc-jsh/'
    )),
    ...repository(),
  ];
  console.log(`${files.length} files, ${repository().length} in the repository`);
  for (const build of BUILDS) {
    await boot(page, build);
    const made = await page.evaluate(
      async (name, list, modules, count) => {
        const kernel = window[name];
        const { fs } = await window[`attach-${name}`](await kernel.connect({}));
        const folders = [...list.map(([, path]) => path), '/node_modules/modules/x'];
        for (const at of new Set(folders.map((path) => path.slice(0, path.lastIndexOf('/')))))
          await fs.mkdir(at, { recursive: true });
        for (let i = 0; i < list.length; i += 16)
          await Promise.all(
            list.slice(i, i + 16).map(async ([from, path]) => {
              const r = await fetch(from);
              if (!r.ok) return;
              await fs.writeFile(path, new Uint8Array(await r.arrayBuffer()));
            })
          );
        await fs.writeFile(
          '/node_modules/modules/package.json',
          JSON.stringify({
            name: 'modules',
            slicc: { commands: { modules: { abi: 'js', module: 'main.mjs' } } },
          })
        );
        await fs.writeFile('/node_modules/modules/main.mjs', modules);
        await kernel.users.add({ name: 'cone' });
        const setup = `mkdir -p /srv/work/many && cd /srv/work/many && for i in $(seq ${count}); do echo "export const v$i = 'needle $i'; // some text that a small module could have" > f$i.js; done
          mkdir -p /srv/work/app/m && cd /srv/work/app && for i in $(seq 600); do echo "exports.v = $i; exports.name = 'module $i';" > m/f$i.js; done
          echo "let n = 0; for (let i = 1; i <= 600; i++) n += require('./m/f' + i + '.js').v; console.log(n);" > main.js
          chown -R cone /srv/work && echo made`;
        const r = await kernel.run(['bash', '-c', setup], { cwd: '/' });
        return r.stdout + r.stderr.slice(0, 300);
      },
      build,
      files,
      MODULES,
      FILES
    );
    console.log(build, made.trim());
    await connect(page, build);
    const repo = await page.evaluate(async (name) => {
      const r = await window[`cone-${name}`].run(
        [
          'bash',
          '-c',
          'cd /srv/work/repo && git init -q . && git add . && git -c user.name=a -c user.email=a@a commit -qm x && echo repo',
        ],
        { cwd: '/' }
      );
      return r.stdout + r.stderr.slice(0, 300);
    }, build);
    console.log(build, repo.trim());
  }
  const times = {};
  const round = async (tabs) => {
    for (const [job, script] of Object.entries(JOBS))
      for (const build of Math.random() < 0.5 ? BUILDS : [...BUILDS].reverse()) {
        const [ms, out] = await page.evaluate(
          async (name, text) => {
            const began = performance.now();
            const r = await window[`cone-${name}`].run(['bash', '-c', text], { cwd: '/' });
            return [
              performance.now() - began,
              `${r.status} ${r.stdout.trim()} ${r.stderr.slice(0, 120)}`,
            ];
          },
          build,
          script
        );
        const key = `${tabs}|${job}`;
        times[key] ??= { prev: [], dist: [], out: {} };
        times[key][build].push(ms);
        times[key].out[build] = out;
      }
  };
  for (let i = 0; i < 4; i++) await round('one tab');
  for (const build of BUILDS) await boot(other, build);
  for (const build of BUILDS)
    for (let i = 0; i < 100; i++) {
      const seen = await page.evaluate(
        async (name) =>
          (await window[name].run(['cat', '/proc/sys/kernel/slicc_shared_root'], { cwd: '/' }))
            .stdout,
        build
      );
      if (Number(seen) === 1) break;
    }
  for (let i = 0; i < ROUNDS; i++) await round('two tabs');
  for (const [key, { prev: a, dist: b, out }] of Object.entries(times)) {
    const [before, now] = [median(a), median(b)];
    const change = ((now / before - 1) * 100).toFixed(1);
    console.log(
      `SPEED ${key.replace('|', ' | ')} | before ${before.toFixed(0)} ms | with it ${now.toFixed(0)} ms | ${change} % | lowest ${Math.min(...a).toFixed(0)} and ${Math.min(...b).toFixed(0)} | ${out.prev === out.dist ? out.dist : `${out.prev} / ${out.dist}`}`
    );
  }
});
