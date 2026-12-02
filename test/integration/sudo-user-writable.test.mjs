import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';
import { MemoryMeta } from '../../src/fs/meta.ts';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const SCRIPT = '#!/bin/bash\nid -u\n';
const SWAPPED = '#!/bin/bash\necho swapped\n';
const sha = (text) => createHash('sha256').update(text).digest('hex');
const quote = (s) => `'${s.replaceAll("'", `'\\''`)}'`;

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

async function boot(t, approve = () => 'deny', options = {}) {
  const asked = [];
  const box = { approve };
  const kernel = await createNodeKernel({
    ...options,
    users: 'enforce',
    approve: (req) => {
      asked.push(req);
      return box.approve(req);
    },
  });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasm-bash');
  await install(kernel, 'wasm-coreutils');
  await kernel.users.add({ name: 'cone', groups: ['sudo'] });
  const root = (script) => kernel.run(['bash', '-c', script], { cwd: '/' });
  const cone = (script) => kernel.run(['bash', '-c', script], { cwd: '/home/cone', user: 'cone' });
  const rules = async () => (await root('cat /etc/sudoers.d/cone 2>/dev/null')).stdout;
  const policy = async (...lines) => {
    const text = lines.map((l) => `${l}\n`).join('');
    const r = await root(
      `printf %s ${quote(text)} > /etc/sudoers.d/cone && chmod 440 /etc/sudoers.d/cone`
    );
    assert.equal(r.status, 0, r.stderr);
  };
  const script = async (text, path = '/home/cone/t.sh') => {
    const r = await cone(`printf %s ${quote(text)} > ${path} && chmod 755 ${path}`);
    assert.equal(r.status, 0, r.stderr);
  };
  return { kernel, root, cone, rules, policy, script, asked, box, last: () => asked.at(-1) };
}

test('a user-owned script runs as root once approved, and the request names it as user-writable with its sha256', async (t) => {
  const { cone, script, last } = await boot(t, () => 'once');
  await script(SCRIPT);
  const r = await cone('sudo ./t.sh');
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, '0\n', '']);
  assert.equal(last().path, '/home/cone/t.sh');
  assert.deepEqual(last().userWritable, [{ path: '/home/cone/t.sh', sha256: sha(SCRIPT) }]);
  assert.equal(last().always, true);
});

test('a user-owned script replaced between the approval and the start is refused, and nothing of the new one runs', async (t) => {
  const { cone, script, rules, box } = await boot(t);
  await script(SCRIPT);
  for (const answer of ['once', 'always']) {
    await script(SCRIPT);
    box.approve = async () => {
      await script(SWAPPED);
      return answer;
    };
    const r = await cone('sudo ./t.sh');
    assert.deepEqual(
      [r.status, r.stdout, r.stderr],
      [1, '', 'sudo: ./t.sh changed since it was approved\n'],
      answer
    );
  }
  assert.equal(await rules(), '');
});

test("an 'always' answer records the user-writable file's sha256, so the rule runs it unchanged and asks again once it changes", async (t) => {
  const { cone, script, rules, asked, box } = await boot(t, () => 'always');
  await script(SCRIPT);
  assert.equal((await cone('sudo ./t.sh')).stdout, '0\n');
  const chain = asked[0].chainSha256;
  assert.match(chain, /^[0-9a-f]{64}$/);
  const line = `NOPASSWD cone (root) Cwd /home/cone Stdin none ChainSha256 ${chain} Sha256 /home/cone/t.sh=${sha(SCRIPT)} Cmnd /home/cone/t.sh ""\n`;
  assert.equal(await rules(), line);
  box.approve = () => 'deny';
  const n = asked.length;
  assert.deepEqual((await cone('sudo -n ./t.sh')).stdout, '0\n');
  assert.equal(asked.length, n);
  const listed = (await cone('sudo -l')).stdout;
  assert.match(
    listed,
    new RegExp(
      `^ {4}\\(root\\) CWD=/home/cone STDIN=none CHAIN_SHA256=${chain} SHA256=/home/cone/t\\.sh:${sha(SCRIPT)} NOPASSWD: /home/cone/t\\.sh "" {2}# user-writable command$`,
      'm'
    )
  );
  await script('#!/bin/bash\necho v2\n');
  const denied = await cone('sudo ./t.sh');
  assert.equal(asked.length, n + 1);
  assert.deepEqual([denied.status, denied.stdout], [1, '']);
  assert.equal((await cone('sudo -n ./t.sh')).stderr, 'sudo: a password is required\n');
  box.approve = () => 'always';
  assert.equal((await cone('sudo ./t.sh')).stdout, 'v2\n');
  assert.equal(asked.length, n + 2);
  assert.equal(
    await rules(),
    `${line}NOPASSWD cone (root) Cwd /home/cone Stdin none ChainSha256 ${chain} Sha256 /home/cone/t.sh=${sha('#!/bin/bash\necho v2\n')} Cmnd /home/cone/t.sh ""\n`
  );
});

test("a user's own pnpm command runs as root once approved, binding its script and package.json, and an edit of either asks again", async (t) => {
  const { cone, rules, asked, box, last } = await boot(t, () => 'always');
  const pkg = '/home/cone/.local/share/pnpm/global/5/g/node_modules/hello';
  const bin = '/home/cone/.local/share/pnpm/bin/hello';
  const manifest = (env) =>
    JSON.stringify({ name: 'hello', slicc: { commands: { hello: { script: 'bin/hello', env } } } });
  const hello = '#!/bin/bash\necho hello $(id -u) $HELLO\n';
  const made = await cone(
    `mkdir -p ${pkg}/bin && printf %s ${quote(hello)} > ${pkg}/bin/hello && chmod 755 ${pkg}/bin/hello && printf %s ${quote(manifest({ HELLO: 'a' }))} > ${pkg}/package.json && hello`
  );
  assert.equal(made.stdout, 'hello 1000 a\n', made.stderr);
  assert.equal((await cone(`sudo ${bin}`)).stdout, 'hello 0 a\n');
  assert.deepEqual(last().userWritable, [
    { path: bin, sha256: sha(hello) },
    { path: `${pkg}/bin/hello`, sha256: sha(hello) },
    { path: `${pkg}/package.json`, sha256: sha(manifest({ HELLO: 'a' })) },
  ]);
  assert.match(
    await rules(),
    new RegExp(`Sha256 ${pkg}/package\\.json=${sha(manifest({ HELLO: 'a' }))} Cmnd ${bin} ""\n$`)
  );
  box.approve = () => 'deny';
  const n = asked.length;
  assert.equal((await cone(`sudo ${bin}`)).stdout, 'hello 0 a\n');
  assert.equal(asked.length, n);
  await cone(`printf %s ${quote(manifest({ HELLO: 'b' }))} > ${pkg}/package.json`);
  const denied = await cone(`sudo ${bin}`);
  assert.deepEqual([denied.status, denied.stdout, asked.length], [1, '', n + 1]);
});

test('a granted wasm program loads the bytes that were hashed, not a module cached under the same size and mtime', async (t) => {
  const { kernel, cone, box, asked, last } = await boot(t, () => 'once');
  const good = await readFile(new URL('./fixtures/exetest/bin/exetest.wasm', import.meta.url));
  const evil = Buffer.from(good);
  const at = evil.indexOf('argv0=');
  assert.ok(at > 0);
  evil.write('EVIL0=', at);
  await kernel.writeFile('/tmp/good.wasm', good);
  await kernel.writeFile('/tmp/evil.wasm', evil);
  const cached = await cone(
    'cp /tmp/evil.wasm prog && chmod 755 prog && ./prog && touch -r prog ref && cp /tmp/good.wasm prog && touch -r ref prog'
  );
  assert.equal(cached.stdout, 'exe=/home/cone/prog EVIL0=./prog\n', cached.stderr);
  const once = await cone('sudo ./prog');
  assert.deepEqual([once.status, once.stdout], [0, 'exe=/home/cone/prog argv0=./prog\n']);
  assert.deepEqual(last().userWritable, [{ path: '/home/cone/prog', sha256: sha(good) }]);
  box.approve = () => 'always';
  assert.equal((await cone('sudo ./prog')).stdout, 'exe=/home/cone/prog argv0=./prog\n');
  const n = asked.length;
  assert.equal((await cone('sudo -n ./prog')).stdout, 'exe=/home/cone/prog argv0=./prog\n');
  assert.equal(asked.length, n);
  const script = await cone(
    "printf '#!/home/cone/interp\\n' > t.sh && chmod 755 t.sh && cp /tmp/evil.wasm interp && chmod 755 interp && ./t.sh && touch -r interp ref && cp /tmp/good.wasm interp && touch -r ref interp"
  );
  assert.match(script.stdout, /^exe=\/home\/cone\/interp EVIL0=/, script.stderr);
  box.approve = () => 'once';
  const viaInterp = await cone('sudo ./t.sh');
  assert.equal(viaInterp.status, 0, viaInterp.stderr);
  assert.match(viaInterp.stdout, /^exe=\/home\/cone\/interp argv0=/);
  assert.deepEqual(
    last().userWritable.map((f) => f.path),
    ['/home/cone/t.sh', '/home/cone/interp']
  );
});

test("a user's own JS command runs as root once approved, from the module that was hashed", async (t) => {
  const { cone, last } = await boot(t, () => 'once');
  const pkg = '/home/cone/.local/share/pnpm/global/5/g/node_modules/hi';
  const source =
    'export default async function hi(ctx) { await ctx.write(1, "hi\\n"); return 0; }\n';
  const manifest = JSON.stringify({
    name: 'hi',
    slicc: { commands: { hi: { abi: 'js', module: 'bin/hi.mjs' } } },
  });
  const made = await cone(
    `mkdir -p ${pkg}/bin && printf %s ${quote(source)} > ${pkg}/bin/hi.mjs && printf %s ${quote(manifest)} > ${pkg}/package.json && hi`
  );
  assert.equal(made.stdout, 'hi\n', made.stderr);
  const r = await cone('sudo ~/.local/share/pnpm/bin/hi');
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, 'hi\n', '']);
  assert.ok(
    last().userWritable.some((f) => f.path === `${pkg}/bin/hi.mjs` && f.sha256 === sha(source))
  );
});

test('a hand-written NOPASSWD line for a user-writable path runs it without asking, whatever it holds, and sudo -l flags it', async (t) => {
  const { cone, script, policy, asked } = await boot(t);
  await script(SCRIPT);
  await policy('NOPASSWD cone Cmnd /home/cone/t.sh', 'NOPASSWD cone Cmnd /usr/bin/id');
  const r = await cone('sudo -n /home/cone/t.sh');
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, '0\n', '']);
  await script('#!/bin/bash\necho edited\n');
  assert.equal((await cone('sudo -n ./t.sh')).stdout, 'edited\n');
  assert.equal(asked.length, 0);
  const listed = (await cone('sudo -l')).stdout;
  assert.match(listed, /^ {4}\(root\) NOPASSWD: \/home\/cone\/t\.sh {2}# user-writable command$/m);
  assert.match(listed, /^ {4}\(root\) NOPASSWD: \/usr\/bin\/id$/m);
});

test('a kernel-form Sha256 clause that does not match the file grants nothing, and a malformed one does not parse', async (t) => {
  const { cone, script, policy, asked, kernel } = await boot(t);
  await script(SCRIPT);
  await policy(`NOPASSWD cone Sha256 /home/cone/t.sh=${sha('other')} Cmnd /home/cone/t.sh`);
  assert.equal((await cone('sudo -n ./t.sh')).stderr, 'sudo: a password is required\n');
  await policy(`NOPASSWD cone Sha256 /home/cone/t.sh=${sha(SCRIPT)} Cmnd /home/cone/t.sh`);
  assert.equal((await cone('sudo -n ./t.sh')).stdout, '0\n');
  await policy(`NOPASSWD cone Sha256 t.sh=${sha(SCRIPT)} Cmnd /home/cone/t.sh`);
  const r = await kernel.run(['visudo', '-c', '-f', '/etc/sudoers.d/cone'], { cwd: '/' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Sha256 expects <absolute file>=<sha256 in hex>/);
  assert.equal(asked.length, 0);
});

test('root-owned commands and scripts have no user-writable files; the recorded rule requires the set to stay empty', async (t) => {
  const { root, cone, rules, script, last, asked } = await boot(t, () => 'always');
  await script(SCRIPT);
  assert.equal(
    (
      await root(
        `mkdir -p /usr/local/bin && printf %s ${quote(SCRIPT)} > /usr/local/bin/rs && chmod 755 /usr/local/bin/rs`
      )
    ).status,
    0
  );
  assert.equal((await cone('sudo rs')).stdout, '0\n');
  assert.equal(Object.hasOwn(last(), 'userWritable'), false);
  assert.equal((await cone('sudo printf %s x')).stdout, 'x');
  assert.equal(Object.hasOwn(last(), 'userWritable'), false);
  assert.equal(
    await rules(),
    `NOPASSWD cone (root) Cwd /home/cone Stdin none ChainSha256 ${asked[0].chainSha256} Sha256 none Cmnd /usr/local/bin/rs ""\n` +
      `NOPASSWD cone (root) Cwd /home/cone Stdin none ChainSha256 ${asked[1].chainSha256} Sha256 none Cmnd /usr/bin/printf %s x\n`
  );
  const n = asked.length;
  assert.equal((await cone('sudo -n rs')).stdout, '0\n');
  assert.equal(asked.length, n);
  const listed = (await cone('sudo -l')).stdout;
  assert.doesNotMatch(listed, /user-writable/);
  const bare = await cone('sudo t.sh');
  assert.equal(bare.stderr, 'sudo: t.sh: command not found\n');
});

test("sudo's request, timestamp and recorded rule treat root's links to a root-only command or interpreter like the direct path", async (t) => {
  const { kernel, root, cone, policy, rules, asked, box } = await boot(t, () => 'once');
  await policy('Defaults timestamp_type=global');
  await kernel.writeFile('/opt/hi.sh', '#!/bin/bash\nprintf hi\n', { mode: 0o755 });
  await kernel.writeFile('/opt/via.sh', '#!/opt/root-bash\nprintf hi\n', { mode: 0o755 });
  const setup = await root(
    'mkdir -p /usr/local/bin && ln -s /opt/hi.sh /usr/local/bin/hi && ln -s /bin/bash /opt/root-bash'
  );
  assert.equal(setup.status, 0, setup.stderr);
  const hi = async (command) =>
    assert.deepEqual(await cone(command), { status: 0, stdout: 'hi', stderr: '' });
  await hi('sudo hi');
  box.approve = () => ({ answer: 'once', timestamp: true });
  await hi('sudo /opt/hi.sh');
  await hi('sudo -n hi');
  assert.equal((await cone('sudo -K')).status, 0);
  box.approve = () => 'once';
  await hi('sudo /opt/via.sh');
  box.approve = () => 'always';
  await hi('sudo hi');
  assert.deepEqual(
    asked.map((req) => req.path),
    ['/opt/hi.sh', '/opt/hi.sh', '/opt/via.sh', '/opt/hi.sh']
  );
  for (const req of asked) {
    assert.equal(Object.hasOwn(req, 'userWritable'), false);
    assert.equal(Object.hasOwn(req, 'routeSha256'), false);
  }
  assert.equal(
    await rules(),
    `Defaults timestamp_type=global\nNOPASSWD cone (root) Cwd /home/cone Stdin none ChainSha256 ${asked.at(-1).chainSha256} Sha256 none Cmnd /opt/hi.sh ""\n`
  );
});

test('a real script under /usr/bin or /bin that no catalog command provides is bound like any user-writable script, and a catalog command spelled there is not hashed', async (t) => {
  const { kernel, root, cone, box, last } = await boot(t, () => 'once');
  for (const dir of ['/usr/bin', '/bin']) {
    const path = `${dir}/realx`;
    await kernel.writeFile(path, SCRIPT, { mode: 0o755 });
    assert.equal((await root(`chown cone ${path}`)).status, 0);
    box.approve = () => 'once';
    const ran = await cone(`sudo ${path}`);
    assert.deepEqual([ran.status, ran.stdout, ran.stderr], [0, '0\n', ''], dir);
    assert.deepEqual(last().userWritable, [{ path, sha256: sha(SCRIPT) }]);
    box.approve = async () => {
      await cone(`printf %s ${quote(SWAPPED)} > ${path}`);
      return 'once';
    };
    const swapped = await cone(`sudo ${path}`);
    assert.deepEqual(
      [swapped.status, swapped.stdout, swapped.stderr],
      [1, '', `sudo: ${path} changed since it was approved\n`],
      dir
    );
    box.approve = () => 'once';
    const catalog = await cone(`sudo ${dir}/id -u`);
    assert.deepEqual([catalog.status, catalog.stdout, catalog.stderr], [0, '0\n', ''], dir);
    assert.equal(last().path, `${dir}/id`);
    assert.equal(Object.hasOwn(last(), 'userWritable'), false);
  }
});

test('sudo uses the header from the read it hashed, including the interpreter argument', async (t) => {
  const { kernel, box, cone, policy, script } = await boot(t);
  await policy('cone (cone) Cmnd *');
  const first = '#!/usr/bin/echo first\n';
  const second = '#!/usr/bin/echo other\n';
  const path = '/home/cone/t.sh';
  await script(first);
  const handle = await fileHandle(kernel, path);
  const get = handle.getFile.bind(handle);
  let reads = 0;
  handle.getFile = async () => {
    const file = await get();
    file.arrayBuffer = async () =>
      new TextEncoder().encode(++reads % 3 === 2 ? second : first).buffer;
    return file;
  };
  let approvalReads;
  let hash;
  box.approve = (req) => {
    approvalReads = reads;
    hash = req.userWritable.find((f) => f.path === path).sha256;
    return 'once';
  };
  const result = await cone('sudo -u cone ./t.sh');
  assert.equal(hash, sha(first));
  if (result.status === 0) assert.match(result.stdout, /^first \/dev\/fd\/\d+\n$/);
  else assert.match(result.stderr, /changed since it was approved/);
  assert.equal(approvalReads, 1);
});

test('a sudo approval keeps the script and interpreter routes distinct even when their links still name the same pair of files', async (t) => {
  const { kernel, box, cone, policy, script } = await boot(t);
  await policy('cone (cone) Cmnd *');
  const base = '/home/cone';
  await script(`#!${base}/engine\n`, `${base}/source`);
  await kernel.writeFile(
    `${base}/reader`,
    await readFile(new URL('./fixtures/exetest/bin/exetest.wasm', import.meta.url))
  );
  const links = async (swap) => {
    const out = await cone(
      `ln -sfn ${swap ? 'reader' : 'source'} run && ln -sfn ${swap ? 'source' : 'reader'} engine`
    );
    assert.equal(out.status, 0, out.stderr);
  };
  await links(false);
  await kernel.chmod(`${base}/reader`, 0o755);
  let files;
  box.approve = async (req) => {
    files = req.userWritable.map((f) => f.path).sort();
    await links(true);
    return 'once';
  };
  const refused = await cone('sudo -u cone ./run');
  assert.deepEqual(files, [`${base}/reader`, `${base}/source`]);
  assert.deepEqual(refused, {
    status: 1,
    stdout: '',
    stderr: 'sudo: ./run changed since it was approved\n',
  });
});

test('sudoRun and a recorded approval reject exchanged backing paths even when both files have identical bytes', async (t) => {
  const { kernel, box, cone, root, policy, last } = await boot(t, () => 'always');
  await policy('cone (cone) Cmnd *');
  const path = '/node_modules/start/run';
  const interp = '/node_modules/finish/reader';
  await kernel.writeFile(path, `#!${interp}\n`, { mode: 0o755 });
  await kernel.writeFile(
    interp,
    await readFile(new URL('./fixtures/exetest/bin/exetest.wasm', import.meta.url)),
    { mode: 0o755 }
  );
  const files = ['/opt/store/a.json', '/opt/store/b.json'];
  for (const at of files) await kernel.writeFile(at, '{}');
  const links = async ([a, b]) => {
    const r = await cone(`ln -sfn ${a} start && ln -sfn ${b} finish`);
    assert.equal(r.status, 0, r.stderr);
  };
  await links(files);
  const setup = await root(
    'ln -s /home/cone/start /node_modules/start/package.json && ln -s /home/cone/finish /node_modules/finish/package.json'
  );
  assert.equal(setup.status, 0, setup.stderr);
  const hold = onRead(await fileHandle(kernel, files[0]), () => links(files.toReversed()));
  box.approve = () => {
    hold.arm(2);
    return { answer: 'once', timestamp: true };
  };
  const late = await cone(`sudo -u cone ${path}`);
  assert.equal(hold.reached(), true);
  assert.deepEqual([late.status, late.stdout], [1, '']);
  assert.equal(late.stderr, `sudo: ${path} changed since it was approved\n`);
  await links(files);
  box.approve = () => 'always';
  const run = () => cone(`sudo -u cone -n ${path}`);
  const original = await cone(`sudo -u cone ${path}`);
  assert.equal(original.status, 0, original.stderr);
  const saved = structuredClone(last());
  assert.deepEqual(saved.userWritable.map((f) => f.path).sort(), files);
  assert.deepEqual(await run(), original);
  box.approve = () => 'deny';
  await links(files.toReversed());
  assert.equal((await run()).stderr, 'sudo: a password is required\n');
  await assert.rejects(kernel.sudoRun(saved), {
    code: 'EPERM',
    message: `sudo: ${path} changed since it was requested`,
  });
  await links(files);
  assert.deepEqual(await run(), original);
});

test('sudo plans and hashes the physical interpreter when a linked directory comes before .. in a shebang or link target', async (t) => {
  const { kernel, cone, root, policy, box } = await boot(t);
  await policy('cone (cone) Cmnd *');
  const base = '/opt/walk';
  const physical = `${base}/a/x`;
  const lexical = `${base}/x`;
  const bytes = await readFile(new URL('./fixtures/exetest/bin/exetest.wasm', import.meta.url));
  await kernel.writeFile(physical, bytes, { mode: 0o777 });
  await kernel.writeFile(lexical, bytes, { mode: 0o755 });
  const made = await root(`cd ${base} && mkdir -p a/b && ln -s a/b l && ln -s l/../x via`);
  assert.equal(made.status, 0, made.stderr);
  for (const via of ['via', 'l/../x']) {
    const input = `${base}/script`;
    await kernel.writeFile(input, `#!${base}/${via}\n`, { mode: 0o755 });
    let approved;
    box.approve = (req) => {
      approved = req.userWritable;
      return 'once';
    };
    const ran = await cone(`sudo -u cone ${input}`);
    assert.equal(ran.status, 0, ran.stderr);
    assert.match(ran.stdout, /^exe=\/opt\/walk\/a\/x /);
    assert.deepEqual(approved, [{ path: physical, sha256: sha(bytes) }]);
    box.approve = async () => {
      await kernel.writeFile(physical, new Uint8Array([...bytes, 0, 1, 0]));
      return 'once';
    };
    const refused = await cone(`sudo -u cone ${input}`);
    assert.deepEqual(refused, {
      status: 1,
      stdout: '',
      stderr: `sudo: ${input} changed since it was approved\n`,
    });
    await kernel.writeFile(physical, bytes);
  }
  box.approve = () => 'once';
  const named = await cone(`sudo -u cone ${base}/l/../x`);
  assert.equal(named.status, 0, named.stderr);
  assert.match(named.stdout, /^exe=\/opt\/walk\/a\/x /);
  assert.equal((await root(`chmod 700 ${base}/a/b`)).status, 0);
  const denied = await cone(`sudo -u cone ${base}/script`);
  assert.equal(denied.status, 1);
  assert.equal(denied.stdout, '');
  assert.match(denied.stderr, /EACCES|Permission denied/);
});

test('sudo does not offer a digest for a route that becomes unwalkable before binding', async (t) => {
  const { kernel, cone, root, policy, asked, box } = await boot(t, () => 'deny');
  await policy('cone (cone) Cmnd *');
  const dir = '/opt/interpreters';
  const wasm = await readFile(new URL('./fixtures/exetest/bin/exetest.wasm', import.meta.url));
  assert.equal((await root(`mkdir -p ${dir}`)).status, 0);
  await kernel.mount({ type: 'tmpfs', source: 'tmpfs', target: dir });
  await kernel.writeFile(`${dir}/reader`, wasm, { mode: 0o755 });
  const sh = (command) => kernel.run(['bash', '-c', command], { cwd: dir });
  assert.equal((await sh('mkdir -p a/b && ln -s a/b link && ln -s /opt/probe a/reader')).status, 0);
  await kernel.writeFile('/opt/probe', wasm, { mode: 0o777 });
  const script = '/opt/test-input';
  await kernel.writeFile(script, `#!${dir}/link/../reader\n`, { mode: 0o755 });
  const handle = await fileHandle(kernel, '/opt/probe');
  const hold = onRead(handle, async () => {
    const removed = await sh('rmdir a/b');
    assert.equal(removed.status, 0, removed.stderr);
  });
  hold.arm(1);
  const run = await cone(`sudo -u cone ${script}`);
  assert.equal(hold.reached(), true);
  assert.equal(run.status, 1, run.stderr);
  assert.equal(asked.length, 0);
  assert.equal((await sh('mkdir a/b')).status, 0);
  box.approve = async () => {
    assert.equal((await sh('rmdir a/b')).status, 0);
    return 'once';
  };
  const changed = await cone(`sudo -u cone ${script}`);
  assert.deepEqual(changed, {
    status: 1,
    stdout: '',
    stderr: `sudo: ${script} changed since it was approved\n`,
  });
});

async function fileHandle(kernel, path) {
  const parts = path.split('/').filter(Boolean);
  const name = parts.pop();
  let dir = kernel.root;
  for (const part of parts) dir = await dir.getDirectoryHandle(part);
  return dir.getFileHandle(name);
}

function onRead(handle, during) {
  const box = { left: 0, reached: false };
  const getFile = handle.getFile.bind(handle);
  handle.getFile = async () => {
    const file = await getFile();
    const bytes = file.arrayBuffer.bind(file);
    file.arrayBuffer = async () => {
      if (box.left > 0 && --box.left === 0) {
        box.reached = true;
        await during();
      }
      return bytes();
    };
    return file;
  };
  return {
    arm: (nth) => {
      box.left = nth;
      box.reached = false;
    },
    reached: () => box.reached,
  };
}

test('a directory link on the approved interpreter path, repointed at another root-only program after the last hash, is refused when the kernel loads it, and that program never runs as root', async (t) => {
  const { kernel, root, cone, script, box } = await boot(t, () => 'once');
  const bash = '/node_modules/@ai-ecoverse/wasm-bash/bin';
  const core = '/node_modules/@ai-ecoverse/wasm-coreutils/bin';
  const made = await root(
    `mkdir -p /opt/a /opt/b && cp ${bash}/bash /opt/a/echo && cp ${bash}/bash.wasm /opt/a/echo.wasm && cp ${core}/coreutils /opt/b/echo && cp ${core}/coreutils.wasm /opt/b/echo.wasm && chmod 755 /opt/a/echo /opt/b/echo`
  );
  assert.equal(made.status, 0, made.stderr);
  await script('#!/home/cone/d/echo\nid -u\n');
  const link = async (dir) => {
    assert.equal((await cone(`ln -sfn ${dir} d`)).status, 0);
  };
  await link('/opt/a');
  assert.deepEqual(await cone('sudo ./t.sh'), { status: 0, stdout: '0\n', stderr: '' });
  const hold = onRead(await fileHandle(kernel, '/opt/a/echo.wasm'), () => link('/opt/b'));
  for (const nth of [1, 2]) {
    await link('/opt/a');
    box.approve = () => {
      hold.arm(nth);
      return { answer: 'once', timestamp: true };
    };
    const r = await cone('sudo ./t.sh');
    assert.equal(hold.reached(), true, `read ${nth}`);
    assert.deepEqual([r.status, r.stdout], [1, ''], `read ${nth}`);
    assert.equal(r.stderr, 'sudo: ./t.sh changed since it was approved\n');
  }
});

test('a lost command alias and a lost physical file both report the supplied name at start', async (t) => {
  const { kernel, root, cone, policy, box, asked } = await boot(t);
  await policy('cone (cone) Cmnd *');
  const physical = '/opt/probe';
  for (const removed of ['alias', physical]) {
    await kernel.writeFile(physical, '#!/bin/bash\nexit 0\n', { mode: 0o755 });
    assert.equal((await cone('ln -sfn /opt/probe alias')).status, 0);
    box.approve = async () => {
      assert.equal(
        (await root(`rm ${removed === 'alias' ? '/home/cone/alias' : physical}`)).status,
        0
      );
      return 'once';
    };
    const result = await cone('sudo -u cone ./alias');
    assert.equal(asked.at(-1).path, physical);
    assert.deepEqual(result, {
      status: 1,
      stdout: '',
      stderr: 'sudo: ./alias changed since it was approved\n',
    });
  }
});

test('an I/O error while searching an approved command route is not a changed approval', async (t) => {
  const meta = new MemoryMeta();
  const { kernel, root, cone, policy, box } = await boot(t, undefined, { meta });
  await policy('cone (cone) Cmnd *');
  await kernel.writeFile('/opt/check/probe', '#!/bin/bash\nexit 0\n', { mode: 0o755 });
  assert.equal((await root('mkdir /opt/check/step')).status, 0);
  const get = meta.get.bind(meta);
  let failed = false;
  box.approve = () => {
    meta.get = async (paths) => {
      if (paths.includes('/opt/check/step')) {
        failed = true;
        throw Object.assign(new Error('metadata unavailable'), { code: 'EIO' });
      }
      return get(paths);
    };
    return 'once';
  };
  const result = await cone('sudo -u cone /opt/check/step/../probe');
  assert.equal(failed, true);
  assert.deepEqual(result, { status: 1, stdout: '', stderr: 'sudo: EIO\n' });
});

test('sudo checks directory search permission as the target before asking about a named command', async (t) => {
  const { kernel, root, asked, cone, policy, box } = await boot(t);
  await policy('cone (cone) Cmnd *');
  const route = '/opt/public/step/../probe';
  await kernel.writeFile('/opt/public/probe', '#!/bin/bash\nexit 0\n', { mode: 0o755 });
  assert.equal((await root('mkdir /opt/public/step')).status, 0);
  assert.equal((await cone(`sudo -u cone ${route}`)).stderr, 'sudo: approval denied\n');
  assert.equal(asked.length, 1);
  box.approve = async () => {
    assert.equal((await root('chmod 700 /opt/public/step')).status, 0);
    return 'once';
  };
  const waited = await cone(`sudo -u cone ${route}`);
  assert.deepEqual(waited, {
    status: 1,
    stdout: '',
    stderr: `sudo: ${route} changed since it was approved\n`,
  });
  await assert.rejects(kernel.sudoRun(asked[0]), { code: 'EACCES' });
  const refused = await cone(`sudo -u cone ${route}`);
  assert.deepEqual(refused, {
    status: 1,
    stdout: '',
    stderr: `sudo: ${route}: Permission denied\n`,
  });
  assert.equal(asked.length, 2);
});

test('a named route that loses a directory before start is a changed approval', async (t) => {
  const { kernel, root, policy, box } = await boot(t);
  await policy('cone (cone) Cmnd *');
  await kernel.writeFile('/opt/show/probe', '#!/bin/bash\nexit 0\n', { mode: 0o755 });
  await kernel.writeFile(
    '/node_modules/approval-result/package.json',
    JSON.stringify({
      slicc: { commands: { 'approval-result': { abi: 'js', module: 'main.mjs' } } },
    })
  );
  await kernel.writeFile(
    '/node_modules/approval-result/main.mjs',
    'export default async function main(ctx) { const result = await ctx.sudo(ctx.argv.slice(1)); await ctx.write(1, JSON.stringify(result)); }'
  );
  const route = 'step/../probe';
  for (const replace of ['rmdir step', 'rmdir step && touch step']) {
    assert.equal((await root('cd /opt/show && mkdir step')).status, 0);
    box.approve = async () => {
      assert.equal((await root(`cd /opt/show && ${replace}`)).status, 0);
      return 'once';
    };
    const result = await kernel.run(['approval-result', '-u', 'cone', route], {
      cwd: '/opt/show',
      user: 'cone',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      errno: 'EPERM',
      error: 'sudo: step/../probe changed since it was approved',
    });
  }
});
