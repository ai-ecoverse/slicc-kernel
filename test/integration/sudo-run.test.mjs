import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inProcessMount } from '../../dist/driver.js';
import { attachKernel, createNodeKernel } from '../../dist/node.js';
import { tmpfs } from '../../src/mount/tmpfs.ts';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const OUT = '/home/cone/.slicc/sudo-runs';
const quote = (s) => `'${s.replaceAll("'", `'\\''`)}'`;
const sha = (text) => createHash('sha256').update(text).digest('hex');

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

async function boot(t, reply = () => 'deny') {
  const asked = [];
  const kernel = await createNodeKernel({
    users: 'enforce',
    approve: (req) => {
      asked.push(req);
      return reply(req);
    },
  });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasm-bash');
  await install(kernel, 'wasm-coreutils');
  await kernel.users.add({ name: 'cone', groups: ['sudo'], umask: 0o022 });
  const root = async (script) => {
    const r = await kernel.run(['bash', '-c', script], { cwd: '/' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const cone = (script, options = {}) =>
    kernel.run(['bash', '-c', script], { cwd: '/home/cone', user: 'cone', ...options });
  const ask = async (script, options) => {
    const n = asked.length;
    const r = await cone(script, options);
    assert.equal(asked.length, n + 1, r.stderr);
    return asked.at(-1);
  };
  const client = await attachKernel(await kernel.connect({ tag: 'agent' }), { locks: null });
  t.after(() => client.close());
  const made = await cone(`mkdir -p ${OUT}`);
  assert.equal(made.status, 0, made.stderr);
  return { kernel, root, cone, ask, asked, client, logged: () => kernel.sudoAudit() };
}

async function refused(run, code, message) {
  await assert.rejects(run, (err) => {
    assert.equal(err.code, code);
    assert.equal(err.message, message);
    return true;
  });
}

async function selfLink(cone, path) {
  const made = await cone(`ln -sT ${path} ${path}`);
  assert.deepEqual([made.status, made.stderr], [0, '']);
}

async function running(client, tag) {
  return (await client.ps()).filter((p) => p.tags?.includes(tag)).map((p) => p.argv);
}

async function neverStarted({ cone, client }, tag, link) {
  assert.deepEqual(await running(client, tag), []);
  const left = await cone(`readlink ${link}; ls ${OUT}/ran`);
  assert.equal(left.stdout, `${link}\n`);
}

async function holding(kernel, root) {
  const files = tmpfs();
  const gates = new Map();
  const open = async (path, flags) => {
    const gate = gates.get(`/held${path}`);
    gate?.reached.resolve();
    await gate?.released.promise;
    return files.open(path, flags);
  };
  await root('mkdir /held');
  await kernel.mount(
    inProcessMount(
      { type: 'held', source: 'none', target: '/held' },
      { handlers: { ...files, open }, capabilities: { chmod: true, owners: true, attrTtl: 0 } }
    )
  );
  await root('chmod 1777 /held');
  return (path) => {
    const gate = { reached: Promise.withResolvers(), released: Promise.withResolvers() };
    gates.set(path, gate);
    return { reached: gate.reached.promise, release: gate.released.resolve };
  };
}

test('a request that went unanswered runs later as root, detached, with its output in files the caller owns', async (t) => {
  const { root, ask, client, logged } = await boot(t);
  const req = await ask('sudo bash -c \'cat; tty; echo "$SUDO_USER $PWD"; id -u; echo oops >&2\'');
  assert.equal(req.stdin, 'none');
  const events = [];
  const traced = await client.trace(`sudo-run:${req.id}`, (batch) => {
    events.push(...batch.events);
  });
  t.after(() => traced.close());
  const run = await client.sudoRun(req, {
    stdout: `${OUT}/a.out`,
    stderr: `${OUT}/a.err`,
    tag: `sudo-run:${req.id}`,
  });
  assert.equal(run.pgid, run.pid);
  assert.deepEqual(await run.ended, { status: 0 });
  assert.equal(await root(`cat ${OUT}/a.out`), 'not a tty\ncone /home/cone\n0\n');
  assert.equal(await root(`cat ${OUT}/a.err`), 'oops\n');
  assert.equal(
    await root(`stat -c '%U %G %a' ${OUT}/a.out ${OUT}/a.err`),
    'cone cone 600\ncone cone 600\n'
  );
  const line = (await logged()).find((l) => l.includes(`REPLAY=${req.id}`));
  assert.equal(
    line,
    `sudo: cone : TTY=unknown ; PWD=/home/cone ; USER=root ; REPLAY=${req.id} ; COMMAND=/usr/bin/bash -c 'cat; tty; echo "$SUDO_USER $PWD"; id -u; echo oops >&2'`
  );
  for (let i = 0; i < 100 && !events.some((e) => e.type === 'exit' && e.pid === run.pid); i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const first = events.find((e) => e.type === 'exec' && e.pid === run.pid);
  assert.deepEqual([first.argv, first.uid, first.ppid], [['bash', '-c', req.argv[2]], 0, 1]);
  assert.ok(events.some((e) => e.type === 'exec' && e.argv[0] === 'id' && e.uid === 0));
  assert.ok(events.some((e) => e.type === 'exit' && e.pid === run.pid && e.status === 0));
});

test('replay validates the UTF-8 argument boundary before account lookup', async (t) => {
  const { kernel, ask } = await boot(t);
  const req = await ask('sudo true');
  const replay = (last) => kernel.sudoRun({ ...req, user: 'no-such-user', argv: ['true', last] });
  const exact = 'é'.repeat((1024 * 1024 - 6) / 2);
  await assert.rejects(replay(exact), { code: 'ENOENT' });
  await assert.rejects(replay(exact + 'x'), { code: 'EINVAL' });
});

test('the run carries the request’s tags and the caller’s, leads a session of its own, and outlives the client that started it', async (t) => {
  const { kernel, ask, client } = await boot(t);
  await refused(
    kernel.sudoRun({ id: 'x', user: 'cone', uid: 1000, argv: ['true\0'] }),
    'EINVAL',
    "sudo: that isn't a sudo request this kernel can run"
  );
  await refused(
    kernel.sudoRun({}),
    'EINVAL',
    "sudo: that isn't a sudo request this kernel can run"
  );
  const req = await ask('sudo sleep 60', { tag: 'scoop-x' });
  assert.equal(req.tag, 'scoop-x');
  const exits = [];
  const traced = await client.trace('sudo-run:1', ({ events }) => {
    exits.push(...events.filter((e) => e.type === 'exit'));
  });
  t.after(() => traced.close());
  const port = await kernel.connect({ tag: 'agent' });
  const starter = await attachKernel(port, { locks: null });
  const run = await starter.sudoRun(req, { tag: ['sudo-run:1', 'scoop-x'] });
  await starter.close();
  await assert.rejects(run.ended, { name: 'KernelGoneError' });
  const row = (await client.ps()).find((p) => p.pid === run.pid);
  assert.deepEqual(
    [row.argv, row.uid, row.tty, row.sid, row.pgid, row.tag, row.tags],
    [['sleep', '60'], 0, null, run.pid, run.pid, 'agent', ['agent', 'scoop-x', 'sudo-run:1']]
  );
  await client.kill(-run.pgid, 'SIGTERM');
  for (let i = 0; i < 100 && exits.length === 0; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.deepEqual(
    exits.map(({ pid, status, signal }) => ({ pid, status, signal })),
    [{ pid: run.pid, status: 143, signal: 'SIGTERM' }]
  );
  const again = await kernel.sudoRun(req, { tag: 'embedder' });
  const own = (await client.ps()).find((p) => p.pid === again.pid);
  assert.deepEqual(own.tags, ['scoop-x', 'embedder']);
  await client.kill(-again.pgid, 'SIGKILL');
  assert.deepEqual(await again.ended, { status: 137, signal: 'SIGKILL' });
});

test('a client bound to a user, a sudo -v request and a request that read a pipe or a file are refused', async (t) => {
  const { kernel, ask, client } = await boot(t);
  const req = await ask('sudo true');
  const bound = await attachKernel(await kernel.connect({ user: 'cone' }), { locks: null });
  t.after(() => bound.close());
  await refused(bound.sudoRun(req), 'EPERM', 'sudo: only a root client may run a sudo request');
  const validate = await ask('sudo -v');
  await refused(client.sudoRun(validate), 'EINVAL', 'sudo: a sudo -v request runs no command');
  const piped = await ask('echo x | sudo cat');
  assert.equal(piped.stdin, 'pipe');
  await refused(
    client.sudoRun(piped),
    'EINVAL',
    'sudo: the request read a pipe, and that input is gone'
  );
  const filed = await ask('sudo cat < /etc/passwd');
  assert.equal(filed.stdin, 'file');
  await refused(
    client.sudoRun(filed),
    'EINVAL',
    'sudo: the request read a file, and that input is gone'
  );
});

test('an authorized replay whose output file cannot open is not logged again as a policy denial', async (t) => {
  const { kernel, ask, client } = await boot(t);
  const req = await ask('sudo id -u');
  await assert.rejects(client.sudoRun(req, { stdout: '/root/private-output' }), { code: 'EACCES' });
  const lines = await kernel.sudoAudit();
  assert.equal(lines.length, 2);
  assert.match(lines[0], / ; DENIED='approval denied' ; /);
  assert.ok(lines[1].endsWith(` ; REPLAY=${req.id} ; COMMAND=/usr/bin/id -u`));
});

test('a user that is gone or has another uid, or may no longer ask, is refused', async (t) => {
  const { kernel, ask, client } = await boot(t);
  const req = await ask('sudo id -un');
  await refused(client.sudoRun({ ...req, uid: 4242 }), 'EPERM', 'sudo: cone is no longer uid 4242');
  await refused(client.sudoRun({ ...req, user: 'ghost' }), 'ENOENT', 'sudo: unknown user ghost');
  await refused(client.sudoRun({ ...req, target: 'ghost' }), 'ENOENT', 'sudo: unknown user ghost');
  await kernel.groups.removeMember('sudo', 'cone');
  await refused(
    client.sudoRun(req),
    'EACCES',
    'sudo: cone may no longer ask to run id -un as root'
  );
  await kernel.groups.addMember('sudo', 'cone');
  const run = await client.sudoRun(req, { stdout: `${OUT}/id.out` });
  assert.deepEqual(await run.ended, { status: 0 });
});

test('a command that now resolves elsewhere or changed, a directory that moved or is shut, and an argument no longer root-only are refused', async (t) => {
  const { root, cone, ask, client } = await boot(t);
  const write = async (path, text) => {
    const r = await cone(`printf %s ${quote(text)} > ${path} && chmod 755 ${path}`);
    assert.equal(r.status, 0, r.stderr);
  };
  await write('/home/cone/a.sh', '#!/bin/bash\necho a\n');
  await write('/home/cone/b.sh', '#!/bin/bash\necho b\n');
  await cone('ln -s a.sh t.sh && mkdir work');
  const linked = await ask('sudo ./t.sh');
  assert.equal(linked.path, '/home/cone/a.sh');
  await cone('ln -sf b.sh t.sh');
  await refused(client.sudoRun(linked), 'EPERM', 'sudo: ./t.sh changed since it was requested');
  await cone('rm t.sh');
  await refused(client.sudoRun(linked), 'ENOENT', 'sudo: ./t.sh: command not found');
  const script = await ask('sudo ./a.sh');
  assert.deepEqual(script.userWritable, [
    { path: '/home/cone/a.sh', sha256: sha('#!/bin/bash\necho a\n') },
  ]);
  await write('/home/cone/a.sh', '#!/bin/bash\necho swapped\n');
  await refused(client.sudoRun(script), 'EPERM', 'sudo: ./a.sh changed since it was requested');
  const inWork = await ask('sudo true', { cwd: '/home/cone/work' });
  await cone('chmod 0 work');
  await refused(
    client.sudoRun(inWork),
    'EACCES',
    "sudo: cannot run in /home/cone/work: it isn't a directory cone can enter"
  );
  await cone('chmod 755 work && mv work old && ln -s old work');
  await refused(
    client.sudoRun(inWork),
    'EACCES',
    'sudo: /home/cone/work changed since it was requested'
  );
  await root('mkdir -p /srv/data && echo hi > /srv/data/f');
  const reading = await ask('sudo cat /srv/data/f');
  assert.equal(reading.rootOnly['/srv/data/f'], true);
  await root('chown cone /srv/data');
  await refused(client.sudoRun(reading), 'EPERM', 'sudo: /srv/data/f is no longer root-only');
});

test('long command words have bounded changed, replay and not-found diagnostics', async (t) => {
  let approve = () => 'deny';
  const { kernel, client, asked } = await boot(t, () => approve());
  const as = { cwd: '/home/cone', user: 'cone' };
  const word = './' + Array(6).fill("'".repeat(185)).join('/') + '/cmd';
  await kernel.writeFile('/etc/sudoers.d/self', 'cone (cone) Cmnd *\n', { mode: 0o440 });
  const path = as.cwd + '/' + word.slice(2);
  const pkg = '/node_modules/asklong';
  await kernel.writeFile(
    pkg + '/package.json',
    JSON.stringify({ slicc: { commands: { asklong: { abi: 'js', module: 'go.mjs' } } } })
  );
  await kernel.writeFile(
    pkg + '/go.mjs',
    'export default async ctx => { const req=await ctx.sudo(["-u","cone",ctx.argv[1],"marker"]); await ctx.write(1,req.error); }'
  );
  const bounded = (text, reason) => {
    assert.ok(Buffer.byteLength(text) <= 4096);
    assert.ok(text.includes('… [sha256=' + sha(JSON.stringify([word, 'marker'])) + ']'));
    assert.ok(text.endsWith(reason));
  };
  bounded((await kernel.run(['asklong', word], as)).stdout, ': command not found');
  await kernel.writeFile(path, '#!/bin/bash\nexit 0\n', { mode: 0o755 });
  const saved = await kernel.run(['asklong', word], as);
  assert.equal(saved.stdout, 'sudo: approval denied');
  const req = asked.at(-1);
  await kernel.writeFile(path, '#!/bin/bash\nexit 1\n');
  await assert.rejects(client.sudoRun(req), (err) => {
    assert.equal(err.code, 'EPERM');
    bounded(err.message, ' changed since it was requested');
    return true;
  });
  approve = async () => {
    await kernel.writeFile(path, '#!/bin/bash\nexit 2\n');
    return { answer: 'once', timestamp: true };
  };
  bounded((await kernel.run(['asklong', word], as)).stdout, ' changed since it was approved');
});

test('a replay that omits a required digest is refused and names the missing fields', async (t) => {
  const { kernel, ask, client } = await boot(t);
  const path = '/home/cone/probe';
  await kernel.writeFile(path, '#!/bin/bash\nexit 0\n', { mode: 0o755 });
  const linked = await kernel.run(['ln', '-s', 'probe', 'alias'], {
    cwd: '/home/cone',
    user: 'cone',
  });
  assert.equal(linked.status, 0, linked.stderr);
  const req = await ask('sudo ./alias');
  assert.match(req.chainSha256, /^[0-9a-f]{64}$/);
  assert.match(req.routeSha256, /^[0-9a-f]{64}$/);
  const changed = 'sudo: ./alias changed since it was requested';
  for (const fields of [['chainSha256'], ['routeSha256'], ['chainSha256', 'routeSha256']]) {
    const saved = { ...req };
    for (const field of fields) delete saved[field];
    await refused(
      client.sudoRun(saved),
      'EPERM',
      `${changed}; the saved request lacks ${fields.join(' and ')}; pass back the whole request from approve unchanged`
    );
  }
  await refused(client.sudoRun({ ...req, chainSha256: '0'.repeat(64) }), 'EPERM', changed);
  await refused(client.sudoRun({ ...req, routeSha256: '0'.repeat(64) }), 'EPERM', changed);
  assert.deepEqual(await (await client.sudoRun(req)).ended, { status: 0 });
});

test('a complete replay reports a changed executable, not a missing digest, when it gains a shebang', async (t) => {
  const { kernel, ask, client } = await boot(t);
  const path = '/home/cone/probe';
  const wasm = await readFile(new URL('fixtures/exetest/bin/exetest.wasm', import.meta.url));
  await kernel.writeFile(path, wasm, { mode: 0o755 });
  const saved = await ask(`sudo ${path}`);
  assert.equal(Object.hasOwn(saved, 'chainSha256'), false);
  assert.deepEqual(saved.userWritable, [{ path, sha256: sha(wasm) }]);
  await kernel.writeFile(path, '#!/bin/bash\nexit 0\n');
  const current = await ask(`sudo ${path}`);
  assert.match(current.chainSha256, /^[0-9a-f]{64}$/);
  await refused(client.sudoRun(saved), 'EPERM', `sudo: ${path} changed since it was requested`);
});

test('output goes only where the caller may write, and the same file for both is opened once', async (t) => {
  const { root, ask, client } = await boot(t);
  const req = await ask("sudo bash -c 'echo out; echo err >&2'");
  await refused(
    client.sudoRun(req, { stdout: '/root/x.out' }),
    'EACCES',
    'sudo: /root/x.out: Permission denied'
  );
  await refused(
    client.sudoRun(req, { stderr: 'x.err' }),
    'EINVAL',
    'sudo: x.err is not an absolute path'
  );
  await refused(
    client.sudoRun(req, { stdout: '/home/cone/none/x.out' }),
    'ENOENT',
    'sudo: /home/cone/none/x.out: No such file or directory'
  );
  await root(`echo stale > ${OUT}/both && chmod 640 ${OUT}/both && chown cone ${OUT}/both`);
  const run = await client.sudoRun(req, { stdout: `${OUT}/both`, stderr: `${OUT}/both` });
  assert.deepEqual(await run.ended, { status: 0 });
  assert.equal(await root(`cat ${OUT}/both; stat -c '%U %a' ${OUT}/both`), 'out\nerr\ncone 640\n');
});

for (const stream of ['stdout', 'stderr']) {
  test(`sudoRun starts the command only once its ${stream} file exists and belongs to the caller`, async (t) => {
    const { kernel, root, ask, client } = await boot(t);
    const hold = await holding(kernel, root);
    const files = { stdout: `${OUT}/a.out`, stderr: `${OUT}/a.err`, [stream]: `/held/${stream}` };
    const { stdout, stderr } = files;
    const req = await ask(
      `sudo bash -c '[ -f ${stdout} ] && [ -f ${stderr} ] && [ "$(stat -c %U ${stdout} ${stderr} | uniq)" = cone ]'`
    );
    const creation = hold(files[stream]);
    const call = client.sudoRun(req, { ...files, tag: 'sudo-run:1' });
    await Promise.race([creation.reached, call]);
    assert.deepEqual(await running(client, 'sudo-run:1'), []);
    creation.release();
    assert.deepEqual(await (await call).ended, { status: 0 });
  });

  test(`sudoRun with a link to itself at its ${stream} path fails with ELOOP, starts nothing and leaves the link in place`, async (t) => {
    const kit = await boot(t);
    const { cone, ask, client } = kit;
    const files = { stdout: `${OUT}/a.out`, stderr: `${OUT}/a.err` };
    const link = files[stream];
    const req = await ask(`sudo bash -c 'echo > ${OUT}/ran; sleep 60'`);
    await selfLink(cone, link);
    const call = client.sudoRun(req, { ...files, tag: 'sudo-run:1' });
    await refused(call, 'ELOOP', `sudo: ${link}: ELOOP`);
    await neverStarted(kit, 'sudo-run:1', link);
  });
}

test('a link to itself put at the stdout path before a sudoRun already sent opens it makes that call fail with ELOOP and start nothing', async (t) => {
  const kit = await boot(t);
  const { kernel, root, cone, ask, client } = kit;
  const hold = await holding(kernel, root);
  const script = '/held/run.sh';
  await kernel.writeFile(script, `#!/bin/bash\necho > ${OUT}/ran\nsleep 60\n`, { mode: 0o755 });
  const req = await ask(`sudo ${script}`);
  const [stdout, stderr] = [`${OUT}/a.out`, `${OUT}/a.err`];
  const reading = hold(script);
  const call = client.sudoRun(req, { stdout, stderr, tag: 'sudo-run:1' });
  await Promise.race([reading.reached, call]);
  await selfLink(cone, stdout);
  reading.release();
  await refused(call, 'ELOOP', `sudo: ${stdout}: ELOOP`);
  await neverStarted(kit, 'sudo-run:1', stdout);
});

test('once a sudoRun command runs, a link can no longer take its stdout path, and the run ends normally', async (t) => {
  const { root, cone, ask, client } = await boot(t);
  const [stdout, stderr] = [`${OUT}/a.out`, `${OUT}/a.err`];
  const req = await ask(`sudo bash -c 'until [ -e ${OUT}/go ]; do sleep 0.05; done; echo done'`);
  const run = await client.sudoRun(req, { stdout, stderr });
  const late = await cone(`ln -sT ${stdout} ${stdout}`);
  assert.equal(late.status, 1);
  assert.match(late.stderr, /File exists/);
  assert.ok((await client.ps()).some((p) => p.pid === run.pid));
  await root(`touch ${OUT}/go`);
  assert.deepEqual(await run.ended, { status: 0 });
  assert.equal(await root(`cat ${stdout}; stat -c %F ${stdout}`), 'done\nregular file\n');
});

test('a client of a kernel before protocol 1.16 refuses sudoRun without sending it', async () => {
  const { port1, port2 } = new MessageChannel();
  const sent = [];
  port2.onmessage = ({ data }) => {
    if (data.hello) port2.postMessage({ hello: { protocol: [1, 15] } });
    else sent.push(data.op);
  };
  const old = await attachKernel(port1, { locks: null });
  await assert.rejects(old.sudoRun({ id: 'x' }), { code: 'ENOSYS' });
  assert.deepEqual(sent, []);
  port1.close();
  port2.close();
});
