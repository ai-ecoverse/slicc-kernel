import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import wabtInit from 'wabt';
import { createNodeKernel } from '../../dist/node.js';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);

async function install(kernel, name) {
  const base = new URL(`${name}/`, modules);
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(
      `/node_modules/@ai-ecoverse/${name}/${relative(fileURLToPath(base), file)}`,
      await readFile(file)
    );
  }
}

const say = (text) => `(module
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (memory (export "memory") 1)
  (data (i32.const 32) "${text}\\n")
  (func (export "_start")
    (i32.store (i32.const 0) (i32.const 32))
    (i32.store (i32.const 4) (i32.const ${text.length + 1}))
    (drop (call $write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 8)))))`;

async function wasmOf(wabt, text) {
  const mod = wabt.parseWat(`${text}.wat`, say(text));
  const bytes = new Uint8Array(mod.toBinary({}).buffer);
  mod.destroy();
  return bytes;
}

async function kernelWith(t, variants, options = { users: 'off' }) {
  const kernel = await createNodeKernel(options);
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
  const wabt = await wabtInit();
  await kernel.writeFile(
    '/node_modules/pick/package.json',
    JSON.stringify({
      name: 'pick',
      slicc: {
        abi: 'wasi',
        commands: {
          pick: { wasm: 'bin/plain.wasm', variants },
          pick3: { wasm: 'bin/plain.wasm', variants },
        },
      },
    })
  );
  await kernel.writeFile('/node_modules/pick/bin/plain.wasm', await wasmOf(wabt, 'plain'));
  await kernel.writeFile('/node_modules/pick/bin/fork.wasm', await wasmOf(wabt, 'fork'));
  await kernel.writeFile('/node_modules/pick/bin/both.wasm', await wasmOf(wabt, 'both'));
  const run = async (argv, env = {}) => {
    const r = await kernel.run(argv, { cwd: '/', env: { PATH: '/usr/bin:/bin', ...env } });
    assert.equal(r.stderr, '');
    return r.stdout;
  };
  return { kernel, run };
}

const VARIANTS = [
  { env: { PYTHON_FORK: 'true', SECOND: 'yes' }, wasm: 'bin/both.wasm' },
  { env: { PYTHON_FORK: 'true' }, wasm: 'bin/fork.wasm' },
];

test("a command's variant is chosen by the new process's environment, first match first, else its wasm", async (t) => {
  const { run } = await kernelWith(t, VARIANTS);
  assert.equal(await run(['pick']), 'plain\n');
  assert.equal(await run(['pick'], { PYTHON_FORK: 'true' }), 'fork\n');
  assert.equal(await run(['pick'], { PYTHON_FORK: 'true', SECOND: 'yes' }), 'both\n');
  assert.equal(await run(['pick'], { PYTHON_FORK: 'TRUE' }), 'plain\n');
  assert.equal(await run(['pick'], { PYTHON_FORK: '1' }), 'plain\n');
});

test('bash picks the variant for `VAR=value cmd` and exec, and a child inherits the choice through its env', async (t) => {
  const { run } = await kernelWith(t, VARIANTS);
  assert.equal(
    await run(['bash', '-c', 'pick; PYTHON_FORK=true pick; pick']),
    'plain\nfork\nplain\n'
  );
  assert.equal(await run(['bash', '-c', 'PYTHON_FORK=true exec pick']), 'fork\n');
  assert.equal(
    await run(['bash', '-c', 'pick; bash -c pick'], { PYTHON_FORK: 'true' }),
    'fork\nfork\n'
  );
  assert.equal(
    await run(['bash', '-c', 'unset PYTHON_FORK; pick'], { PYTHON_FORK: 'true' }),
    'plain\n'
  );
  assert.equal(
    await run(['bash', '-c', 'cat /usr/bin/pick | wc -c']),
    `${await run(['bash', '-c', 'cat /node_modules/pick/bin/plain.wasm | wc -c'])}`
  );
});

test('the entry path, a symlink to it and a second command of the package choose the same way', async (t) => {
  const { run } = await kernelWith(t, VARIANTS);
  assert.equal(
    await run(['bash', '-c', '/usr/bin/pick; PYTHON_FORK=true /usr/bin/pick']),
    'plain\nfork\n'
  );
  assert.equal(
    await run([
      'bash',
      '-c',
      'mkdir -p /tmp/venv/bin && ln -s /usr/bin/pick /tmp/venv/bin/python && /tmp/venv/bin/python; PYTHON_FORK=true /tmp/venv/bin/python; PYTHON_FORK=true exec /tmp/venv/bin/python',
    ]),
    'plain\nfork\nfork\n'
  );
  assert.equal(await run(['pick3']), 'plain\n');
  assert.equal(
    await run(['bash', '-c', 'PYTHON_FORK=true pick3; PYTHON_FORK=true /usr/bin/pick3']),
    'fork\nfork\n'
  );
});

test('a malformed variants block is ignored with one warning per command, and the command runs its wasm', async (t) => {
  const warned = [];
  const warn = console.warn;
  console.warn = (...args) => warned.push(args.join(' '));
  t.after(() => {
    console.warn = warn;
  });
  for (const variants of [
    { env: { PYTHON_FORK: 'true' }, wasm: 'bin/fork.wasm' },
    [{ env: { PYTHON_FORK: true }, wasm: 'bin/fork.wasm' }],
    [
      { env: { PYTHON_FORK: 'true' }, wasm: 'bin/fork.wasm' },
      { env: { SECOND: 'yes' }, wasm: '../x.wasm' },
    ],
  ]) {
    warned.length = 0;
    const { run } = await kernelWith(t, variants);
    assert.equal(await run(['pick'], { PYTHON_FORK: 'true' }), 'plain\n');
    assert.equal(await run(['pick'], { PYTHON_FORK: 'true' }), 'plain\n');
    assert.equal(
      warned.filter((w) => w.includes('malformed "variants"')).length,
      2,
      warned.join('\n')
    );
  }
});

test("under enforce, sudo's environment reset drops the caller's variable, so the default runs, and sudo env sets it for the variant", async (t) => {
  const { kernel } = await kernelWith(t, VARIANTS, { users: 'enforce', approve: () => 'once' });
  await kernel.users.add({ name: 'cone', groups: ['sudo'] });
  const root = (script) => kernel.run(['bash', '-c', script], { cwd: '/' });
  await root(
    "printf 'NOPASSWD cone Cmnd *\\n' > /etc/sudoers.d/cone && chmod 440 /etc/sudoers.d/cone"
  );
  const cone = (script) =>
    kernel.run(['bash', '-c', script], { cwd: '/', user: 'cone', env: { PATH: '/usr/bin:/bin' } });
  assert.deepEqual(await cone('PYTHON_FORK=true pick; PYTHON_FORK=true sudo pick'), {
    status: 0,
    stdout: 'fork\nplain\n',
    stderr: '',
  });
  assert.deepEqual(await root('PYTHON_FORK=true sudo pick; sudo env PYTHON_FORK=true pick'), {
    status: 0,
    stdout: 'plain\nfork\n',
    stderr: '',
  });
});

async function sealedKernel(t, onUntrusted = () => {}) {
  const consumed = [];
  let tickets = 0;
  const sealed = async (req) => {
    if (req.op === 'materialize') return { v: 1, ticket: String(++tickets).padStart(32, '0') };
    if (req.op !== 'materializeConsume') return { v: 1, error: { code: 'EINVAL' } };
    consumed.push(req.trusted);
    if (!req.trusted) {
      await onUntrusted();
      return { v: 1, error: { code: 'EACCES' } };
    }
    return { values: { TOKEN: 'sekrit' }, placeholders: { TOKEN: 'ph' } };
  };
  const { kernel } = await kernelWith(t, VARIANTS, { users: 'enforce', sealed });
  await kernel.users.add({ name: 'cone' });
  const ticketed = (vars, path = '/usr/bin/pick') => {
    const request = JSON.stringify({
      v: 1,
      op: 'materialize',
      argv: [path],
      path,
      cwd: '/',
      names: ['TOKEN'],
    });
    return kernel.run(
      [
        'bash',
        '-c',
        [
          'exec 3<>/dev/sealed',
          'printf %s "$REQ" >&3',
          'read -r reply <&3',
          `t=\${reply#*'"ticket":"'}`,
          `t=\${t%%'"'*}`,
          'exec 3>&-',
          `TOKEN=ph ${vars} SLICC_SEALED_TICKET=$t ${path}`,
        ].join('\n'),
      ],
      { cwd: '/', user: 'cone', env: { PATH: '/usr/bin:/bin', REQ: request } }
    );
  };
  return { kernel, ticketed, consumed };
}

test('a sealed exec is trusted only when every variant its environment can pick is root-only, so a user-writable variant gets no sealed values', async (t) => {
  const { kernel, ticketed, consumed } = await sealedKernel(t);
  const rooted = await ticketed('PYTHON_FORK=true');
  assert.deepEqual([rooted.status, rooted.stdout], [0, 'fork\n'], rooted.stderr);
  await kernel.chmod('/node_modules/pick/bin/fork.wasm', 0o666);
  for (const vars of ['PYTHON_FORK=true', 'PYTHON_FORK=false']) {
    const r = await ticketed(vars);
    assert.equal(r.stdout, '', vars);
    assert.match(r.stderr, /Permission denied/, vars);
  }
  assert.deepEqual(consumed, [true, false, false]);
});

test('sealed exec trusts a package through root-owned links but refuses a variant route in a writable directory before loading it', async (t) => {
  const bin = '/opt/store/pick/bin';
  const route = '/home/cone/fork.wasm';
  const replacement = '/home/cone/other.wasm';
  let changed;
  const { kernel, ticketed, consumed } = await sealedKernel(t, async () => {
    changed = await kernel.run(['ln', '-sfn', replacement, route], { user: 'cone' });
  });
  const setup = async (script) => {
    const r = await kernel.run(['bash', '-c', script], { cwd: '/' });
    assert.equal(r.status, 0, r.stderr);
  };
  await setup(
    'mkdir -p /opt/store && mv /node_modules/pick /opt/store/pick && ln -s /opt/store/pick /node_modules/pick'
  );
  const rooted = await ticketed('PYTHON_FORK=true');
  assert.deepEqual([rooted.status, rooted.stdout], [0, 'fork\n'], rooted.stderr);
  await setup(
    `mv ${bin}/fork.wasm /opt/store/fork.wasm && ln -s /opt/store/fork.wasm ${route} && ln -s ${route} ${bin}/fork.wasm && cp ${bin}/both.wasm ${replacement} && chown cone ${replacement}`
  );
  const refused = await ticketed('PYTHON_FORK=true');
  assert.deepEqual(consumed, [true, false]);
  assert.equal(changed?.status, 0, changed?.stderr);
  assert.equal((await kernel.run(['readlink', route])).stdout.trim(), replacement);
  assert.equal(refused.status, 126, refused.stderr);
  assert.equal(refused.stdout, '');
  assert.match(refused.stderr, /Permission denied/);
});

test('sealed exec checks the route named by the exec even when ticket matching resolves it to a catalog entry', async (t) => {
  const { kernel, ticketed, consumed } = await sealedKernel(t);
  const alias = '/home/cone/pick';
  const link = await kernel.run(['ln', '-s', '/usr/bin/pick', alias], { user: 'cone' });
  assert.equal(link.status, 0, link.stderr);
  const setup = await kernel.run(
    ['bash', '-c', 'mkdir -p a/b/c usr/bin && ln -s a/b/c x && ln -s /usr/bin/pick usr/bin/pick'],
    { cwd: '/home/cone', user: 'cone' }
  );
  assert.equal(setup.status, 0, setup.stderr);
  for (const asked of [alias, '/home/cone/x/../../../usr/bin/pick']) {
    const refused = await ticketed('', asked);
    assert.equal(refused.status, 126, refused.stderr);
    assert.equal(refused.stdout, '');
  }
  assert.deepEqual(consumed, [false, false]);
});

test('a sealed script trusts its root-held physical interpreter even when there is no file at the lexical path', async (t) => {
  const { kernel, ticketed, consumed } = await sealedKernel(t);
  const dir = '/opt/rooted';
  const made = await kernel.run(['mkdir', '-p', dir], { cwd: '/' });
  assert.equal(made.status, 0, made.stderr);
  await kernel.mount({ type: 'tmpfs', source: 'tmpfs', target: dir });
  const script = `${dir}/script`;
  await kernel.writeFile(script, `#!${dir}/link/../x\n`, { mode: 0o755 });
  const setup = await kernel.run(
    [
      'bash',
      '-c',
      `cd ${dir} && mkdir -p a/b && ln -s a/b link && cp /node_modules/pick/bin/plain.wasm a/x && chmod 755 a/x`,
    ],
    { cwd: '/' }
  );
  assert.equal(setup.status, 0, setup.stderr);
  const trusted = await ticketed('', script);
  assert.deepEqual(trusted, { status: 0, stdout: 'plain\n', stderr: '' });
  await kernel.chmod(`${dir}/a/b`, 0o777);
  const untrusted = await ticketed('', script);
  assert.equal(untrusted.status, 126, untrusted.stderr);
  assert.deepEqual(consumed, [true, false]);
});

async function sudoKernel(t, variants, answer) {
  const asked = [];
  const approve = (req) => {
    asked.push(req);
    return answer(req);
  };
  const { kernel } = await kernelWith(t, variants, { users: 'enforce', approve });
  await kernel.users.add({ name: 'cone', groups: ['sudo'] });
  const root = async (script) => {
    const r = await kernel.run(['bash', '-c', script], { cwd: '/' });
    assert.equal(r.status, 0, r.stderr);
  };
  await root(
    `printf 'Defaults env_keep += "PYTHON_FORK"\\n' > /etc/sudoers.d/keep && chmod 440 /etc/sudoers.d/keep`
  );
  const cone = (script) =>
    kernel.run(['bash', '-c', script], { cwd: '/', user: 'cone', env: { PATH: '/usr/bin:/bin' } });
  return { asked, root, cone };
}

test("sudo runs the variant the kept environment picks from a root-only package behind root's own links without listing it as user-writable", async (t) => {
  const { asked, root, cone } = await sudoKernel(t, VARIANTS, () => 'once');
  await root(
    'mkdir -p /opt/store && mv /node_modules/pick /opt/store/pick && ln -s /opt/store/pick /node_modules/pick'
  );
  assert.deepEqual(await cone('PYTHON_FORK=true sudo pick; sudo pick'), {
    status: 0,
    stdout: 'fork\nplain\n',
    stderr: '',
  });
  assert.equal(asked.length, 2);
  for (const req of asked) {
    assert.equal(Object.hasOwn(req, 'userWritable'), false);
    assert.equal(Object.hasOwn(req, 'routeSha256'), false);
  }
});

test('a swap of the default and variant links after the approval runs neither, and sudo refuses a variant behind a link the caller can repoint', async (t) => {
  const links = (plain, fork) =>
    `cd /node_modules/pick/bin && ln -sfn /opt/x/${plain}.wasm plain.wasm && ln -sfn /opt/x/${fork}.wasm fork.wasm`;
  const swap = { now: false };
  const { root, cone } = await sudoKernel(t, VARIANTS, async () => {
    if (swap.now) {
      const r = await cone(links('fork', 'plain'));
      assert.equal(r.status, 0, r.stderr);
    }
    return 'once';
  });
  await root(
    `mkdir -p /opt/x && mv /node_modules/pick/bin/plain.wasm /node_modules/pick/bin/fork.wasm /opt/x/ && ${links('plain', 'fork')} && chown cone .`
  );
  assert.deepEqual(await cone('sudo pick'), { status: 0, stdout: 'plain\n', stderr: '' });
  swap.now = true;
  const swapped = await cone('sudo pick');
  assert.equal(swapped.stdout, '');
  assert.match(swapped.stderr, /^sudo: \/opt\/x\/\w+\.wasm changed since it was approved\n$/);
  swap.now = false;
  assert.equal((await cone(links('plain', 'fork'))).status, 0);
  assert.deepEqual(await cone('PYTHON_FORK=true sudo pick'), {
    status: 1,
    stdout: '',
    stderr: 'sudo: /opt/x/fork.wasm changed since it was approved\n',
  });
});

test("an 'always' rule recorded while a command had no user-writable files doesn't run a variant that appears later where the caller can write", async (t) => {
  const variants = [{ env: { PYTHON_FORK: 'true' }, wasm: 'opt/fork.wasm' }];
  const { asked, root, cone } = await sudoKernel(t, variants, () => 'always');
  await root('mkdir /node_modules/pick/opt && chown cone /node_modules/pick/opt');
  assert.deepEqual(await cone('sudo pick'), { status: 0, stdout: 'plain\n', stderr: '' });
  assert.equal(Object.hasOwn(asked.at(-1), 'userWritable'), false);
  const n = asked.length;
  const made = await cone('cp /node_modules/pick/bin/fork.wasm /node_modules/pick/opt/fork.wasm');
  assert.equal(made.status, 0, made.stderr);
  assert.deepEqual(await cone('PYTHON_FORK=true sudo -n pick'), {
    status: 1,
    stdout: '',
    stderr: 'sudo: /node_modules/pick/opt/fork.wasm changed since it was approved\n',
  });
  assert.equal(asked.length, n);
});
