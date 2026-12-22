import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';

async function install(kernel, name) {
  const base = fileURLToPath(new URL(`../../node_modules/@ai-ecoverse/${name}/`, import.meta.url));
  for (const e of await readdir(base, { recursive: true, withFileTypes: true })) {
    const path = join(e.parentPath, e.name);
    const file = relative(base, path);
    if (!e.isFile() || /^lib\/libpython[^/]*\.a$/.test(file)) continue;
    await kernel.writeFile(`/node_modules/@ai-ecoverse/${name}/${file}`, await readFile(path));
  }
}

const PY = `import sys
link, mode = sys.argv[1:]
with open(link, mode) as f:
    if mode == 'r': print(f.read(9), end='')
    else: f.write('new\\n')
`;

const JS = `export default async function main(ctx) {
  const [link, how] = ctx.argv.slice(1);
  try {
    if (how === 'sync') ctx.sync.fs.writeFile(link, 'new\\n');
    else if (how === 'whole') await ctx.fs.writeFile(link, 'new\\n');
    else {
      const f = await ctx.open(link, { write: true, create: true, append: how === 'a' });
      await ctx.write(f.fd, 'new\\n');
      await f.close();
    }
  } catch {
    return 1;
  }
}`;

const WRITES = [
  ['>', 'echo new > LINK'],
  ['>>', 'echo new >> LINK'],
  ['dd', 'echo new | dd of=LINK conv=nocreat,notrunc status=none'],
  ['python w', 'python3 /tmp/open.py LINK w'],
  ['python a', 'python3 /tmp/open.py LINK a'],
];
const JS_WRITES = ['w', 'a', 'whole', 'sync'].map((how) => [`js ${how}`, `jsopen LINK ${how}`]);
const HIDDEN = ['/dev/stdout', '/dev/stderr', '/dev/null', '/dev/full', '/dev/tty', '/dev/ptmx'];
const SEEN = {
  '/dev/stdout': 'new\n',
  '/dev/stderr': 'new\n',
  '/dev/null': '',
  '/dev/ptmx': '',
};

for (const [mode, options] of [
  ['glue', {}],
  ['kernel', { emscripten: 'kernel' }],
  ['JSPI', { emscripten: 'kernel', blocking: 'async' }],
])
  for (const [who, users, user] of [
    ['root', 'enforce'],
    ['a user', 'enforce', 'cone'],
    ['anyone, users off', 'off'],
  ])
    test(`on a root that holds files at /dev/stdout and other generated names, a write through a link reaches the device or fails, and the file stays as it was, in ${mode} mode, as ${who} (#2778)`, {
      skip: !!options.blocking && typeof WebAssembly.Suspending !== 'function',
      timeout: 240_000,
    }, async (t) => {
      const kernel = await createNodeKernel({ ...options, users });
      t.after(() => kernel.terminate());
      for (const name of ['wasm-bash', 'wasm-coreutils', 'wasix-python'])
        await install(kernel, name);
      if (users !== 'off') await kernel.users.add({ name: 'cone' });
      await kernel.writeFile('/tmp/open.py', PY);
      await kernel.writeFile('/node_modules/jsopen/main.mjs', JS);
      await kernel.writeFile(
        '/node_modules/jsopen/package.json',
        JSON.stringify({ slicc: { commands: { jsopen: { abi: 'js', module: 'main.mjs' } } } })
      );
      const as = { cwd: '/tmp', ...(user && { user }) };
      for (const path of HIDDEN) await kernel.writeFile(path, 'old\n');
      const lost = [];
      for (const path of HIDDEN) {
        const link = `/tmp/${path.slice(5)}`;
        await kernel.run(['ln', '-s', path, link], as);
        for (const [what, write] of [...WRITES, ...(options.blocking ? [] : JS_WRITES)]) {
          const script = `{ ${write.replaceAll('LINK', link)}; } 2>&1 | cat; exit \${PIPESTATUS[0]}`;
          const r = await kernel.run(['bash', '-c', script], as);
          if (r.status === 0 && r.stdout !== SEEN[path])
            lost.push(`${what} to ${path}: ${JSON.stringify(r)}`);
        }
        for (const read of [`head -c 9 ${link}`, `python3 /tmp/open.py ${link} r`]) {
          if (path === '/dev/ptmx' || path === '/dev/full') continue;
          const script = `timeout 9 ${read} < /dev/null 2> /dev/null > /tmp/seen-$$; cat /tmp/seen-$$`;
          const r = await kernel.run(['bash', '-c', script], as);
          if (r.stdout !== '') lost.push(`${read} read ${JSON.stringify(r.stdout)}`);
        }
      }
      assert.deepEqual(lost, []);
      for (const path of HIDDEN)
        assert.equal(new TextDecoder().decode(await kernel.readFile(path)), 'old\n', path);
    });
