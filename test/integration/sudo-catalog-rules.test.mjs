import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { attachKernel, createNodeKernel } from '../../dist/node.js';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { Sudo } from '../../src/sudo.ts';

const cwd = '/home/cone';
const as = { user: 'cone', cwd };
const emit =
  'export default async function main(ctx) { await ctx.write(1, ctx.env.LABEL + "\\n"); }';
const manifest = (label, replaces = []) =>
  JSON.stringify({
    name: label,
    slicc: {
      replaces,
      commands: { pick: { abi: 'js', module: 'show.mjs', env: { LABEL: label } } },
    },
  });

async function boot(t, reply, options = {}) {
  const asked = [];
  const kernel = await createNodeKernel({
    ...options,
    users: 'enforce',
    approve(req) {
      asked.push(req);
      return reply(req);
    },
  });
  t.after(() => kernel.terminate());
  const base = 'node_modules/@ai-ecoverse/wasm-coreutils';
  for (const f of ['package.json', 'bin/coreutils', 'bin/coreutils.wasm'])
    await kernel.writeFile(
      `/${base}/${f}`,
      await readFile(new URL(`../../${base}/${f}`, import.meta.url))
    );
  await kernel.users.add({ name: 'cone', groups: ['sudo'] });
  await kernel.writeFile('/etc/sudoers.d/self', 'cone (cone) Cmnd *\n', { mode: 0o440 });
  const run = (...args) => kernel.run(['sudo', '-u', 'cone', ...args], as);
  return { kernel, asked, run };
}

test('unrelated writable manifests do not change an always rule or its recordability; a new replacing provider is reported and refused noninteractively', async (t) => {
  let answer = 'always';
  const { kernel, asked, run } = await boot(t, () => answer);
  const source = '/node_modules/original/package.json';
  const neighbor = '/node_modules/z-neighbor/package.json';
  const odd = '/node_modules/a\nb/package.json';
  await kernel.writeFile(source, manifest('original'));
  await kernel.writeFile('/node_modules/original/show.mjs', emit);
  await kernel.writeFile(neighbor, '{}', { mode: 0o666 });
  await kernel.writeFile(odd, '{}', { mode: 0o666 });
  assert.deepEqual(await run('pick'), { status: 0, stdout: 'original\n', stderr: '' });
  assert.equal(asked.at(-1).always, true);
  assert.equal(asked.at(-1).userWritable, undefined);
  await kernel.writeFile(neighbor, JSON.stringify({ name: 'unrelated', version: '2' }));
  assert.deepEqual(await run('-n', 'pick'), { status: 0, stdout: 'original\n', stderr: '' });
  await kernel.writeFile('/node_modules/z-neighbor/show.mjs', emit);
  await kernel.writeFile(neighbor, manifest('replacement', ['original']));
  assert.equal((await run('-n', 'pick')).stderr, 'sudo: a password is required\n');
  answer = 'deny';
  assert.equal((await run('pick')).status, 1);
  assert.deepEqual(asked.at(-1).changedManifests, [neighbor]);
  assert.deepEqual(
    asked.at(-1).userWritable.map((f) => f.path),
    [neighbor]
  );
  await kernel.writeFile(neighbor, '{}');
  assert.equal((await run('-n', 'pick')).stdout, 'original\n');
});

test('a recorded empty binding survives a root-held package upgrade; an in-flight approval and its replay still bind the original chain', async (t) => {
  let answer = () => 'always';
  const { kernel, asked, run } = await boot(t, () => answer());
  const dir = '/node_modules/provider';
  const update = (label) => kernel.writeFile(`${dir}/package.json`, manifest(label));
  await update('first');
  await kernel.writeFile(`${dir}/show.mjs`, emit);
  assert.deepEqual(await run('pick'), { status: 0, stdout: 'first\n', stderr: '' });
  assert.equal(asked[0].userWritable, undefined);
  assert.match(asked[0].chainSha256, /^[a-f0-9]{64}$/);
  await update('second');
  assert.deepEqual(await run('-n', 'pick'), { status: 0, stdout: 'second\n', stderr: '' });
  assert.equal(asked.length, 1);
  await assert.rejects(kernel.sudoRun(asked[0]), {
    code: 'EPERM',
    message: 'sudo: pick changed since it was requested',
  });
  answer = async () => {
    await update('third');
    return 'once';
  };
  assert.deepEqual(await run('pick', 'other'), {
    status: 1,
    stdout: '',
    stderr: 'sudo: pick changed since it was approved\n',
  });
  assert.deepEqual(await run('-n', 'pick'), { status: 0, stdout: 'third\n', stderr: '' });
  await kernel.chmod(`${dir}/package.json`, 0o666);
  assert.equal((await run('-n', 'pick')).stderr, 'sudo: a password is required\n');
});

test('an unrelated edit preserves an existing admin digest rule, but a changed provider is identified on the next request', async (t) => {
  const { kernel, asked, run } = await boot(t, () => 'deny');
  const file = '/node_modules/provider/package.json';
  const contents = manifest('provider');
  await kernel.writeFile(file, contents, { mode: 0o666 });
  await kernel.writeFile('/node_modules/provider/show.mjs', emit);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(contents));
  await kernel.writeFile(
    '/etc/sudoers.d/narrow',
    `NOPASSWD cone (cone) Sha256 ${file}=${Buffer.from(digest).toString('hex')} Cmnd /usr/bin/pick\n`,
    { mode: 0o440 }
  );
  await kernel.writeFile('/node_modules/neighbor/package.json', '{}', { mode: 0o666 });
  assert.deepEqual(await run('-n', 'pick'), { status: 0, stdout: 'provider\n', stderr: '' });
  await kernel.writeFile(file, manifest('updated'));
  assert.equal((await run('pick')).status, 1);
  assert.deepEqual(asked.at(-1).changedManifests, [file]);
});

test('manifest literal defaults pass verbatim while unmarked package paths keep their meaning', async (t) => {
  const { kernel, run } = await boot(t, () => 'once', { timeZone: 'UTC' });
  const dir = '/node_modules/literal-env';
  const value = 'https://example.invalid/${package}/${cwd}/${UNSET}';
  await kernel.writeFile(
    `${dir}/package.json`,
    JSON.stringify({
      slicc: {
        env: { ADDRESS: { literal: value }, OMIT: { literal: 'from/package' }, APP_ZONE: 'shared' },
        commands: {
          pick: {
            abi: 'js',
            module: 'print.mjs',
            env: {
              APP_ZONE: { literal: 'Europe/Berlin' },
              TZ: { literal: 'America/New_York' },
              OMIT: null,
              RAW: { literal: '' },
              PLAIN: 'data/missing',
              PRESENT: 'Europe/Berlin',
            },
          },
        },
      },
    })
  );
  await kernel.writeFile(`${dir}/Europe/Berlin`, 'data');
  await kernel.writeFile(
    `${dir}/print.mjs`,
    'export default async ctx => { const {ADDRESS, APP_ZONE, OMIT, RAW, PLAIN, PRESENT, TZ} = ctx.env; await ctx.write(1, JSON.stringify([ADDRESS, APP_ZONE, OMIT, RAW, PLAIN, PRESENT, TZ])); }'
  );
  const expected = [
    value,
    'Europe/Berlin',
    null,
    '',
    'data/missing',
    `${dir}/Europe/Berlin`,
    'UTC',
  ];
  const plain = await kernel.run(['pick'], { ...as, env: { OMIT: 'inherited' } });
  assert.equal(plain.status, 0, plain.stderr);
  assert.deepEqual(JSON.parse(plain.stdout), expected);
  const overridden = await kernel.run(['pick'], { ...as, env: { APP_ZONE: 'UTC' } });
  assert.equal(JSON.parse(overridden.stdout)[1], 'UTC');
  const sudo = await run('pick');
  assert.equal(sudo.status, 0, sudo.stderr);
  expected[4] = `${dir}/data/missing`;
  assert.deepEqual(JSON.parse(sudo.stdout), expected);
});

test('malformed env defaults keep their name and do not use a package or bin fallback', async (t) => {
  const root = '/opt/catalog';
  const { kernel, run } = await boot(t, () => 'once', { commands: { append: [root] } });
  const dir = root + '/env-schema';
  const cmd = (env) => ({ abi: 'js', module: 'print.mjs', env });
  const install = (shared, local) =>
    kernel.writeFile(
      dir + '/package.json',
      JSON.stringify({
        bin: { broken: 'fallback', bincontrol: 'fallback' },
        slicc: {
          env: { SHARED: shared },
          commands: {
            broken: cmd(local),
            sibling: cmd({ SHARED: { literal: 'sibling' } }),
            removed: cmd({ SHARED: null }),
          },
        },
      })
    );
  await kernel.writeFile(
    dir + '/print.mjs',
    'export default async ctx=>{await ctx.write(1,ctx.env.SHARED ?? "unset")}'
  );
  await kernel.writeFile(dir + '/fallback', '#!/usr/bin/true\n', { mode: 0o755 });
  const reason = {
    status: 126,
    stdout: '',
    stderr: 'broken: ' + dir + ': malformed environment default for SHARED\n',
  };
  for (const bad of [
    { literal: 1 },
    { literal: null },
    { literal: 'bad', unexpected: 'extra' },
    9,
    [],
  ]) {
    await install('package-value', { SHARED: bad });
    assert.equal((await kernel.run(['bincontrol'], as)).status, 0);
    assert.deepEqual(await kernel.run(['broken'], as), reason);
    assert.deepEqual(await run('broken'), reason);
    assert.equal((await kernel.run(['sibling'], as)).stdout, 'sibling');
  }
  await install({ literal: null }, {});
  assert.deepEqual(await kernel.run(['broken'], as), reason);
  assert.equal((await kernel.run(['sibling'], as)).stdout, 'sibling');
  assert.equal((await kernel.run(['removed'], as)).stdout, 'unset');
});

test('a replacing provider with malformed defaults still claims the command, and warns once per manifest', async (t) => {
  const { kernel, run } = await boot(t, () => 'once');
  const warnings = [];
  t.mock.method(console, 'warn', (w) => warnings.push(w));
  await kernel.writeFile('/node_modules/base/package.json', manifest('base'));
  await kernel.writeFile('/node_modules/base/show.mjs', emit);
  assert.equal((await kernel.run(['pick'], as)).stdout, 'base\n');
  const dir = '/node_modules/variant';
  await kernel.writeFile(
    dir + '/package.json',
    JSON.stringify({
      slicc: {
        replaces: ['base'],
        commands: {
          pick: { abi: 'js', module: 'pick', env: { BAD: { literal: 1 } } },
          another: { abi: 'js', module: 'another', env: { OTHER: { literal: null } } },
        },
      },
    })
  );
  for (const name of ['pick', 'another']) await kernel.writeFile(dir + '/' + name, emit);
  for (const [name, key] of [
    ['pick', 'BAD'],
    ['another', 'OTHER'],
  ]) {
    const expected = {
      status: 126,
      stdout: '',
      stderr: name + ': ' + dir + ': malformed environment default for ' + key + '\n',
    };
    assert.deepEqual(await kernel.run([name], as), expected);
    assert.deepEqual(await run(name), expected);
  }
  assert.equal(warnings.filter((w) => w.includes(dir)).length, 1, warnings.join('\n'));
});

test('non-object catalog environments and invalid keys at either level refuse the command', async (t) => {
  const { kernel } = await boot(t, () => 'once');
  const dir = '/node_modules/bad-map';
  await kernel.writeFile(
    dir + '/print',
    'export default async ctx=>{await ctx.write(1,ctx.env.OK ?? "ran")}'
  );
  for (const raw of ['x', [], 5, null, { 'BAD-KEY': 'unprinted-value' }]) {
    for (const shared of [false, true]) {
      await kernel.writeFile(
        dir + '/package.json',
        JSON.stringify({
          slicc: {
            env: shared ? raw : { OK: 'shared' },
            commands: { pick: { abi: 'js', module: 'print', env: shared ? {} : raw } },
          },
        })
      );
      const result = await kernel.run(['pick'], as);
      assert.equal(result.status, 126);
      assert.equal(result.stdout, '');
      assert.match(
        result.stderr,
        typeof raw === 'object' && raw !== null && !Array.isArray(raw)
          ? /invalid environment key.*BAD-KEY/
          : /env must be an object/
      );
      assert.doesNotMatch(result.stderr, /unprinted-value/);
    }
  }
});

test('switching a catalog default between literal and path requires fresh timestamps and chain pins in either direction', async (t) => {
  const { kernel, asked, run } = await boot(t, () => ({ answer: 'once', timestamp: true }));
  const dir = '/node_modules/form-flip';
  const file = dir + '/package.json';
  const value = 'data/marker';
  const install = (key, form) =>
    kernel.writeFile(
      file,
      JSON.stringify({
        slicc: { commands: { [key]: { abi: 'js', module: 'show.mjs', env: { LABEL: form } } } },
      })
    );
  const literal = { literal: value };
  const policy = '/etc/sudoers.d/self';
  const grant = 'cone (cone) Cmnd *\n';
  await kernel.writeFile(dir + '/show.mjs', emit);
  await kernel.writeFile('/etc/sudoers.d/time', 'Defaults timestamp_type=global\n', {
    mode: 0o440,
  });
  const output = (form) => (typeof form === 'string' ? dir + '/' : '') + value + '\n';
  for (const [initial, next] of [
    [literal, value],
    [value, literal],
  ]) {
    await kernel.writeFile(policy, grant, { mode: 0o440 });
    await run('-K');
    await install('stamp', initial);
    await kernel.chmod(file, 0o666);
    assert.equal((await run('stamp')).stdout, output(initial));
    const first = asked.at(-1);
    assert.equal((await run('-n', 'stamp')).stdout, output(initial));
    await install('stamp', next);
    assert.deepEqual(await run('-n', 'stamp'), {
      status: 1,
      stdout: '',
      stderr: 'sudo: a password is required\n',
    });
    assert.equal((await run('stamp')).stdout, output(next));
    assert.notEqual(first.userWritable[0].sha256, asked.at(-1).userWritable[0].sha256);
    await run('-K');
    await install('pinned', initial);
    await kernel.chmod(file, 0o644);
    assert.equal((await run('pinned')).stdout, output(initial));
    const pin = asked.at(-1);
    assert.equal(pin.userWritable, undefined);
    assert.match(pin.chainSha256, /^[a-f0-9]{64}$/);
    await run('-K');
    await kernel.writeFile(
      policy,
      'NOPASSWD cone (cone) ChainSha256 ' + pin.chainSha256 + ' Sha256 none Cmnd /usr/bin/pinned\n',
      { mode: 0o440 }
    );
    assert.equal((await run('-n', 'pinned')).stdout, output(initial));
    await install('pinned', next);
    assert.deepEqual(await run('-n', 'pinned'), {
      status: 1,
      stdout: '',
      stderr: 'sudo: cone is not allowed to run pinned as cone\n',
    });
  }
  assert.equal(asked.length, 6);
});

test('a validation timestamp does not cover a root package’s literal PYTHONPATH', async (t) => {
  const { kernel, asked } = await boot(t, () => ({ answer: 'once', timestamp: true }));
  await kernel.users.add({ name: 'alice', groups: ['sudo'] });
  const dir = '/node_modules/literal-search';
  await kernel.writeFile(
    `${dir}/package.json`,
    JSON.stringify({
      slicc: {
        commands: {
          pick: { abi: 'js', module: 'show.mjs', env: { PYTHONPATH: { literal: 'lib/py' } } },
          scalar: { abi: 'js', module: 'show.mjs', env: { LABEL: { literal: 'lib/py' } } },
        },
      },
    })
  );
  await kernel.writeFile(
    `${dir}/show.mjs`,
    'export default async ctx => { await ctx.write(1, ctx.env.LABEL ?? ctx.env.PYTHONPATH); }'
  );
  await kernel.writeFile(
    '/etc/sudoers.d/alice',
    'Defaults timestamp_type=global\nalice (root) Cmnd /usr/bin/pick\nalice (root) Cmnd /usr/bin/scalar\n',
    { mode: 0o440 }
  );
  const alice = { user: 'alice', cwd: '/home/alice' };
  const sudo = (...args) => kernel.run(['sudo', ...args], alice);
  const verbatim = { status: 0, stdout: 'lib/py', stderr: '' };
  assert.deepEqual(await kernel.run(['pick'], alice), verbatim);
  assert.equal((await sudo('-v')).status, 0);
  assert.deepEqual(await sudo('-n', 'scalar'), verbatim);
  assert.deepEqual(await sudo('-n', 'pick'), {
    status: 1,
    stdout: '',
    stderr: 'sudo: a password is required\n',
  });
  assert.equal(asked.length, 1);
  assert.deepEqual(await sudo('pick'), verbatim);
  assert.deepEqual(asked[1].writableSearchPaths, []);
  assert.equal(asked[1].timestamp, undefined);
  assert.equal((await sudo('-n', 'pick')).stderr, 'sudo: a password is required\n');
});

test('a missing package-relative default stays inside the package under sudo, not relative to the caller', async (t) => {
  const { kernel, asked, run } = await boot(t, () => ({ answer: 'once', timestamp: true }));
  const dir = '/node_modules/env-default';
  await kernel.writeFile(`${dir}/package.json`, manifest('data/input'));
  await kernel.writeFile(`${dir}/show.mjs`, emit);
  await kernel.writeFile(`${cwd}/data/input`, 'caller data');
  await kernel.writeFile('/etc/sudoers.d/time', 'Defaults timestamp_type=global\n', {
    mode: 0o440,
  });
  const expected = { status: 0, stdout: `${dir}/data/input\n`, stderr: '' };
  assert.deepEqual(await kernel.run(['pick'], as), { ...expected, stdout: 'data/input\n' });
  assert.equal((await run('-v')).status, 0);
  assert.deepEqual(await run('-n', 'pick'), expected);
  assert.equal((await run('-K')).status, 0);
  await kernel.writeFile('/etc/sudoers.d/self', 'NOPASSWD cone (cone) Cmnd /usr/bin/pick\n', {
    mode: 0o440,
  });
  assert.deepEqual(await run('-n', 'pick'), expected);
  await kernel.writeFile(`${dir}/package.json`, manifest('${HOME}/.cache/example'));
  assert.deepEqual(await run('-n', 'pick'), {
    status: 1,
    stdout: '',
    stderr: 'sudo: cone is not allowed to run pick as cone\n',
  });
  assert.equal(asked.length, 1);
  await kernel.writeFile('/etc/sudoers.d/self', 'cone (cone) Cmnd /usr/bin/pick\n', {
    mode: 0o440,
  });
  assert.deepEqual(await run('pick'), { ...expected, stdout: '/home/cone/.cache/example\n' });
  assert.deepEqual(asked[1].writableEnvFacts, [
    { path: '/home/cone/.cache/example', kind: 'missing', sha256: null },
  ]);
});

async function envProbe(t, env) {
  const box = await boot(t, () => ({ answer: 'once', timestamp: true }));
  const { kernel } = box;
  const dir = '/node_modules/env-probe';
  await kernel.writeFile(
    `${dir}/package.json`,
    JSON.stringify({
      slicc: {
        commands: {
          pick: { abi: 'js', module: 'print.mjs', env },
          parent: { abi: 'js', module: 'parent.mjs' },
        },
      },
    })
  );
  await kernel.writeFile(
    `${dir}/print.mjs`,
    'export default async ctx => { await ctx.write(1, ctx.env.PYTHONPATH); }'
  );
  await kernel.writeFile(
    `${dir}/parent.mjs`,
    `export default async ctx => {
    const child = await ctx.spawn({argv: ['pick'], stdout: 'inherit', stderr: 'inherit'});
    return (await ctx.wait(child.pid)).status;
  }`
  );
  await kernel.writeFile('/etc/sudoers.d/time', 'Defaults timestamp_type=global\n', {
    mode: 0o440,
  });
  return { ...box, dir };
}

test('sudo pnpm can use a timestamp or an empty binding with a root-owned sticky temp directory, but search paths cannot', async (t) => {
  const { kernel, run, asked } = await envProbe(t, {
    PYTHONPATH: '/tmp',
    PNPM_WASM_TMPDIR: '/tmp',
  });
  const pkg = 'node_modules/@ai-ecoverse/wasi-pnpm';
  for (const file of ['package.json', 'bin/pnpm.wasm', 'host/pnpm-host.mjs'])
    await kernel.writeFile(
      `/${pkg}/${file}`,
      await readFile(new URL(`../../${pkg}/${file}`, import.meta.url))
    );
  assert.equal((await run('-v')).status, 0);
  const pnpm = await run('-n', 'pnpm', '--version');
  assert.equal(pnpm.status, 0, pnpm.stderr);
  assert.match(pnpm.stdout, /^\d+\.\d+\.\d+/);
  assert.equal((await run('-n', 'pick')).stderr, 'sudo: a password is required\n');
  assert.equal((await run('-K')).status, 0);
  assert.equal((await run('-n', 'pnpm', '--version')).stderr, 'sudo: a password is required\n');
  await kernel.writeFile(
    '/etc/sudoers.d/self',
    'NOPASSWD cone (cone) Sha256 none Cmnd /usr/bin/pnpm --version\n',
    { mode: 0o440 }
  );
  assert.deepEqual(await run('-n', 'pnpm', '--version'), pnpm);
  assert.equal(asked.length, 1);
});

test('sudo bash descendants share one catalog scan until the catalog changes', async (t) => {
  const { kernel } = await boot(t, () => 'once');
  const bash = 'node_modules/@ai-ecoverse/wasm-bash';
  for (const file of ['package.json', 'bin/bash', 'bin/bash.wasm'])
    await kernel.writeFile(
      `/${bash}/${file}`,
      await readFile(new URL(`../../${bash}/${file}`, import.meta.url))
    );
  const pkg = '/node_modules/probe';
  await kernel.writeFile(`${pkg}/package.json`, manifest('before'));
  await kernel.writeFile(`${pkg}/show.mjs`, emit);
  const modules = await kernel.root.getDirectoryHandle('node_modules');
  const handle = await (await modules.getDirectoryHandle('probe')).getFileHandle('package.json');
  let scans = 0;
  const get = handle.getFile.bind(handle);
  handle.getFile = async () => {
    const file = await get();
    const read = file.arrayBuffer.bind(file);
    file.arrayBuffer = async () => {
      scans++;
      return read();
    };
    return file;
  };
  const exec = async (n) => {
    scans = 0;
    const r = await kernel.run(
      ['sudo', '-u', 'cone', 'bash', '-c', `for ((i=0; i<${n}; i++)); do pick; done`],
      as
    );
    assert.deepEqual(r, { status: 0, stdout: 'before\n'.repeat(n), stderr: '' });
    return scans;
  };
  const setup = await exec(0);
  assert.equal((await exec(8)) - setup, 1);
  await kernel.chmod(`${pkg}/package.json`, 0o666);
  const update = `pick; printf '%s' '${manifest('after')}' > ${pkg}/package.json; pick`;
  const changed = await kernel.run(['sudo', '-u', 'cone', 'bash', '-c', update], as);
  assert.deepEqual(changed, { status: 0, stdout: 'before\nafter\n', stderr: '' });
});

test('catalog declarations anchor every entry using the declared separator, even in sudo descendants', async (t) => {
  const { kernel, run, dir } = await envProbe(t, {
    LUA_PATH: { list: 'lib;${TERM}/mods;;/opt/last', separator: ';' },
    TCLLIBPATH: { list: 'one two', separator: ' ' },
    OTHER: { list: 'a:b', separator: ':' },
  });
  await kernel.writeFile(
    `${dir}/print.mjs`,
    'export default async ctx => { await ctx.write(1, JSON.stringify([ctx.env.LUA_PATH, ctx.env.TCLLIBPATH, ctx.env.OTHER])); }'
  );
  const expected = JSON.stringify([
    `${dir}/lib;${dir}/xterm/mods;${dir};/opt/last`,
    `${dir}/one ${dir}/two`,
    `${dir}/a:${dir}/b`,
  ]);
  assert.equal((await kernel.run(['pick'], { ...as, env: { TERM: 'xterm' } })).stdout, expected);
  for (const name of ['pick', 'parent']) {
    const result = await kernel.run(['sudo', '-u', 'cone', name], {
      ...as,
      env: { TERM: 'xterm' },
    });
    assert.deepEqual(result, { status: 0, stdout: expected, stderr: '' });
  }
  assert.equal((await run('-l')).status, 0);
});

test('ambiguous runtime lists need a declaration before sudo approval; unknown scalar paths stay single', async (t) => {
  const { kernel, dir, asked, run } = await envProbe(t, {});
  const defaults = (env) =>
    kernel.writeFile(
      `${dir}/package.json`,
      JSON.stringify({ slicc: { commands: { pick: { abi: 'js', module: 'print.mjs', env } } } })
    );
  await kernel.writeFile(
    `${dir}/print.mjs`,
    'export default async ctx=>{await ctx.write(1,ctx.env.RESOURCE ?? "ok")}'
  );
  for (const [key, value] of Object.entries({
    LUA_PATH: 'one;two',
    TCLLIBPATH: 'one two',
    ERL_LIBS: 'one:two',
    R_LIBS: 'one:two',
    KUBECONFIG: 'one:two',
    SSL_CERT_DIR: 'one:two',
    GIT_ALTERNATE_OBJECT_DIRECTORIES: 'one:two',
  })) {
    await defaults({ [key]: value });
    assert.deepEqual(await run('pick'), { status: 1, stdout: '', stderr: 'sudo: EACCES\n' }, key);
  }
  await kernel.writeFile('/etc/sudoers.d/lists', 'Defaults env_keep += "LIST_VALUE"\n', {
    mode: 0o440,
  });
  await defaults({ ERL_LIBS: '${LIST_VALUE}' });
  assert.deepEqual(
    await kernel.run(['sudo', '-u', 'cone', 'pick'], { ...as, env: { LIST_VALUE: 'one:two' } }),
    { status: 1, stdout: '', stderr: 'sudo: EACCES\n' }
  );
  await defaults({ LUA_PATH: { list: 'one;two', separator: ':' } });
  assert.deepEqual(await run('pick'), { status: 1, stdout: '', stderr: 'sudo: EACCES\n' });
  assert.equal(asked.length, 0);
  await defaults({ RESOURCE: 'data/a:b' });
  assert.equal((await run('pick')).stdout, `${dir}/data/a:b`);
  await defaults({ RESOURCE: { list: 'lib', separator: '|' } });
  const malformed = await kernel.run(['pick'], as);
  assert.equal(malformed.status, 126);
  assert.match(malformed.stderr, /malformed catalog path list for RESOURCE/);
});

test('a direct run reports an invalid expanded catalog list as exit 126, without starting the command', async (t) => {
  for (const users of ['off', 'enforce']) {
    const kernel = await createNodeKernel({ users });
    t.after(() => kernel.terminate());
    const dir = '/node_modules/list-run';
    await kernel.writeFile(
      `${dir}/package.json`,
      JSON.stringify({
        slicc: {
          commands: {
            pick: {
              abi: 'js',
              module: 'show.mjs',
              env: { A: { list: 'lib;${ITEM}', separator: ';' } },
            },
          },
        },
      })
    );
    await kernel.writeFile(
      `${dir}/show.mjs`,
      'export default async ctx => { await ctx.write(1, ctx.env.A); }'
    );
    assert.equal(
      (await kernel.run(['pick'], { env: { ITEM: 'ok' } })).stdout,
      `${dir}/lib;${dir}/ok`
    );
    const result = await kernel.run(['pick'], { env: { ITEM: '..' } });
    assert.deepEqual(result, {
      status: 126,
      stdout: '',
      stderr: 'pick: invalid catalog environment path\n',
    });
    const client = await attachKernel(await kernel.connect());
    try {
      await assert.rejects(client.spawn(['pick'], { env: { ITEM: '..' } }), { code: 'EACCES' });
    } finally {
      await client.close();
    }
  }
});

test('slashless dot defaults use the package and a slashless parent is refused after expansion', async (t) => {
  const { kernel, dir, asked } = await envProbe(t, { ROOT: '.', DYNAMIC: '${TERM}' });
  await kernel.writeFile(
    `${dir}/print.mjs`,
    'export default async ctx => { await ctx.write(1, JSON.stringify([ctx.env.ROOT,ctx.env.DYNAMIC])); }'
  );
  const run = (TERM) => kernel.run(['sudo', '-u', 'cone', 'pick'], { ...as, env: { TERM } });
  assert.deepEqual(await run('.'), { status: 0, stdout: JSON.stringify([dir, dir]), stderr: '' });
  assert.deepEqual(await run('..'), { status: 1, stdout: '', stderr: 'sudo: EACCES\n' });
  assert.equal(asked.length, 1);
});

test('sudo prompts with all writable search directories and never stamps them', async (t) => {
  const { kernel, dir, asked, run } = await envProbe(t, {
    PYTHONPATH: 'modules:/home/cone/data:modules:/opt/stable',
  });
  await kernel.writeFile(`${dir}/modules/keep`, '');
  await kernel.chmod(`${dir}/modules`, 0o777);
  await kernel.writeFile('/home/cone/data/keep', '');
  assert.equal((await run('pick')).status, 0);
  assert.deepEqual(asked[0].writableSearchPaths, ['/home/cone/data', `${dir}/modules`]);
  assert.equal(asked[0].timestamp, undefined);
  assert.equal((await run('-n', 'true')).stderr, 'sudo: a password is required\n');
  await run('-v');
  assert.equal((await run('-n', 'true')).status, 0);
  assert.equal((await run('-n', 'pick')).stderr, 'sudo: a password is required\n');
  assert.equal(asked.length, 2);
});

test('sudo identifies writable env files, pins their contents and does not offer or reuse a timestamp', async (t) => {
  const { kernel, run, asked } = await boot(t, () => ({ answer: 'once', timestamp: true }));
  const dir = '/node_modules/file-probe';
  const file = '/home/cone/preferences';
  await kernel.writeFile(file, 'one', { mode: 0o644 });
  await kernel.writeFile(dir + '/package.json', manifest('${cwd}/preferences'));
  await kernel.writeFile(dir + '/show.mjs', emit);
  await kernel.writeFile('/etc/sudoers.d/time', 'Defaults timestamp_type=global\n', {
    mode: 0o440,
  });
  assert.equal((await run('pick')).stdout, file + '\n');
  const first = asked[0];
  assert.deepEqual(first.writableSearchPaths, [file]);
  assert.equal(first.timestamp, undefined);
  assert.equal((await run('-n', 'true')).stderr, 'sudo: a password is required\n');
  assert.equal((await run('-v')).status, 0);
  assert.equal((await run('-n', 'pick')).stderr, 'sudo: a password is required\n');
  const policy = '/etc/sudoers.d/self';
  for (const line of [
    'NOPASSWD cone (cone) Cmnd /usr/bin/pick',
    'NOPASSWD cone (cone) Sha256 none Cmnd /usr/bin/pick',
  ]) {
    await kernel.writeFile(policy, line + '\n', { mode: 0o440 });
    assert.equal((await run('-n', 'pick')).status, 1);
  }
  await kernel.writeFile(
    policy,
    `NOPASSWD cone (cone) ChainSha256 ${first.chainSha256} Sha256 none Cmnd /usr/bin/pick\n`,
    { mode: 0o440 }
  );
  assert.equal((await run('-n', 'pick')).stdout, file + '\n');
  await kernel.writeFile(file, 'two');
  assert.equal((await run('-n', 'pick')).status, 1);
  await kernel.writeFile(policy, 'cone (cone) Cmnd *\n', { mode: 0o440 });
  await assert.rejects(kernel.sudoRun(first), { code: 'EPERM' });
  assert.equal((await run('pick')).stdout, file + '\n');
  assert.notEqual(asked.at(-1).chainSha256, first.chainSha256);
});

test('only the kernel owner sees when a NOPASSWD rule lacks the environment chain pin', async (t) => {
  const { kernel, run, asked } = await boot(t, () => 'once');
  const dir = '/node_modules/env-pin';
  const input = `${cwd}/preferences`;
  await kernel.writeFile(`${dir}/package.json`, manifest('${cwd}/preferences'));
  await kernel.writeFile(`${dir}/show.mjs`, emit);
  const cmnd = 'Cmnd /usr/bin/pick';
  const policy = (...lines) =>
    kernel.writeFile('/etc/sudoers.d/self', lines.join('\n') + '\n', { mode: 0o440 });
  const denied = {
    status: 1,
    stdout: '',
    stderr: 'sudo: cone is not allowed to run pick as cone\n',
  };
  const hint =
    /DENIED='NOPASSWD rule requires ChainSha256 for a writable environment file or missing path'/;
  const last = async () => (await kernel.sudoAudit()).at(-1);
  await policy(`NOPASSWD cone (cone) ${cmnd}`);
  assert.deepEqual(await run('-n', 'pick'), denied);
  assert.match(await last(), hint);
  await kernel.writeFile(input, 'private contents');
  assert.deepEqual(await run('-n', 'pick'), denied);
  assert.match(await last(), hint);
  assert.doesNotMatch(await last(), /preferences|private contents/);
  await policy(`NOPASSWD cone (cone) Sha256 none ${cmnd}`, `cone (cone) ${cmnd}`);
  assert.deepEqual(await run('-n', 'pick'), {
    ...denied,
    stderr: 'sudo: a password is required\n',
  });
  assert.match(await last(), hint);
  assert.equal(asked.length, 0);
  assert.equal((await run('pick')).stdout, input + '\n');
  const pin = asked[0].chainSha256;
  await policy(`NOPASSWD cone (cone) ChainSha256 ${pin} Sha256 none ${cmnd}`);
  assert.equal((await run('-n', 'pick')).stdout, input + '\n');
  assert.match(await last(), /ALLOWED=NOPASSWD/);
  await kernel.writeFile(input, 'changed');
  for (const line of [
    `NOPASSWD cone (cone) ChainSha256 ${pin} Sha256 none ${cmnd}`,
    `NOPASSWD cone (cone) Sha256 /other=${'a'.repeat(64)} ${cmnd}`,
    `NOPASSWD cone (cone) ${cmnd} other-arg`,
  ]) {
    await policy(line);
    assert.deepEqual(await run('-n', 'pick'), denied);
    assert.match(await last(), /DENIED='policy does not permit this command'/);
  }
});

test('a changed writable env file invalidates a pending approval even in a root-held package', async (t) => {
  const pending = Promise.withResolvers();
  const reply = Promise.withResolvers();
  const { kernel, run, asked } = await boot(t, (req) => {
    pending.resolve(req);
    return reply.promise;
  });
  const dir = '/node_modules/held-file';
  const file = dir + '/settings';
  await kernel.writeFile(file, 'one', { mode: 0o666 });
  await kernel.writeFile(dir + '/show.mjs', emit);
  await kernel.writeFile(dir + '/package.json', manifest('./settings'));
  const running = run('pick');
  const request = await pending.promise;
  try {
    assert.deepEqual(request.writableSearchPaths, [file]);
    assert.equal(request.userWritable, undefined);
    await kernel.writeFile(file, 'two');
  } finally {
    reply.resolve({ answer: 'once', timestamp: true });
  }
  assert.deepEqual(await running, {
    status: 1,
    stdout: '',
    stderr: 'sudo: pick changed since it was approved\n',
  });
  assert.equal(asked.length, 1);
});

test('sudo caps the combined bytes of writable environment files before approval', async (t) => {
  const { kernel, run, asked } = await boot(t, () => 'deny');
  const dir = '/node_modules/env-budget';
  const files = ['/home/cone/one', '/home/cone/two'];
  const bytes = new Uint8Array(8 * 1024 * 1024);
  await kernel.writeFile(files[0], bytes);
  await kernel.writeFile(files[1], new Uint8Array(bytes.length + 1));
  await kernel.writeFile(
    dir + '/package.json',
    JSON.stringify({
      slicc: {
        commands: {
          pick: { abi: 'js', module: 'show.mjs', env: { FIRST: files[0], SECOND: files[1] } },
        },
      },
    })
  );
  await kernel.writeFile(dir + '/show.mjs', emit);
  assert.deepEqual(await run('pick'), {
    status: 1,
    stdout: '',
    stderr: 'sudo: writable environment files are too large to bind\n',
  });
  assert.equal(asked.length, 0);
  await kernel.writeFile('/etc/sudoers.d/self', 'cone (cone) Cmnd /usr/bin/pick\n', {
    mode: 0o440,
  });
  assert.match((await run('-l')).stdout, /\/usr\/bin\/pick {2}# user-writable command/m);
});

test('only an already-root live caller skips the env-file content budget, not a caller targeting root', async (t) => {
  const { kernel, asked } = await boot(t, () => 'deny');
  const dir = '/node_modules/root-env-budget';
  const file = `${dir}/config`;
  await kernel.writeFile(file, new Uint8Array(16 * 1024 * 1024 + 1), { mode: 0o666 });
  await kernel.writeFile(`${dir}/package.json`, manifest('./config'));
  await kernel.writeFile(`${dir}/show.mjs`, emit);
  const ok = { status: 0, stdout: `${file}\n`, stderr: '' };
  for (const target of ['root', 'cone']) {
    assert.deepEqual(
      await kernel.run(['sudo', '-n', '-u', target, 'pick'], { user: 'root', cwd: '/' }),
      ok
    );
  }
  await kernel.writeFile('/etc/sudoers.d/self', 'NOPASSWD cone (root) Cmnd /usr/bin/pick\n', {
    mode: 0o440,
  });
  assert.deepEqual(await kernel.run(['sudo', '-n', '-u', 'root', 'pick'], as), {
    status: 1,
    stdout: '',
    stderr: 'sudo: writable environment files are too large to bind\n',
  });
  assert.equal(asked.length, 0);
  await assert.rejects(
    kernel.sudoRun({
      id: 'sudo-replay-root',
      user: 'root',
      uid: 0,
      target: 'root',
      argv: ['pick'],
      path: '/usr/bin/pick',
      cwd: '/',
      stdin: 'none',
      rootOnly: {},
    }),
    { code: 'E2BIG' }
  );
});

test('writable path facts escape control, bidi, and literal backslash characters without changing the launch', async (t) => {
  const { kernel, run, asked } = await boot(t, () => 'once');
  const dir = '/node_modules/display';
  const raw = '/home/cone/a\nb\u202ec\\d';
  await kernel.writeFile(raw + '/marker', '');
  await kernel.writeFile(dir + '/package.json', manifest(raw));
  await kernel.writeFile(dir + '/show.mjs', emit);
  assert.equal((await run('pick')).stdout, raw + '\n');
  assert.deepEqual(asked[0].writableSearchPaths, ['/home/cone/a\\nb\\u202ec\\\\d']);
});

test('Lua C and versioned Lua and R search keys require their runtime separator', async (t) => {
  const { kernel, run, dir, asked } = await envProbe(t, {});
  await kernel.writeFile(
    dir + '/print.mjs',
    'export default async ctx=>{await ctx.write(1,JSON.stringify([ctx.env.LUA_CPATH,ctx.env.LUA_PATH_5_4,ctx.env.LUA_CPATH_5_4,ctx.env.R_LIBS_USER]))}'
  );
  const keys = ['LUA_CPATH', 'LUA_PATH_5_4', 'LUA_CPATH_5_4', 'R_LIBS_USER'];
  const write = (env) =>
    kernel.writeFile(
      dir + '/package.json',
      JSON.stringify({ slicc: { commands: { pick: { abi: 'js', module: 'print.mjs', env } } } })
    );
  for (const key of keys) {
    await write({ [key]: key.startsWith('R_') ? 'a:b' : 'a;b' });
    assert.deepEqual(await run('pick'), { status: 1, stdout: '', stderr: 'sudo: EACCES\n' });
  }
  assert.equal(asked.length, 0);
  const env = Object.fromEntries(
    keys.map((key) => {
      const sep = key.startsWith('R_') ? ':' : ';';
      return [key, { list: 'a' + sep + 'b', separator: sep }];
    })
  );
  await write(env);
  assert.deepEqual(
    JSON.parse((await run('pick')).stdout),
    keys.map((key) => dir + '/a' + (key.startsWith('R_') ? ':' : ';') + dir + '/b')
  );
});

test('a sudo listing distinguishes a pnpm-style slashless scalar reference from an interpolated path', async (t) => {
  const { kernel, run } = await boot(t, () => 'deny');
  const dir = '/node_modules/listed';
  await kernel.writeFile(dir + '/show.mjs', emit);
  const cmd = (env) => ({ abi: 'js', module: 'show.mjs', env });
  await kernel.writeFile(
    dir + '/package.json',
    JSON.stringify({
      slicc: {
        commands: {
          scalar: cmd({ PROXY: '${http_proxy}' }),
          pathref: cmd({ RESOURCE: '${HOME}/cache' }),
        },
      },
    })
  );
  await kernel.writeFile(
    '/etc/sudoers.d/self',
    'cone (cone) Cmnd /usr/bin/scalar\ncone (cone) Cmnd /usr/bin/pathref\n',
    { mode: 0o440 }
  );
  const list = await run('-l');
  assert.match(list.stdout, /\/usr\/bin\/scalar$/m);
  assert.match(list.stdout, /\/usr\/bin\/pathref {2}# user-writable command$/m);
});

test('malformed path list warnings identify each declaring package without repeating on rescans', async (t) => {
  const { kernel } = await boot(t, () => 'deny');
  const warnings = [];
  t.mock.method(console, 'warn', (text) => warnings.push(text));
  for (const name of ['one', 'two']) {
    const dir = '/node_modules/' + name;
    await kernel.writeFile(
      dir + '/package.json',
      JSON.stringify({
        slicc: {
          commands: {
            [name]: { abi: 'js', module: 'main', env: { LABEL: { list: 'a:b', separator: '!' } } },
          },
        },
      })
    );
    await kernel.writeFile(dir + '/main', 'export default ()=>0');
  }
  for (const name of ['one', 'two', 'one'])
    assert.equal((await kernel.run([name], as)).status, 126);
  for (const name of ['one', 'two'])
    assert.equal(
      warnings.filter((w) => w.includes('/node_modules/' + name) && w.includes('LABEL')).length,
      1,
      warnings.join('\n')
    );
});

test('sudo anchors each search-list entry, including bare and empty entries, and checks each directory', async (t) => {
  const { kernel, run, dir, asked } = await envProbe(t, {
    PYTHONPATH: 'lib:vendor/data::/opt/shared',
  });
  await kernel.writeFile(`${dir}/vendor/keep`, '');
  await kernel.chmod(`${dir}/vendor`, 0o777);
  assert.equal((await run('-v')).status, 0);
  assert.equal((await run('-n', 'pick')).stderr, 'sudo: a password is required\n');
  const expected = {
    status: 0,
    stdout: `${dir}/lib:${dir}/vendor/data:${dir}:/opt/shared`,
    stderr: '',
  };
  assert.deepEqual(await run('pick'), expected);
  assert.deepEqual(asked[1].writableSearchPaths, [`${dir}/vendor/data`]);
  await kernel.writeFile(
    '/etc/sudoers.d/self',
    `NOPASSWD cone (cone) ChainSha256 ${asked[1].chainSha256} Sha256 none Cmnd /usr/bin/pick\n`,
    { mode: 0o440 }
  );
  assert.deepEqual(await run('-n', 'pick'), expected);
  await kernel.writeFile(`${dir}/vendor/data`, 'data');
  assert.deepEqual(await run('-n', 'pick'), {
    status: 1,
    stdout: '',
    stderr: 'sudo: cone is not allowed to run pick as cone\n',
  });
  assert.equal(asked.length, 2);
});

test('non-search defaults preserve proxy references and literal colons under sudo and in its children', async (t) => {
  const { kernel, dir } = await envProbe(t, {
    PNPM_SLICC_HTTP_PROXY: '${http_proxy}',
    PNPM_SLICC_NO_PROXY: '${no_proxy}',
    LABEL: 'a:b',
    RESOURCE: 'data/a:b',
  });
  await kernel.writeFile(
    `${dir}/print.mjs`,
    `export default async ctx => {
    const { PNPM_SLICC_HTTP_PROXY, PNPM_SLICC_NO_PROXY, LABEL, RESOURCE } = ctx.env;
    await ctx.write(1, JSON.stringify([PNPM_SLICC_HTTP_PROXY, PNPM_SLICC_NO_PROXY, LABEL, RESOURCE]));
  }`
  );
  await kernel.writeFile('/etc/sudoers.d/proxies', 'Defaults env_keep += "http_proxy no_proxy"\n', {
    mode: 0o440,
  });
  const env = { http_proxy: 'http://proxy.example:3128', no_proxy: '::1,example.invalid' };
  for (const name of ['pick', 'parent']) {
    const result = await kernel.run(['sudo', '-u', 'cone', name], { ...as, env });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(
      JSON.parse(result.stdout),
      [env.http_proxy, env.no_proxy, 'a:b', `${dir}/data/a:b`],
      name
    );
  }
});

test('sudo checks the actual interpolated catalog path before approval', async (t) => {
  const { kernel, dir, asked } = await envProbe(t, { PYTHONPATH: '${TERM}/data' });
  await kernel.writeFile(`${dir}/mutable/keep`, '');
  await kernel.chmod(`${dir}/mutable`, 0o777);
  const run = (TERM, ...args) =>
    kernel.run(['sudo', '-u', 'cone', ...args], { ...as, env: { TERM } });
  assert.equal((await run('stable', '-v')).status, 0);
  assert.equal((await run('mutable', '-n', 'pick')).stderr, 'sudo: a password is required\n');
  assert.deepEqual(await run('mutable', 'pick'), {
    status: 0,
    stdout: `${dir}/mutable/data`,
    stderr: '',
  });
  assert.deepEqual(await run('stable', '-n', 'pick'), {
    status: 0,
    stdout: `${dir}/stable/data`,
    stderr: '',
  });
  await assert.rejects(kernel.sudoRun(asked[1]), { code: 'EPERM' });
  await kernel.writeFile('/etc/sudoers.d/self', 'cone (cone) Cmnd /usr/bin/pick\n', {
    mode: 0o440,
  });
  assert.match((await run('stable', '-l')).stdout, /\/usr\/bin\/pick {2}# user-writable command$/m);
  assert.equal(asked.length, 2);
});

test('sudo refuses a parent component in an interpolated path before asking for approval', async (t) => {
  const { kernel, asked } = await envProbe(t, { PYTHONPATH: '${TERM}/data' });
  const result = await kernel.run(['sudo', '-u', 'cone', 'pick'], { ...as, env: { TERM: '..' } });
  assert.deepEqual(result, { status: 1, stdout: '', stderr: 'sudo: EACCES\n' });
  assert.deepEqual(asked, []);
});

test('a catalog child inherits sudo path handling, not the parent command’s defaults', async (t) => {
  const { kernel, dir, run } = await envProbe(t, { PYTHONPATH: 'modules' });
  assert.deepEqual(await kernel.run(['parent'], as), { status: 0, stdout: 'modules', stderr: '' });
  assert.deepEqual(await run('parent'), { status: 0, stdout: `${dir}/modules`, stderr: '' });
});

test('a catalog script passes its own missing package path to its interpreter', async (t) => {
  const { kernel, run } = await boot(t, () => 'once');
  const dir = '/node_modules/script';
  await kernel.writeFile(
    '/node_modules/reader/package.json',
    JSON.stringify({
      slicc: {
        commands: { reader: { abi: 'js', module: 'show.mjs', env: { LABEL: 'from/reader' } } },
      },
    })
  );
  await kernel.writeFile('/node_modules/reader/show.mjs', emit);
  await kernel.writeFile(
    `${dir}/package.json`,
    JSON.stringify({
      slicc: { commands: { pick: { script: 'note', env: { LABEL: './from/script' } } } },
    })
  );
  await kernel.writeFile(`${dir}/note`, '#!/usr/bin/reader\n', { mode: 0o755 });
  assert.deepEqual(await run('pick'), { status: 0, stdout: `${dir}/from/script\n`, stderr: '' });
});

test('an always rule also checks a catalog environment path whose existence changes without changing the manifest bytes', async (t) => {
  const { kernel, run } = await boot(t, () => 'always');
  const dir = '/node_modules/envpath';
  await kernel.writeFile(`${dir}/package.json`, manifest('opt/input'), { mode: 0o666 });
  await kernel.writeFile(`${dir}/show.mjs`, emit);
  assert.equal((await run('pick')).stdout, `${dir}/opt/input\n`);
  assert.equal((await run('-n', 'pick')).stdout, `${dir}/opt/input\n`);
  await kernel.writeFile(`${dir}/opt/input`, 'data');
  assert.equal((await run('-n', 'pick')).stderr, 'sudo: a password is required\n');
});

test('compatibility: an empty file binding pins environment expansion through a writable package directory', async (t) => {
  const { kernel, asked, run } = await boot(t, () => 'always');
  const dir = '/node_modules/envpath';
  const file = `${dir}/package.json`;
  await kernel.writeFile(file, manifest('opt/input'));
  await kernel.writeFile(`${dir}/show.mjs`, emit);
  await kernel.writeFile(`${dir}/opt/keep`, '');
  await kernel.chmod(`${dir}/opt`, 0o777);
  assert.deepEqual(await run('pick'), { status: 0, stdout: `${dir}/opt/input\n`, stderr: '' });
  assert.equal(asked[0].userWritable, undefined);
  assert.match(
    new TextDecoder().decode(await kernel.readFile('/etc/sudoers.d/cone')),
    /ChainSha256 [a-f0-9]{64} Sha256 none Cmnd/
  );
  assert.deepEqual(await run('-n', 'pick'), {
    status: 0,
    stdout: `${dir}/opt/input\n`,
    stderr: '',
  });
  const touched = await kernel.run(['touch', `${dir}/opt/input`], as);
  assert.equal(touched.status, 0, touched.stderr);
  assert.equal((await run('-n', 'pick')).stderr, 'sudo: a password is required\n');
  assert.equal(asked.length, 1);
});

test('a root-held env path does not pin an upgrade but an old empty rule stops matching once its path is writable', async (t) => {
  const { kernel, asked, run } = await boot(t, () => 'always');
  const dir = '/node_modules/envpath';
  const file = `${dir}/package.json`;
  await kernel.writeFile(file, manifest('opt/input'));
  await kernel.writeFile(`${dir}/show.mjs`, emit);
  await kernel.writeFile(`${dir}/opt/keep`, '');
  assert.deepEqual(await run('pick'), { status: 0, stdout: `${dir}/opt/input\n`, stderr: '' });
  await kernel.writeFile(file, manifest('opt/other'));
  assert.deepEqual(await run('-n', 'pick'), {
    status: 0,
    stdout: `${dir}/opt/other\n`,
    stderr: '',
  });
  await kernel.chmod(`${dir}/opt`, 0o777);
  assert.equal((await run('-n', 'pick')).stderr, 'sudo: a password is required\n');
  await kernel.writeFile(file, manifest('opt/input'));
  await kernel.writeFile('/etc/sudoers.d/self', '');
  await assert.rejects(kernel.sudoRun(asked[0]), {
    code: 'EPERM',
    message: 'sudo: pick changed since it was requested',
  });
  assert.equal(asked.length, 1);
});

test('compatibility: an admin manifest digest pins its bytes but only a chain digest pins whether a catalog environment path exists', async (t) => {
  const { kernel, asked, run } = await boot(t, () => 'deny');
  const dir = '/node_modules/envpath';
  const file = `${dir}/package.json`;
  await kernel.writeFile(file, manifest('opt/input'), { mode: 0o666 });
  await kernel.writeFile(`${dir}/show.mjs`, emit);
  assert.equal((await run('pick')).stderr, 'sudo: approval denied\n');
  const { chainSha256, userWritable } = asked[0];
  assert.deepEqual(
    userWritable.map((f) => f.path),
    [file]
  );
  const pin = `Sha256 ${file}=${userWritable[0].sha256} Cmnd /usr/bin/pick`;
  await kernel.writeFile(
    '/etc/sudoers.d/admin',
    `NOPASSWD cone (cone) ${pin} by-digest\nNOPASSWD cone (cone) ChainSha256 ${chainSha256} ${pin} by-chain\n`,
    { mode: 0o440 }
  );
  for (const arg of ['by-digest', 'by-chain'])
    assert.equal((await run('-n', 'pick', arg)).stdout, `${dir}/opt/input\n`);
  await kernel.writeFile(`${dir}/opt/input`, 'data');
  assert.deepEqual(await run('-n', 'pick', 'by-digest'), {
    status: 0,
    stdout: `${dir}/opt/input\n`,
    stderr: '',
  });
  assert.equal((await run('-n', 'pick', 'by-chain')).stderr, 'sudo: a password is required\n');
  assert.equal(asked.length, 1);
});

test('a root-held package link preserves empty bindings across upgrades, but not after its physical env directory becomes writable', async (t) => {
  const { kernel, asked, run } = await boot(t, () => 'always');
  const pkg = '/node_modules/linked';
  const store = '/opt/store/linked';
  await kernel.writeFile(`${store}/package.json`, manifest('opt/missing/input'));
  await kernel.writeFile(`${store}/show.mjs`, emit);
  await kernel.writeFile(`${store}/opt/present`, 'data');
  const linked = await kernel.run(['ln', '-s', store, pkg], { cwd: '/' });
  assert.equal(linked.status, 0, linked.stderr);
  assert.deepEqual(await run('pick'), {
    status: 0,
    stdout: `${pkg}/opt/missing/input\n`,
    stderr: '',
  });
  const line = new TextDecoder().decode(await kernel.readFile('/etc/sudoers.d/cone'));
  assert.equal(
    line,
    'NOPASSWD cone (cone) Cwd /home/cone Stdin none Sha256 none Cmnd /usr/bin/pick ""\n'
  );
  await kernel.writeFile(`${store}/package.json`, manifest('opt/present'));
  assert.deepEqual(await run('-n', 'pick'), {
    status: 0,
    stdout: `${pkg}/opt/present\n`,
    stderr: '',
  });
  await kernel.chmod(`${store}/opt`, 0o777);
  assert.equal((await run('-n', 'pick')).stderr, 'sudo: a password is required\n');
  assert.equal(asked.length, 1);
});

test('sudo -l marks commands whose catalog env path is writable even when no command file is writable', async (t) => {
  const { kernel, run } = await boot(t, () => 'deny');
  const dir = '/node_modules/list-env';
  await kernel.writeFile(`${dir}/package.json`, manifest('opt/input'));
  await kernel.writeFile(`${dir}/show.mjs`, emit);
  await kernel.writeFile(`${dir}/opt/keep`, '');
  await kernel.writeFile(
    '/etc/sudoers.d/self',
    'cone (cone) Cmnd /usr/bin/pick\ncone (cone) Cmnd /usr/bin/true\n',
    { mode: 0o440 }
  );
  const list = async () => (await run('-l')).stdout;
  assert.match(await list(), /\/usr\/bin\/pick$/m);
  await kernel.chmod(`${dir}/opt`, 0o777);
  const writable = await list();
  assert.match(writable, /\/usr\/bin\/pick {2}# user-writable command$/m);
  assert.match(writable, /\/usr\/bin\/true$/m);
  await kernel.chmod(`${dir}/opt`, 0o755);
  assert.match(await list(), /\/usr\/bin\/pick$/m);
});

async function envDecisionFixture() {
  const fs = new OpfsFs(memoryRoot());
  fs.trackOwners();
  await fs.mkdir('/mutable', { owner: { uid: 0, gid: 0, mode: 0o777 } });
  await fs.mkdir('/held', { owner: { uid: 0, gid: 0, mode: 0o755 } });
  await fs.writeFile('/probe', 'command', { uid: 0, gid: 0, mode: 0o755 });
  const text = fs.readFileBuffer.bind(fs);
  const planning = Object.create(fs);
  const stat = fs.stat.bind(fs);
  const special = new Set();
  planning.stat = async (at) =>
    special.has(at)
      ? { ...(await stat(at)), isFile: false, isDirectory: false, isFifo: true, mode: 0o010600 }
      : stat(at);
  planning.pread = async (at, offset, n) => {
    assert.ok(!special.has(at), 'special files must not be read');
    return (await text(at)).slice(offset, offset + n);
  };
  const asked = [];
  let paths = [];
  let answer = { answer: 'once', timestamp: true };
  const account = {
    name: 'cone',
    uid: 1000,
    gid: 1000,
    groups: [1000],
    home: '/',
    shell: '/bin/sh',
  };
  const caller = {
    cred: { ruid: 1000, euid: 1000, rgid: 1000, egid: 1000, groups: [1000] },
    pid: 42,
    stdin: 'none',
    parent: { pid: 41, started: 1 },
  };
  const sudo = new Sudo({
    fs,
    planFs: () => planning,
    users: {
      lookup: async (name) => ([1000, 'cone'].includes(name) ? account : undefined),
      groups: async () => [],
    },
    mode: 'enforce',
    hostname: 'test',
    env: () => ({}),
    pnpmHome: '/pkg',
    backing: async (_file, _cwd, reads) => {
      reads.include(undefined, new Map(paths.map((at) => [at, false])));
      reads.chainSha256 = 'a'.repeat(64);
      return [];
    },
    approve: (req) => {
      asked.push(req);
      return answer;
    },
    warn: () => {},
  });
  await fs.mkdir('/etc', { owner: { uid: 0, gid: 0, mode: 0o755 } });
  await sudo.provision();
  const policy = (tag) =>
    fs.writeFile(
      '/etc/sudoers.d/probe',
      `Defaults timestamp_type=global\n${tag}cone (cone) Cmnd /probe\n`,
      { uid: 0, gid: 0, mode: 0o440 }
    );
  await policy('');
  const request = (...args) =>
    sudo.request(
      caller,
      { op: 'proc-sudo', args: ['-u', 'cone', ...args], cwd: '/' },
      new AbortController().signal
    );
  return {
    fs,
    special,
    sudo,
    asked,
    request,
    policy,
    setPaths: (value) => {
      paths = value;
    },
    setAnswer: (value) => {
      answer = value;
    },
  };
}

test('an unbindable special env path requires a new once decision even with a chain pin', async () => {
  const { fs, special, sudo, asked, request, policy, setPaths, setAnswer } =
    await envDecisionFixture();
  const at = '/mutable/input';
  await fs.writeFile(at, 'fixture');
  special.add(at);
  await policy('NOPASSWD ');
  for (const paths of [[at, '/mutable/missing'], [at]]) {
    setPaths(paths);
    assert.equal((await request('-n', '/probe')).errno, 'EPERM');
    assert.match(sudo.audit.snapshot().at(-1), /DENIED='policy does not permit this command'/);
  }
  await policy('');
  assert.equal((await request('-v')).done, true);
  assert.equal((await request('-n', '/probe')).errno, 'EPERM');
  setAnswer('always');
  const once = await request('/probe');
  assert.equal(once.grant.file, '/probe');
  const req = asked.at(-1);
  assert.equal(req.always, false);
  assert.equal(req.timestamp, undefined);
  assert.match(once.notice, /ran once/);
  assert.equal((await request('-n', '/probe')).errno, 'EPERM');
  assert.equal((await sudo.replay(req)).errno, 'EPERM');
  for (const pin of ['', 'Sha256 none ', `ChainSha256 ${req.chainSha256} Sha256 none `]) {
    await fs.writeFile('/etc/sudoers.d/probe', `NOPASSWD cone (cone) ${pin}Cmnd /probe\n`);
    assert.equal((await request('-n', '/probe')).errno, 'EPERM');
  }
  await fs.chmod('/probe', 0o777);
  await policy('');
  setAnswer('once');
  await request('/probe');
  const [file] = asked.at(-1).userWritable;
  await fs.writeFile(
    '/etc/sudoers.d/probe',
    `NOPASSWD cone (cone) Sha256 ${file.path}=${file.sha256} Cmnd /probe\n`
  );
  assert.equal((await request('-n', '/probe')).errno, 'EPERM');
  special.delete(at);
  await fs.rm(at);
  await fs.mkdir(at);
  await policy('');
  await request('/probe');
  assert.notEqual(asked.at(-1).chainSha256, req.chainSha256);
});

test('missing scalar env paths below writable ancestors and dangling user links are listed and pin absence', async () => {
  const { fs, asked, request, policy, setPaths } = await envDecisionFixture();
  const missing = '/mutable/sub/config';
  const link = '/held/link';
  const safe = '/held/absent';
  await fs.symlink('/held/absent', link, { uid: 1000, gid: 1000, mode: 0o777 });
  setPaths([missing, link, safe]);
  assert.equal((await request('-v')).done, true);
  await policy('NOPASSWD ');
  assert.equal((await request('-n', '/probe')).errno, 'EPERM');
  await policy('');
  assert.equal((await request('/probe')).grant.file, '/probe');
  const req = asked.at(-1);
  assert.deepEqual(req.writableSearchPaths, [link, missing]);
  assert.deepEqual(
    req.writableEnvFacts,
    [link, missing].map((path) => ({ path, kind: 'missing', sha256: null }))
  );
  assert.equal(req.timestamp, undefined);
  assert.equal((await request('-n', '/probe')).errno, 'EPERM');
  await fs.writeFile(
    '/etc/sudoers.d/probe',
    `NOPASSWD cone (cone) ChainSha256 ${req.chainSha256} Sha256 none Cmnd /probe\n`
  );
  assert.equal((await request('-n', '/probe')).grant.file, '/probe');
  await fs.mkdir('/mutable/sub');
  await fs.writeFile(missing, 'config');
  assert.equal((await request('-n', '/probe')).errno, 'EPERM');
  setPaths([safe]);
  await policy('NOPASSWD ');
  assert.equal((await request('-n', '/probe')).grant.file, '/probe');
});

test('a once request marks exactly which escaped environment paths have content hashes', async () => {
  const { fs, special, asked, request, setPaths } = await envDecisionFixture();
  const dir = '/mutable';
  const file = dir + '/file\nname';
  const pipe = dir + '/pipe';
  const bytes = dir + '/caf\u{10F7E9}';
  await fs.writeFile(file, '');
  await fs.writeFile(bytes, '');
  await fs.writeFile(pipe, 'fixture');
  special.add(pipe);
  setPaths([pipe, file, dir, file, bytes]);
  assert.equal((await request('/probe')).grant.file, '/probe');
  const req = asked[0];
  assert.deepEqual(req.writableEnvFacts, [
    { path: dir, kind: 'directory', sha256: null },
    {
      path: '/mutable/caf\\xe9',
      kind: 'file',
      sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    },
    {
      path: '/mutable/file\\nname',
      kind: 'file',
      sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    },
    { path: pipe, kind: 'special', sha256: null },
  ]);
  assert.deepEqual(
    req.writableSearchPaths,
    req.writableEnvFacts.map((f) => f.path)
  );
});

test('sudo binds command files and catalog env paths using the same planning view', async () => {
  const view = async (fileMode, envMode) => {
    const fs = new OpfsFs(memoryRoot());
    fs.trackOwners();
    await fs.writeFile('/cmd', '', { uid: 0, gid: 0, mode: fileMode });
    await fs.writeFile('/data', '', { uid: 0, gid: 0, mode: envMode });
    return fs;
  };
  const fs = await view(0o777, 0o644);
  const plan = await view(0o755, 0o666);
  const reads = new Sudo({ fs, planFs: () => plan }).reads();
  reads.include(undefined, new Map([['/data', false]]));
  const bound = await reads.bind(['/cmd']);
  assert.deepEqual(bound.hashes, {});
  assert.deepEqual(bound.routes, {});
  assert.equal(bound.writableEnvPath, true);
  assert.deepEqual(bound.writableEnvFacts, [
    {
      path: '/data',
      kind: 'file',
      sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    },
  ]);
  assert.equal(bound.needsEnvChain, true);
});

test('sudo -l checks env path links and their directories, not the contents of a named directory', async (t) => {
  const { kernel, run } = await boot(t, () => 'deny');
  const dir = '/node_modules/env-links';
  await kernel.writeFile(`${dir}/show.mjs`, emit);
  await kernel.writeFile(`${dir}/held/data/child`, 'data', { mode: 0o666 });
  for (const sub of ['links', 'loose']) {
    await kernel.writeFile(`${dir}/${sub}/keep`, '');
    await kernel.chmod(`${dir}/${sub}`, 0o777);
  }
  const link = async (name, target, options = { cwd: '/' }) => {
    const result = await kernel.run(['ln', '-s', target, `${dir}/${name}`], options);
    assert.equal(result.status, 0, result.stderr);
  };
  await link('links/user-owned', '../held/data', as);
  await link('links/root-owned', '../held/data');
  await link('links/missing', '../held/absent');
  await link('links/missing-parent', '../held/absent/../data');
  await kernel.chmod(`${dir}/links`, 0o755);
  await link('loose/root-owned', '../held/data');
  await kernel.writeFile('/etc/sudoers.d/self', 'cone (cone) Cmnd /usr/bin/pick\n', {
    mode: 0o440,
  });
  for (const [value, writable] of [
    ['links/user-owned', true],
    ['loose/root-owned', true],
    ['links/root-owned', false],
    ['links/missing-parent', true],
    ['links/missing', false],
    ['held/data', false],
    ['held/data/child', true],
  ]) {
    await kernel.writeFile(`${dir}/package.json`, manifest(value));
    const list = await run('-l');
    assert.equal(list.status, 0, list.stderr);
    const line = `    (cone) /usr/bin/pick${writable ? '  # user-writable command' : ''}`;
    assert.ok(list.stdout.split('\n').includes(line), `${value}: ${list.stdout}`);
  }
});

test('sudo -v does not cover a writable env path; creating the missing path invalidates a personal approval', async (t) => {
  const { kernel, asked, run } = await boot(t, () => ({ answer: 'once', timestamp: true }));
  const dir = '/node_modules/time-env';
  await kernel.writeFile('/etc/sudoers.d/time', 'Defaults timestamp_type=global\n', {
    mode: 0o440,
  });
  await kernel.writeFile(`${dir}/package.json`, manifest('opt/input'));
  await kernel.writeFile(`${dir}/show.mjs`, emit);
  await kernel.writeFile(`${dir}/opt/keep`, '');
  await kernel.chmod(`${dir}/opt`, 0o777);
  assert.equal((await run('-v')).status, 0);
  assert.equal(asked[0].validate, true);
  assert.equal((await run('-n', 'true')).status, 0);
  assert.equal((await run('-n', 'pick')).stderr, 'sudo: a password is required\n');
  assert.equal((await run('pick')).stdout, `${dir}/opt/input\n`);
  assert.equal(asked[1].userWritable, undefined);
  assert.match(asked[1].chainSha256, /^[a-f0-9]{64}$/);
  assert.equal((await run('-n', 'pick')).stderr, 'sudo: a password is required\n');
  await kernel.writeFile(`${dir}/opt/input`, 'data');
  assert.equal((await run('-n', 'pick')).stderr, 'sudo: a password is required\n');
  assert.equal((await run('pick')).status, 0);
  assert.notEqual(asked[1].chainSha256, asked[2].chainSha256);
  assert.equal(asked.length, 3);
});

test('sudo -l shares a catalog scan across rules but reports writability independently for each command', async (t) => {
  const { kernel } = await boot(t, () => 'deny');
  const root = '/node_modules/provider';
  await kernel.writeFile(`${root}/package.json`, manifest('pick'), { mode: 0o666 });
  await kernel.writeFile(`${root}/show.mjs`, emit);
  await kernel.writeFile(
    '/etc/sudoers.d/self',
    'cone (cone) Cmnd /usr/bin/pick\ncone (cone) Cmnd /usr/bin/true\ncone (cone) Cmnd /usr/bin/pick x\n',
    { mode: 0o440 }
  );
  const dir = await (await kernel.root.getDirectoryHandle('node_modules')).getDirectoryHandle(
    'provider'
  );
  const handle = await dir.getFileHandle('package.json');
  const original = handle.getFile.bind(handle);
  let reads = 0;
  handle.getFile = async () => {
    const file = await original();
    const array = file.arrayBuffer.bind(file);
    file.arrayBuffer = async () => {
      reads++;
      return array();
    };
    return file;
  };
  const list = await kernel.run(['sudo', '-l'], as);
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /\/usr\/bin\/pick {2}# user-writable command/);
  assert.match(list.stdout, /\/usr\/bin\/true\n/);
  assert.match(list.stdout, /\/usr\/bin\/pick x {2}# user-writable command/);
  assert.ok(reads <= 2, `expected at most the ordinary scan plus one listing scan, saw ${reads}`);
});

test('an unchanged magic input unreadable by the target reports a real exec error, not a changed approval', async (t) => {
  const { kernel, run } = await boot(t, () => 'once');
  await kernel.writeFile(
    '/node_modules/rt/package.json',
    JSON.stringify({ slicc: { binfmt: { sample: { magic: '0102', command: 'true' } } } })
  );
  await kernel.writeFile('/opt/sample', Uint8Array.of(1, 2), { mode: 0o711 });
  const result = await run('/opt/sample');
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'sudo: ENOEXEC\n');
});
