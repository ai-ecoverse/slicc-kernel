import assert from 'node:assert/strict';
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { attachKernel, createNodeKernel } from '../../dist/node.js';
import { fakeCronClock } from '../../dist/testing.js';
import { hostfsProxy } from './hostfs-proxy.mjs';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const REFUSED = 'sudo: not allowed: sudo is turned off for this connection\n';
const PERSON = { answer: 'once', timestamp: true };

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

async function program(kernel, name, source) {
  await kernel.writeFile(
    `/node_modules/${name}/package.json`,
    JSON.stringify({ name, slicc: { commands: { [name]: { abi: 'js', module: 'main.mjs' } } } })
  );
  await kernel.writeFile(`/node_modules/${name}/main.mjs`, source);
}

async function boot(t, { policy, packages = [], answer = PERSON, ...options } = {}) {
  const asked = [];
  const kernel = await createNodeKernel({
    users: 'enforce',
    approve: (req) => {
      asked.push(req);
      return answer;
    },
    ...options,
  });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils', ...packages]) await install(kernel, name);
  await kernel.users.add({ name: 'cone' });
  if (policy) await kernel.writeFile('/etc/sudoers.d/policy', `${policy}\n`, { mode: 0o440 });
  const connect = async (limits = {}) => {
    const client = await attachKernel(await kernel.connect({ user: 'cone', ...limits }));
    const sh = async (script, more = {}) => {
      const r = await client.run(['bash', '-c', script], { cwd: '/tmp', ...more });
      return { status: r.status, stdout: r.stdout, stderr: r.stderr };
    };
    return { client, sh };
  };
  const text = (path) =>
    kernel.readFile(path).then(
      (bytes) => new TextDecoder().decode(bytes),
      () => undefined
    );
  const written = async (path) => {
    for (let i = 0; i < 600; i++) {
      const got = await text(path);
      if (got?.endsWith('end\n')) return got;
      await delay(50);
    }
    assert.fail(`${path} was never written`);
  };
  return { kernel, asked, connect, text, written };
}

const refused = { status: 1, stdout: '', stderr: REFUSED };
const asRoot = { status: 0, stdout: '0\n', stderr: '' };

test('connect takes only booleans for sudo, spawn and readonly, and readonly excludes the rights it withholds', async (t) => {
  const { kernel } = await boot(t);
  for (const name of ['sudo', 'spawn', 'readonly']) {
    for (const value of [null, 0, 1, '', 'false', {}]) {
      await assert.rejects(kernel.connect({ [name]: value }), {
        name: 'TypeError',
        message: `connect: ${name} must be true or false`,
      });
    }
  }
  const hook = { kinds: { a: {} }, handle: () => ({}) };
  for (const more of [{ sudo: true }, { spawn: true }, { requests: hook }, { devices: 'attach' }]) {
    await assert.rejects(kernel.connect({ readonly: true, ...more }), {
      name: 'TypeError',
      message: `connect: readonly can't be combined with ${Object.keys(more)[0]}`,
    });
  }
  for (const options of [{ sudo: undefined }, { sudo: true, spawn: true, readonly: false }]) {
    const client = await attachKernel(await kernel.connect(options));
    assert.equal((await client.run(['sudo', 'id', '-u'], { cwd: '/' })).stdout, '0\n');
  }
});

test('sudo: false refuses what a NOPASSWD rule lets another connection of the same user do, without calling the hook', async (t) => {
  const { kernel, asked, connect } = await boot(t, { policy: 'NOPASSWD cone Cmnd *' });
  const normal = await connect();
  const limited = await connect({ sudo: false, tag: 'agent' });
  assert.deepEqual(await normal.sh('sudo id -u'), asRoot);
  assert.deepEqual(await limited.sh('sudo id -u'), refused);
  assert.deepEqual(await limited.sh('sudo -n id -u'), refused);
  assert.deepEqual(await limited.sh('sudo -u cone id -u'), refused);
  assert.deepEqual(await normal.sh('sudo id -u'), asRoot);
  assert.deepEqual(asked, []);
  const denied = (await kernel.sudoAudit()).filter((line) => line.includes(' ; DENIED='));
  assert.equal(denied.length, 3, denied.join('\n'));
  for (const line of denied) {
    assert.match(
      line,
      /^sudo: cone : .*DENIED='?sudo.is.turned.off.for.this.connection'? ; COMMAND=id -u$/
    );
  }
  assert.match(denied[2], / ; USER=cone ; /);
});

test('sudo: false refuses what a sudoers rule for ALL lets a person approve elsewhere, and records nothing to replay', async (t) => {
  const { asked, connect, text } = await boot(t, { policy: 'cone ALL=(ALL) ALL' });
  const normal = await connect();
  const limited = await connect({ sudo: false });
  assert.deepEqual(await limited.sh('sudo id -u'), refused);
  assert.deepEqual(asked, []);
  assert.deepEqual(await normal.sh('sudo id -u'), asRoot);
  assert.equal(asked.length, 1);
  assert.deepEqual(await limited.sh('sudo id -u'), refused);
  assert.equal(asked.length, 1);
  assert.equal(await text('/etc/sudoers.d/cone'), undefined);
});

test('sudo: false neither uses, makes, extends nor clears a live timestamp of the user, and -l, -v, -k and -K are refused and logged', async (t) => {
  const clock = fakeCronClock();
  const { kernel, asked, connect } = await boot(t, {
    policy: 'Defaults timestamp_type=global, timestamp_timeout=5\ncone Cmnd *',
    sudo: { clock },
  });
  const normal = await connect();
  const limited = await connect({ sudo: false });
  assert.deepEqual(await limited.sh('sudo -v'), refused);
  assert.equal((await normal.sh('sudo -n true')).status, 1);
  assert.deepEqual(await normal.sh('sudo id -u'), asRoot);
  assert.equal(asked.length, 1);
  clock.advance(4 * 60_000);
  for (const args of ['-n id -u', 'id -u', '-l', '-v', '-nv', '-k', '-K', '-k id -u', '--what']) {
    assert.deepEqual(await limited.sh(`sudo ${args}`), refused, args);
  }
  assert.match((await limited.sh('sudo --help')).stdout, /^usage: sudo/);
  const logged = (await kernel.sudoAudit())
    .filter((line) => line.includes('DENIED=') && line.includes('turned'))
    .map((line) => line.split(' ; COMMAND=')[1]);
  assert.deepEqual(logged, [
    'sudo -v',
    'id -u',
    'id -u',
    'sudo -l',
    'sudo -v',
    'sudo -nv',
    'sudo -k',
    'sudo -K',
    'id -u',
    'sudo --what',
  ]);
  clock.advance(30_000);
  assert.deepEqual(await normal.sh('sudo -n id -u'), asRoot);
  assert.equal(asked.length, 1);
  assert.equal((await normal.sh('sudo -k')).status, 0);
  assert.deepEqual(await normal.sh('sudo id -u'), asRoot);
  clock.advance(4 * 60_000 + 30_000);
  assert.deepEqual(await limited.sh('sudo id -u'), refused);
  clock.advance(60_000);
  assert.equal((await normal.sh('sudo -n id -u')).status, 1);
  assert.equal(asked.length, 2);
});

const SPAWNER = `export default async function main(ctx) {
  const own = await ctx.sudo(['id', '-u']);
  await ctx.write(1, (own.errno ?? 'granted') + '\\n');
  if (own.pid) await ctx.wait(own.pid);
  const child = await ctx.spawn({ argv: ['sudo', 'id', '-u'] });
  await child.wait();
  const synced = ctx.sync.spawn({ argv: ['bash', '-c', 'sudo id -u'] });
  await ctx.wait(synced.pid);
}
`;

const PYTHON = [
  'import os, subprocess, threading',
  'def run():',
  "    r = subprocess.run(['sudo', 'id', '-u'], capture_output=True, text=True)",
  '    print(r.returncode, (r.stdout + r.stderr).strip(), flush=True)',
  'run()',
  't = threading.Thread(target=run)',
  't.start(); t.join()',
  'pid = os.fork()',
  'if pid == 0:',
  '    run()',
  '    os._exit(0)',
  'os.waitpid(pid, 0)',
  "pid = os.posix_spawn('/usr/bin/bash', ['bash', '-c', 'sudo id -u 2>&1; echo $?'], dict(os.environ))",
  'os.waitpid(pid, 0)',
  "os.execvp('sudo', ['sudo', 'id', '-u'])",
].join('\n');

const ROUTES = [
  'sudo id -u',
  '( ( sudo id -u ) )',
  'echo "$(sudo id -u 2>&1)" >&2',
  'sudo id -u & wait $!',
  'bash -c "bash -c \\"sudo id -u\\""',
  'env -i /usr/bin/sudo id -u',
  'timeout 60 sudo id -u',
  '/tmp/script.sh',
  'exec sudo id -u',
];

for (const [name, options] of [
  ['', {}],
  [" with emscripten: 'kernel'", { emscripten: 'kernel' }],
]) {
  test(`every process a sudo: false connection starts is refused, whatever kind of program starts it${name}`, {
    timeout: 170_000,
  }, async (t) => {
    const { kernel, asked, connect } = await boot(t, {
      policy: 'NOPASSWD cone Cmnd *',
      packages: ['wasix-python'],
      ...options,
    });
    await program(kernel, 'spawner', SPAWNER);
    await kernel.writeFile('/tmp/script.sh', '#!/usr/bin/env bash\nsudo id -u\n', { mode: 0o755 });
    const normal = await connect();
    const limited = await connect({ sudo: false });
    for (const route of ROUTES) {
      const allowed = await normal.sh(route);
      assert.deepEqual([allowed.stdout + allowed.stderr, route], ['0\n', route]);
      const got = await limited.sh(route);
      assert.deepEqual([got.stdout + got.stderr, route], [REFUSED, route]);
    }
    const runs = async ({ client }, argv) => {
      const r = await client.run(argv, { cwd: '/tmp', env: { PYTHON_FORK: 'true' } });
      return (r.stdout + r.stderr).split('\n').sort();
    };
    const line = REFUSED.trim();
    assert.deepEqual(await runs(normal, ['spawner']), ['', '0', '0', '0', 'granted']);
    assert.deepEqual(await runs(limited, ['spawner']), ['', 'EPERM', line, line]);
    const python = ['python3', '-c', PYTHON];
    assert.deepEqual(await runs(normal, python), ['', '0', '0', '0', '0 0', '0 0', '0 0']);
    assert.deepEqual(await runs(limited, python), [
      '',
      '1',
      `1 ${line}`,
      `1 ${line}`,
      `1 ${line}`,
      line,
      line,
    ]);
    const { client } = limited;
    let shown = '';
    const terminal = await client.openTerminal(['bash', '-c', 'sudo id -u'], {
      cwd: '/tmp',
      onData: (bytes) => (shown += new TextDecoder().decode(bytes)),
    });
    assert.equal(await terminal.exited, 1);
    assert.equal(shown.replaceAll('\r', ''), REFUSED);
    assert.deepEqual(asked, []);
  });
}

test('a detached process keeps sudo: false after its parent, and then its connection, are gone', async (t) => {
  const { kernel, connect, written } = await boot(t, { policy: 'NOPASSWD cone Cmnd *' });
  const limited = await connect({ sudo: false });
  const script =
    'until [ -e /tmp/go ]; do sleep 0.05; done; { echo $PPID; sudo id -u; bash -c "sudo id -u"; echo end; } > /tmp/late 2>&1';
  assert.equal((await limited.sh(`( ( ${script} ) & )`)).status, 0);
  await limited.client.close();
  await kernel.writeFile('/tmp/go', '');
  assert.equal(await written('/tmp/late'), `1\n${REFUSED}${REFUSED}end\n`);
});

test('a child whose parent is killed and reaped while its start is still planned keeps sudo: false', async (t) => {
  const { kernel, connect, written } = await boot(t, { policy: 'NOPASSWD cone Cmnd *' });
  await kernel.writeFile(
    '/tmp/late.sh',
    '#!/usr/bin/env bash\n{ sudo id -u; echo end; } > /tmp/late 2>&1\n',
    { mode: 0o755 }
  );
  await program(
    kernel,
    'leaver',
    "export default async (ctx) => { await ctx.spawn({ argv: ['/tmp/late.sh'] }); }"
  );
  const handle = await (await kernel.root.getDirectoryHandle('tmp')).getFileHandle('late.sh');
  const proto = Object.getPrototypeOf(handle);
  const { getFile } = proto;
  const planning = Promise.withResolvers();
  const resume = Promise.withResolvers();
  t.mock.method(proto, 'getFile', async function (...args) {
    if (this.name === 'late.sh') {
      planning.resolve();
      await resume.promise;
    }
    return getFile.apply(this, args);
  });
  const { client } = await connect({ sudo: false });
  const leaver = await client.spawn(['leaver'], { cwd: '/tmp' });
  await planning.promise;
  await leaver.signal('SIGKILL');
  assert.deepEqual(await leaver.ended, { status: 137, signal: 'SIGKILL' });
  assert.deepEqual(await client.ps(), []);
  resume.resolve();
  assert.equal(await written('/tmp/late'), `${REFUSED}end\n`);
});

test('a sudo: false process cannot install a crontab, by crontab or by writing the files, and can still list and remove one', async (t) => {
  const { kernel, connect, text } = await boot(t, { policy: 'NOPASSWD cone Cmnd *' });
  const normal = await connect();
  const limited = await connect({ sudo: false });
  const kept = '@daily echo kept\n';
  assert.equal((await normal.sh(`printf '${kept}' | crontab -`)).status, 0);
  const why = "crontab: not allowed: a job would run without this connection's restrictions\n";
  assert.deepEqual(await limited.sh("echo '* * * * * sudo id' | crontab -"), {
    status: 1,
    stdout: '',
    stderr: why,
  });
  const edited = await limited.sh('EDITOR="echo @daily x >" crontab -e');
  assert.equal(edited.status, 1);
  assert.ok(edited.stderr.startsWith(why), edited.stderr);
  assert.deepEqual(await limited.sh('crontab -l'), { status: 0, stdout: kept, stderr: '' });
  assert.equal((await limited.sh('crontab -r')).status, 0);
  assert.equal((await normal.sh('crontab -l')).status, 1);
  const root = await connect({ sudo: false, user: 'root' });
  const before = await text('/etc/crontab');
  const direct = await root.sh(
    'ln -s /etc/crontab /tmp/tab; echo "* * * * * root sudo id" >> /etc/crontab; echo $?; echo x > /tmp/tab; echo $?; echo x > /var/spool/cron/crontabs/cone; echo $?'
  );
  assert.equal(direct.stdout, '1\n1\n1\n', direct.stderr);
  assert.equal(await text('/etc/crontab'), before);
  assert.equal(await text('/var/spool/cron/crontabs/cone'), undefined);
});

test("a root client's sudoRun is refused and logged with sudo: false, and still runs a normal connection's request without it", async (t) => {
  const { kernel, asked, connect, text } = await boot(t, {
    policy: 'cone Cmnd *',
    answer: 'deny',
  });
  const normal = await connect({ tag: 'person' });
  assert.equal((await normal.sh('sudo id -u')).status, 1);
  const [request] = asked;
  const limited = await connect({ sudo: false, user: 'root' });
  await assert.rejects(limited.client.sudoRun(request), {
    code: 'EPERM',
    message: REFUSED.trim(),
  });
  assert.match(
    (await kernel.sudoAudit()).at(-1),
    / ; DENIED='?sudo.is.turned.off.for.this.connection'? ; COMMAND=\S+id -u$/
  );
  const root = await connect({ user: 'root' });
  const run = await root.client.sudoRun(request, { stdout: '/tmp/out' });
  assert.deepEqual(await run.ended, { status: 0 });
  assert.equal(await text('/tmp/out'), '0\n');
});

test('the async host, which runs no JS programs and so no sudo, refuses sudoRun and processes with the same options', {
  skip: typeof WebAssembly.Suspending !== 'function',
}, async (t) => {
  const { connect } = await boot(t, {
    policy: 'NOPASSWD cone Cmnd *',
    blocking: 'async',
    emscripten: 'kernel',
  });
  const limited = await connect({ sudo: false, user: 'root' });
  const normal = await connect({ user: 'root' });
  const script = 'sudo id -u; id -u';
  for (const { sh } of [normal, limited]) {
    assert.deepEqual(await sh(script), {
      status: 0,
      stdout: '0\n',
      stderr: 'the async process host runs no JS programs\n',
    });
  }
  const request = {
    id: 'by-hand',
    user: 'cone',
    uid: 1000,
    target: 'root',
    argv: ['id', '-u'],
    path: '/usr/bin/id',
    cwd: '/tmp',
    stdin: 'none',
    rootOnly: {},
  };
  const answer = ({ client }) => client.sudoRun(request).then(String, (err) => err.message);
  assert.equal(await answer(limited), REFUSED.trim());
  assert.notEqual(await answer(normal), REFUSED.trim());
  const none = await connect({ spawn: false });
  await assert.rejects(none.client.run(['id'], { cwd: '/' }), { code: 'EPERM' });
});

test('sudo: false holds when users are off or only reported', async (t) => {
  for (const users of ['off', 'report']) {
    const kernel = await createNodeKernel({ users, onDenial: () => {} });
    t.after(() => kernel.terminate());
    await install(kernel, 'wasm-bash');
    const limited = await attachKernel(await kernel.connect({ sudo: false }));
    const normal = await attachKernel(await kernel.connect());
    const run = (client) => client.run(['sudo', 'bash', '-c', 'echo ran'], { cwd: '/' });
    assert.equal((await run(normal)).stdout, 'ran\n');
    const got = await run(limited);
    assert.deepEqual([got.status, got.stdout, got.stderr], [1, '', REFUSED]);
    assert.equal((await kernel.sudoAudit()).length, 1);
  }
});

test('spawn: false refuses run, spawn, openTerminal and sudoRun, starts nothing, and leaves files and other connections alone', async (t) => {
  const { kernel, asked, connect, text } = await boot(t, {
    policy: 'cone Cmnd *',
    answer: 'deny',
  });
  const normal = await connect();
  assert.equal((await normal.sh('sudo touch /tmp/ran')).status, 1);
  const { client } = await connect({ spawn: false, user: 'root' });
  const refusal = (op) => ({
    code: 'EPERM',
    message: `EPERM: ${op}: this connection may not start programs`,
  });
  const touch = ['touch', '/tmp/ran'];
  await assert.rejects(client.run(touch, { cwd: '/' }), refusal('spawn'));
  await assert.rejects(client.spawn(touch, { cwd: '/' }), refusal('spawn'));
  await assert.rejects(client.openTerminal(touch, { cwd: '/' }), refusal('open-terminal'));
  await assert.rejects(client.sudoRun(asked[0]), refusal('sudo-run'));
  assert.deepEqual(await client.ps(), []);
  assert.equal(await text('/tmp/ran'), undefined);
  await client.fs.writeFile('/tmp/note', 'kept');
  assert.equal(await client.fs.readText('/tmp/note'), 'kept');
  assert.deepEqual(await normal.sh('cat /tmp/note'), { status: 0, stdout: 'kept', stderr: '' });
  assert.equal((await kernel.sudoAudit()).length, 1);
});

for (const users of ['enforce', 'off']) {
  test(`a restricted client cannot start a job by writing cron's files, with users: '${users}'`, async (t) => {
    const kernel = await createNodeKernel({ users });
    t.after(() => kernel.terminate());
    const normal = await attachKernel(await kernel.connect());
    await normal.fs.writeFile('/etc/crontab', '');
    await normal.fs.symlink('/etc/crontab', '/tmp/tab');
    await normal.fs.symlink('/var/spool/cron', '/tmp/spool');
    await normal.fs.writeFile('/tmp/job', '* * * * * root touch /tmp/ran\n');
    const { fs } = await attachKernel(await kernel.connect({ spawn: false }));
    const job = '* * * * * root touch /tmp/ran\n';
    for (const attempt of [
      () => fs.writeFile('/etc/crontab', job),
      () => fs.writeFile('/tmp/tab', job),
      () => fs.writeFile('/tmp/spool/crontabs/root', job),
      () => fs.rename('/tmp/job', '/etc/crontab'),
      () => fs.rename('/tmp/job', '/tmp/spool/crontabs/root'),
      () => fs.symlink('/tmp/job', '/var/spool/cron/crontabs/root'),
      () => fs.rename('/var/spool', '/tmp/moved'),
      () => fs.rm('/etc/crontab'),
    ]) {
      await assert.rejects(attempt(), { code: 'EACCES' }, String(attempt));
    }
    assert.equal(await fs.readText('/etc/crontab'), '');
    await fs.rename('/tmp/job', '/tmp/job2');
    await fs.rm('/tmp/tab');
    await fs.writeFile('/etc/motd', 'hi');
  });
}

test('readonly: true reads and watches, refuses every other operation of the protocol, and an operation nobody decided on', async (t) => {
  const { READ_ONLY_FS, READ_ONLY_OPS } = await import('../../src/client/refusals.ts');
  const fetched = [];
  const transport = {
    traits: { manualRedirects: true, encodedBodies: true, maxRequestBody: 1024, websocket: true },
    fetch: async (req) => {
      fetched.push(req.url);
      throw new Error('sent');
    },
    websocket: async (req) => {
      fetched.push(req.url);
      throw new Error('sent');
    },
  };
  const { kernel, connect } = await boot(t, { network: { transport } });
  const { client } = await connect({ readonly: true });
  const normal = await connect();
  const made = await normal.sh(
    'printf text > f; mkfifo p; ln -s p to-p; ln -s f to-f; mkdir d; echo x > d/x'
  );
  assert.equal(made.status, 0, made.stderr);

  const { fs } = client;
  assert.equal(await fs.readText('/tmp/f'), 'text');
  assert.equal(await fs.readText('/tmp/to-f'), 'text');
  assert.equal((await fs.stat('/tmp/to-f')).size, 4);
  assert.equal((await fs.lstat('/tmp/to-f')).isSymbolicLink, true);
  assert.equal(await fs.readlink('/tmp/to-f'), 'f');
  assert.equal(await fs.realpath('/tmp/to-f'), '/tmp/f');
  assert.deepEqual(await fs.readdir('/tmp/d'), ['x']);
  assert.equal(await fs.exists('/tmp/none'), false);
  const changed = Promise.withResolvers();
  const watch = await fs.watch(['/tmp/f'], {}, changed.resolve);
  await normal.client.fs.writeFile('/tmp/f', 'more');
  assert.deepEqual(await changed.promise, { paths: ['/tmp/f'] });
  watch.close();
  await kernel.writeFile('/root/secret', 's', { mode: 0o600 });
  await assert.rejects(fs.readFile('/root/secret'), { code: 'EACCES' });
  await assert.rejects(fs.readFile('/tmp/d'), { code: 'EISDIR' });
  await assert.rejects(fs.readFile('/tmp/none'), { code: 'ENOENT' });
  for (const path of ['/tmp/p', '/tmp/to-p']) {
    await assert.rejects(fs.readFile(path), {
      code: 'EPERM',
      message: 'EPERM: /tmp/p: this connection may only read regular files',
    });
  }

  const reads = ['exists', 'lstat', 'readFile', 'readdir', 'readlink', 'realpath', 'stat'];
  const changes = ['mkdir', 'rename', 'rm', 'symlink', 'writeFile'];
  assert.deepEqual(Object.keys(READ_ONLY_FS).sort(), [...reads, ...changes].sort());
  const allowed = ['detach', 'fs', 'unwatch', 'watch'];
  const denied = [
    'dial',
    'kill',
    'mount',
    'mounts',
    'open-terminal',
    'ps',
    'serve-cdp',
    'serve-facade',
    'spawn',
    'sudo-run',
    'terminal',
    'trace',
    'umount',
    'unserve-cdp',
    'unserve-facade',
    'untrace',
  ];
  assert.deepEqual(Object.keys(READ_ONLY_OPS).sort(), [...allowed, ...denied].sort());

  const port = await kernel.connect({ user: 'cone', readonly: true });
  const waiting = new Map();
  port.addEventListener('message', ({ data }) => waiting.get(data.nid ?? data.id ?? 0)?.(data));
  port.start();
  let ids = 0;
  const send = (message) => {
    const { promise, resolve } = Promise.withResolvers();
    const id = message.hello ? 0 : ++ids;
    waiting.set(id, resolve);
    port.postMessage({ ...message, ...(message.net ? { nid: id } : { id }) });
    return promise;
  };
  assert.equal((await send({ hello: { protocol: [1, 0] } })).hello.traits.unavailable, true);
  for (const op of [...denied, 'constructor', 'later']) {
    const answer = await send({
      op,
      argv: ['touch', '/tmp/ran'],
      options: { cwd: '/' },
      spec: { type: 'tmpfs', source: 'none', target: '/home/cone' },
      pid: -1,
      signal: 'SIGKILL',
      port: 80,
      name: 'link',
      tag: 'x',
    });
    assert.deepEqual([op, answer.code, answer.started], [op, 'EPERM', undefined]);
  }
  for (const method of [...changes, 'chmod', '__proto__']) {
    const answer = await send({ op: 'fs', method, args: ['/tmp/f', '/tmp/g'] });
    assert.deepEqual([method, answer.code], [method, 'EROFS']);
  }
  const url = 'https://example.invalid/';
  const sent = await send({ net: 'fetch', url, method: 'GET', headers: [] });
  assert.deepEqual([sent.net, sent.code], ['error', 'EPERM']);
  const socket = await send({ net: 'ws-open', url, protocols: [], headers: [] });
  assert.notEqual(socket.net, 'ws-opened');
  assert.deepEqual(fetched, []);
  assert.equal(await normal.client.fs.readText('/tmp/f'), 'more');
  assert.deepEqual((await normal.client.fs.readdir('/tmp')).sort(), [
    'd',
    'f',
    'p',
    'to-f',
    'to-p',
  ]);
});

const CRON_JS = `export default async function main(ctx) {
  const tried = (work) => work().then(() => 'done', (e) => e.code);
  const job = '* * * * * root echo x\\n';
  const out = [
    await tried(() => ctx.fs.writeFile('/etc/crontab', job)),
    await tried(() => ctx.fs.writeFile('/tmp/tab', job)),
    await tried(() => ctx.fs.rename('/tmp/job', '/var/spool/cron/crontabs/root')),
    await tried(() => ctx.fs.writeFile('/tmp/js', 'x')),
  ];
  await ctx.write(1, out.join());
}`;

const CRON_PYTHON = `
import errno, os
def tried(work):
    try:
        work(); return 'done'
    except OSError as e: return errno.errorcode[e.errno]
def put(path):
    with open(path, 'a') as f: f.write('* * * * * root echo x\\n')
print(','.join(tried(w) for w in [
    lambda: put('/etc/crontab'), lambda: put('/tmp/tab'),
    lambda: os.link('/etc/crontab', '/tmp/hard'), lambda: put('/tmp/py')]), end='')
`;

for (const users of ['off', 'report', 'enforce']) {
  test(`a restricted root process of any kind cannot write cron's files, and writes others as before, with users: '${users}'`, {
    timeout: 120_000,
  }, async (t) => {
    const kernel = await createNodeKernel({ users, onDenial: () => {} });
    t.after(() => kernel.terminate());
    for (const name of ['wasm-bash', 'wasm-coreutils', 'wasix-python']) await install(kernel, name);
    await program(kernel, 'cronjs', CRON_JS);
    const setup = 'echo "# kept" > /etc/crontab; ln -s /etc/crontab /tmp/tab; echo x > /tmp/job';
    assert.equal((await kernel.run(['bash', '-c', setup], { cwd: '/' })).status, 0);
    const client = await attachKernel(await kernel.connect({ sudo: false }));
    const run = async (...argv) => (await client.run(argv, { cwd: '/' })).stdout;
    const shell =
      'for f in /etc/crontab /tmp/tab /var/spool/cron/crontabs/root /tmp/sh; do ( echo "* * * * * root echo x" >> $f ) 2>/dev/null; echo $?; done; mv /etc/crontab /tmp/moved 2>/dev/null; echo $?';
    assert.equal(await run('bash', '-c', shell), '1\n1\n1\n0\n1\n');
    const refused = Array(3).fill(users === 'off' ? 'EROFS' : 'EACCES');
    assert.equal(await run('cronjs'), [...refused, 'done'].join());
    assert.equal(await run('python3', '-c', CRON_PYTHON), [...refused, 'done'].join());
    assert.equal(new TextDecoder().decode(await kernel.readFile('/etc/crontab')), '# kept\n');
    const normal = await kernel.run(['bash', '-c', 'echo "# more" >> /etc/crontab'], { cwd: '/' });
    assert.equal(normal.status, 0, normal.stderr);
  });
}

test('a read-only client reads the file it checked: a rename onto it waits for the read, and the next read refuses what is there then', async (t) => {
  const { kernel, connect } = await boot(t);
  const { client } = await connect({ readonly: true });
  const normal = await connect();
  assert.equal((await normal.sh('printf text > f; mkfifo p; ln -s f to-f')).status, 0);
  const file = await (await kernel.root.getDirectoryHandle('tmp')).getFileHandle('f');
  const proto = Object.getPrototypeOf(file);
  const { getFile } = proto;
  const reading = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const hold = t.mock.method(proto, 'getFile', async function (...args) {
    const found = await getFile.apply(this, args);
    if (this.name !== 'f') return found;
    return Object.defineProperty(found, 'arrayBuffer', {
      value: async () => {
        reading.resolve();
        await resume.promise;
        return Blob.prototype.arrayBuffer.call(found);
      },
    });
  });
  const read = client.fs.readText('/tmp/to-f');
  await reading.promise;
  let moved = false;
  const move = normal.client.fs.rename('/tmp/p', '/tmp/f').then(() => {
    moved = true;
  });
  await delay(100);
  assert.equal(moved, false);
  resume.resolve();
  assert.equal(await read, 'text');
  await move;
  hold.mock.restore();
  await assert.rejects(client.fs.readFile('/tmp/to-f'), { code: 'EPERM' });
});

async function mounted(t) {
  const dir = await mkdtemp(join(tmpdir(), 'slicc-readonly-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'f'), 'host');
  await writeFile(join(dir, 'kept'), 'host');
  await chmod(dir, 0o755);
  await chmod(join(dir, 'f'), 0o644);
  await chmod(join(dir, 'kept'), 0o600);
  const proxy = await hostfsProxy({ folders: { project: dir }, capabilities: { ranges: true } });
  t.after(() => proxy.close());
  const { kernel, connect } = await boot(t, {
    hostfs: (mount, { readonly }) => proxy.grant(mount, readonly),
  });
  await kernel.writeFile('/mnt/h/.keep', '');
  await kernel.mount({ type: 'hostfs', source: 'project', target: '/mnt/h' });
  await kernel.writeFile('/mnt/t/.keep', '');
  await kernel.mount({ type: 'tmpfs', source: 'none', target: '/mnt/t' });
  await kernel.writeFile('/mnt/t/f', 'memory');
  await kernel.writeFile('/tmp/f', 'root');
  const admin = await connect({ user: 'root' });
  const clients = async (user) => ({
    readonly: (await connect({ user, readonly: true })).client.fs,
    normal: (await connect({ user })).client.fs,
  });
  return { kernel, admin: admin.client.fs, clients, counts: proxy.counts };
}

test('readFile, stat, lstat and realpath of a read-only client, on a path and on a link to it: the root and tmpfs give all four, and hostfs all but readFile, which asks the host for no bytes', async (t) => {
  const { admin, clients, counts } = await mounted(t);
  const files = { '/tmp/f': 'root', '/mnt/t/f': 'memory', '/mnt/h/f': 'host' };
  const aliases = { '/tmp/f': '/alias-root', '/mnt/t/f': '/alias-tmpfs', '/mnt/h/f': '/alias' };
  for (const [target, alias] of Object.entries(aliases)) await admin.symlink(target, alias);
  const users = await Promise.all(['root', 'cone'].map(clients));
  for (const { readonly } of users)
    for (const [target, text] of Object.entries(files))
      for (const path of [target, aliases[target]]) {
        if (target === '/mnt/h/f')
          await assert.rejects(readonly.readFile(path), { code: 'ENOTSUP' }, path);
        else assert.equal(await readonly.readText(path), text, path);
        const st = await readonly.stat(path);
        assert.deepEqual([st.isFile, st.isSymbolicLink, st.size], [true, false, text.length], path);
        const own = await readonly.lstat(path);
        assert.deepEqual(
          [own.isFile, own.isSymbolicLink],
          [path === target, path !== target],
          path
        );
        assert.equal(await readonly.realpath(path), target);
      }
  assert.deepEqual([counts.opens, counts.reads], [0, 0]);
  for (const { readonly, normal } of users)
    for (const target of Object.keys(files))
      for (const path of [target, aliases[target]])
        for (const method of ['stat', 'lstat', 'realpath'])
          assert.deepEqual(await readonly[method](path), await normal[method](path), path);
  for (const { normal } of users)
    for (const path of ['/mnt/h/f', '/alias']) assert.equal(await normal.readText(path), 'host');
  assert.ok(counts.opens > 0 && counts.reads > 0);
});

test('a read-only client is refused where a normal client of its user is, before it learns where a link leads', async (t) => {
  const { kernel, admin, clients } = await mounted(t);
  await kernel.writeFile('/closed/.keep', '');
  const links = { '/closed/root': '/tmp/f', '/closed/host': '/mnt/h/f', '/closed/none': '/none' };
  for (const [link, target] of Object.entries(links)) await admin.symlink(target, link);
  await admin.symlink('/mnt/h/kept', '/kept');
  await kernel.chmod('/closed', 0o700);
  const { readonly, normal } = await clients('cone');
  const refusal = (fs, method, path) =>
    fs[method](path).then(
      () => assert.fail(`${method} ${path}`),
      ({ code, message }) => ({ code, message })
    );
  for (const link of Object.keys(links))
    for (const method of ['readFile', 'stat', 'lstat', 'realpath']) {
      const refused = await refusal(readonly, method, link);
      assert.equal(refused.code, 'EACCES', `${method} ${link}`);
      assert.deepEqual(refused, await refusal(normal, method, link));
    }
  for (const path of ['/mnt/h/kept', '/kept']) {
    assert.deepEqual(
      await refusal(readonly, 'readFile', path),
      await refusal(normal, 'readFile', path)
    );
    assert.equal((await refusal(readonly, 'readFile', path)).code, 'EACCES');
    assert.equal((await readonly.stat(path)).size, 4);
  }
});

test('without object references, a checked read notices another tab, retries, and never opens a special file or an unknown mount', async () => {
  const { readRegular } = await import('../../src/client/regular-file.ts');
  const { PathMarks } = await import('../../src/fs/unlinked.ts');
  const entry = (more = {}) => ({
    isFile: true,
    isDirectory: false,
    isSymbolicLink: false,
    mode: 0o100644,
    size: 4,
    ino: 1,
    ctime: new Date(1000),
    mtime: new Date(1000),
    ...more,
  });
  const attempt = async (stats, more = {}) => {
    const calls = { stat: 0, read: 0 };
    const next = () => stats[Math.min(calls.stat++, stats.length - 1)];
    const noLinks = {
      lstat: async () => next(),
      stat: async () => ({}),
      readFileBuffer: async () => {
        calls.read++;
        return new TextEncoder().encode('text');
      },
    };
    const fs = {
      resolvePath: (_, path) => path,
      lstat: async () => ({ isSymbolicLink: false, isDirectory: true }),
      readlink: () => assert.fail('no link'),
    };
    const files = {
      fs,
      noLinks,
      marks: new PathMarks(),
      mountType: () => undefined,
      shared: () => true,
      ...more,
    };
    const result = await readRegular(files, '/f', async () => undefined).then(
      (bytes) => new TextDecoder().decode(bytes),
      (err) => err.code
    );
    return [result, calls.stat, calls.read];
  };
  const other = entry({ ino: 2 });
  const moved = entry({ ctime: new Date(2000) });
  assert.deepEqual(await attempt([entry()]), ['text', 2, 1]);
  assert.deepEqual(await attempt([entry(), other, other]), ['text', 4, 2]);
  assert.deepEqual(await attempt([entry(), moved, moved]), ['text', 4, 2]);
  assert.deepEqual(await attempt([entry(), entry({ isFile: false, isFifo: true })]), [
    'EPERM',
    3,
    1,
  ]);
  let ino = 0;
  const changing = Array.from({ length: 20 }, () => entry({ ino: ++ino }));
  assert.deepEqual(await attempt(changing), ['ESTALE', 10, 5]);
  assert.deepEqual(await attempt([entry(), other], { shared: () => false }), ['text', 1, 1]);
  for (const special of [
    { isFifo: true },
    { isSocket: true },
    { isFile: false },
    { mode: 0o020666 },
    { isSymbolicLink: true },
  ])
    assert.deepEqual(await attempt([entry(special)]), ['EPERM', 1, 0], JSON.stringify(special));
  for (const type of ['hostfs', 'fsa', 'package'])
    assert.deepEqual(await attempt([entry()], { mountType: () => type }), ['ENOTSUP', 0, 0]);
  assert.deepEqual(await attempt([entry()], { mountType: () => 'tmpfs' }), ['text', 2, 1]);
});
