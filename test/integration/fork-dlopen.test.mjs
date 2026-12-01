import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';

const fixture = new URL('fixtures/dlfork/', import.meta.url);

async function install(kernel, base, at) {
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(`${at}/${relative(fileURLToPath(base), file)}`, await readFile(file));
  }
}

test('a forked WASIX child keeps the side modules its parent loaded, their data and function pointers, even when the file was replaced meanwhile (#337)', async (t) => {
  const kernel = await createNodeKernel();
  t.after(() => kernel.terminate());
  await install(kernel, fixture, '/node_modules/dlfork');
  await kernel.writeFile(
    '/usr/lib/libdlside.so',
    await readFile(new URL('lib/libdlside.so', fixture))
  );
  let checks = 0;
  setTestSyscallHook(({ op }) => {
    if (op === 'dl-allowed') checks++;
  });
  t.after(() => setTestSyscallHook(undefined));
  const expected = {
    status: 0,
    stdout:
      'parent: add=47 count=42 inits=1\nchild: add=48 count=42 bump=43 inits=1\nparent: child exit=7 count=42\n',
    stderr: '',
  };
  await kernel.writeFile('/tmp/libcopy.so', await readFile(new URL('lib/libdlside.so', fixture)));
  assert.deepEqual(
    await kernel.run(['dlfork', '/tmp/libcopy.so', 'replace'], { cwd: '/' }),
    expected
  );
  assert.deepEqual(await kernel.run(['dlfork'], { cwd: '/' }), {
    status: 0,
    stdout:
      'parent: add=47 count=42 inits=1\nchild: add=48 count=42 bump=43 inits=1\nparent: child exit=7 count=42\n',
    stderr: '',
  });
  assert.equal(checks, 0);
});

function needsFrom(name, dir) {
  const string = (s) => [s.length, ...Buffer.from(s)];
  const list = (kind, s) => [kind, s.length + 2, 1, ...string(s)];
  const section = [...string('dylink.0'), ...list(2, name), ...list(5, dir)];
  return Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, 0, section.length, ...section);
}

test('trusted sealed dlopen checks the selected library route without removing the library search path', async (t) => {
  const decisions = [];
  const ticket = '1'.repeat(32);
  const kernel = await createNodeKernel({
    users: 'enforce',
    sealed(req) {
      if (req.op === 'materialize') return { v: 1, ticket };
      assert.equal(req.op, 'materializeConsume');
      decisions.push(req.trusted);
      return { values: {}, placeholders: {} };
    },
  });
  t.after(() => kernel.terminate());
  await install(kernel, fixture, '/node_modules/dlfork');
  for (const name of ['wasm-bash', 'wasm-coreutils']) {
    const pkg = `node_modules/@ai-ecoverse/${name}`;
    await install(kernel, new URL(`../../${pkg}/`, import.meta.url), `/${pkg}`);
  }
  await kernel.users.add({ name: 'cone' });
  const cwd = '/home/cone';
  const path = '/usr/bin/dlfork';
  const bytes = await readFile(new URL('lib/libdlside.so', fixture));
  await kernel.writeFile('/lib/m.so', bytes);
  await kernel.writeFile('/opt/libs/only.so', bytes);
  await kernel.writeFile('/opt/libs/needs.so', needsFrom('m.so', '.'));
  const linked = await kernel.run(['ln', '-s', '/lib/m.so', '/opt/libs/root-link.so']);
  assert.equal(linked.status, 0, linked.stderr);
  const setup = await kernel.run(
    ['bash', '-c', 'printf fixture > m.so && ln -s /lib/m.so alias.so'],
    { cwd, user: 'cone' }
  );
  assert.equal(setup.status, 0, setup.stderr);
  const run = (library, search) =>
    kernel.run(
      [
        'bash',
        '-c',
        [
          'exec 3<>/dev/sealed',
          'printf %s "$REQ" >&3',
          'read -r reply <&3',
          'exec 3>&-',
          `SLICC_SEALED_TICKET=${ticket} exec ${path} "$LIB"`,
        ].join('\n'),
      ],
      {
        cwd,
        user: 'cone',
        env: {
          ...(search === undefined ? {} : { LD_LIBRARY_PATH: search }),
          LIB: library,
          REQ: JSON.stringify({
            v: 1,
            op: 'materialize',
            path,
            argv: [path, library],
            cwd,
            names: [],
          }),
        },
      }
    );
  for (const [name, search, refused = name] of [
    ['m.so', '.'],
    ['m.so', ':/lib'],
    ['./alias.so', '/lib'],
    ['/home/cone/../../lib/m.so'],
    ['/opt/libs/needs.so', undefined, 'm.so'],
  ]) {
    const result = await run(name, search);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(
      result.stdout,
      `dlopen: ${refused}: cannot open shared object file: Permission denied\n`
    );
  }
  for (const [name, search] of [
    ['m.so', '/lib'],
    ['only.so', '.:/opt/libs'],
    ['/opt/libs/root-link.so'],
  ]) {
    const result = await run(name, search);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /parent: child exit=7 count=42/);
  }
  assert.deepEqual(decisions, Array(8).fill(true));
});
