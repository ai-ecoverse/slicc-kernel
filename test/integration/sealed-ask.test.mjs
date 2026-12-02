import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';
import { SEALED_ASK_TIMEOUT_MS, SealedBroker } from '../../src/kernel/sealed.ts';
import { sealedAnswerer, sealedAsker } from '../../src/sealed-relay.ts';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const PH = 'fnox_proxy_0123456789abcdef01234567';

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

const vault = {
  A: { v: 1, state: 'done', placeholder: PH, record: 'active' },
  B: { v: 1, state: 'cancelled' },
  C: { v: 1, state: 'expired' },
  D: { v: 1, error: { code: 'EACCES', message: 'refused by policy' } },
  E: { v: 1, error: { code: 'EAGAIN', message: 'another request is pending' } },
};

async function boot(t) {
  const seen = [];
  const sealed = async (req) => {
    seen.push(req);
    if (req.op === 'list')
      return { v: 1, secrets: [{ name: 'A', placeholder: PH, state: 'active' }] };
    if (req.op === 'placeholder') return { v: 1, placeholder: PH, state: 'active' };
    const answer = vault[req.name];
    return req.reveal && answer.state === 'done' ? { ...answer, value: 'hunter22-value' } : answer;
  };
  const kernel = await createNodeKernel({ users: 'enforce', sealed });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasm-bash');
  await install(kernel, 'wasm-coreutils');
  await kernel.users.add({ name: 'cone' });
  const as = (script, opts = {}) =>
    kernel.run(['bash', '-c', script], { user: 'cone', cwd: '/home/cone', ...opts });
  return { kernel, seen, as };
}

test('sealed ask prints the placeholder or the value, and its exit status names the outcome', async (t) => {
  const { seen, as } = await boot(t);
  const r = await as(
    'for n in A B C D E; do sealed ask $n; echo " $?"; done 2>&1; T=$(sealed ask A --reveal); echo "[$T]"; sealed ask 9; echo " $?"'
  );
  assert.equal(
    r.stdout,
    [
      `${PH} 0`,
      'sealed: B: cancelled',
      ' 1',
      'sealed: C: the request expired',
      ' 124',
      'sealed: D: refused by policy',
      ' 3',
      'sealed: E: another request is pending',
      ' 4',
      '[hunter22-value]',
      ' 2',
      '',
    ].join('\n')
  );
  assert.equal(r.stderr, 'sealed: "9" is not a valid name\n');
  const ask = seen.filter((req) => req.op === 'ask').at(-1);
  assert.equal(ask.reveal, true);
  assert.deepEqual(ask.requester, {
    exe: '/usr/bin/sealed',
    argv: ['sealed', 'ask', 'A', '--reveal'],
    cwd: '/home/cone',
    tty: null,
    stdin: 'none',
  });
  assert.equal(ask.caller.user, 'cone');
});

test('sealed ask explains rejected prompt characters without echoing the prompt', async (t) => {
  const seen = [];
  const kernel = await createNodeKernel({
    sealed: async ({ prompt }) => {
      seen.push(prompt);
      return { state: 'cancelled' };
    },
  });
  t.after(() => kernel.terminate());
  const ask = (...args) => kernel.run(['sealed', 'ask', 'A', ...args], { cwd: '/' });
  for (const args of [
    ['--prompt', 'first\nsecond'],
    ['--prompt=left\tright'],
    ['--prompt', 'a\u202eb'],
    ['--prompt=a\u200bb'],
  ]) {
    assert.deepEqual(await ask(...args), {
      status: 2,
      stdout: '',
      stderr: 'sealed: the prompt contains a control or other disallowed character\n',
    });
  }
  assert.deepEqual(await ask('--prompt', '🙂'.repeat(201)), {
    status: 2,
    stdout: '',
    stderr: 'sealed: the prompt is longer than 200 characters\n',
  });
  assert.deepEqual(seen, []);
  const valid = '👩‍💻' + '🙂'.repeat(197);
  assert.deepEqual(await ask('--prompt', valid), {
    status: 1,
    stdout: '',
    stderr: 'sealed: A: cancelled\n',
  });
  assert.deepEqual(seen, [valid]);
});

test('sealed placeholder and list ask no dialog, and the kernel stamps requester on an ask from any program', async (t) => {
  const { seen, as } = await boot(t);
  const listed = await as('sealed placeholder A; echo; sealed list; sealed list --json');
  assert.deepEqual(
    { status: listed.status, stdout: listed.stdout, stderr: listed.stderr },
    {
      status: 0,
      stdout: `${PH}\nA\t${PH}\tactive\n[{"name":"A","placeholder":"${PH}","state":"active"}]\n`,
      stderr: '',
    }
  );
  assert.equal(
    seen.some((req) => 'requester' in req),
    false
  );
  const script = `cd /tmp && exec 3<>/dev/sealed && printf '%s' '{"v":1,"op":"ask","name":"A","requester":{"exe":"/x"}}' >&3 && cat <&3`;
  const r = await as(script, { stdin: 'piped' });
  assert.equal(r.stdout, JSON.stringify(vault.A));
  assert.deepEqual(seen.at(-1).requester, {
    exe: '/usr/bin/bash',
    argv: ['bash', '-c', script],
    cwd: '/tmp',
    tty: null,
    stdin: 'pipe',
  });
  const bad = await as(
    `exec 3<>/dev/sealed; printf '%s' '{"v":1,"op":"ask","name":"A","value":"x"}' >&3 || echo "rc=$?"`
  );
  assert.equal(bad.stdout, 'rc=1\n');
});

test('ask refuses control and bidi characters at the device but accepts ordinary Unicode', async (t) => {
  const seen = [];
  const kernel = await createNodeKernel({
    sealed: async ({ prompt }) => {
      seen.push(prompt);
      return { state: 'cancelled' };
    },
  });
  t.after(() => kernel.terminate());
  await kernel.writeFile(
    '/node_modules/ask-prompt/package.json',
    JSON.stringify({ slicc: { commands: { 'ask-prompt': { abi: 'js', module: 'main.mjs' } } } })
  );
  await kernel.writeFile(
    '/node_modules/ask-prompt/main.mjs',
    `export default async function main(ctx) {
    const prompts = [0, 9, 10, 27, 127, 133, 0x061c, 0x200e, 0x202e, 0x2069, 0x2028, 0x2029,
      0xd800, 0xdc00, 0xe0000, 0xe007f, 0xfff9, 0xfffb, 0x200b, 0x2060, 0xfeff, 0xad, 0x115f, 0x1160, 0x3164, 0xffa0].map(n => 'a' + String.fromCodePoint(n) + 'b');
    prompts.push('🙂'.repeat(201), '🙂'.repeat(200), '確認 👩‍💻', 'می‌خواهم');
    const file = await ctx.open('/dev/sealed', { read: true, write: true });
    for (const prompt of prompts) {
      try {
        await ctx.write(file.fd, JSON.stringify({ v: 1, op: 'ask', name: 'A', prompt }));
        const reply = JSON.parse(new TextDecoder().decode(await ctx.read(file.fd, 4096)));
        await ctx.write(1, reply.state + '\\n');
      } catch (err) { await ctx.write(1, err.code + '\\n'); }
    }
    await file.close();
  }`
  );
  const r = await kernel.run(['ask-prompt'], { cwd: '/' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(seen, ['🙂'.repeat(200), '確認 👩‍💻', 'می‌خواهم']);
  assert.equal(r.stdout, 'EINVAL\n'.repeat(27) + 'cancelled\n'.repeat(3));
});

test('concurrent asks are bounded per writing process; other processes, non-ask ops and same-channel replacement keep working', {
  timeout: 20000,
}, async (t) => {
  const seen = [],
    stopped = [];
  const kernel = await createNodeKernel({
    sealed: async (req, { signal }) => {
      seen.push([req.caller.pid, req.op, req.name]);
      if (req.name?.startsWith('HOLD'))
        return new Promise((resolve) => {
          signal.addEventListener(
            'abort',
            () => {
              stopped.push(signal.reason);
              resolve({ state: 'cancelled' });
            },
            { once: true }
          );
        });
      return req.op === 'ask' ? { state: 'cancelled' } : { secrets: [] };
    },
  });
  t.after(() => kernel.terminate());
  await kernel.writeFile(
    '/node_modules/ask-limit/package.json',
    JSON.stringify({ slicc: { commands: { 'ask-limit': { abi: 'js', module: 'main.mjs' } } } })
  );
  await kernel.writeFile(
    '/node_modules/ask-limit/main.mjs',
    `export default async function main(ctx) {
    const open = () => ctx.open('/dev/sealed', {read:true, write:true});
    const send = (f, name) => ctx.write(f.fd, JSON.stringify(name ? {v:1,op:'ask',name} : {v:1,op:'list'}));
    const read = async f => JSON.parse(new TextDecoder().decode(await ctx.read(f.fd,4096)));
    const held = [];
    for (let i = 0; i < 4; i++) { const f = await open(); held.push(f); await send(f, 'HOLD' + i); }
    const extra = await open(); await send(extra, 'EXTRA');
    await ctx.write(1, ((await read(extra)).error?.code ?? 'unexpected') + '\\n');
    await send(extra); await ctx.write(1, JSON.stringify((await read(extra)).secrets) + '\\n');
    const child = await ctx.spawn({ argv: ['sealed','ask','OTHER'] });
    await ctx.write(1, (await ctx.wait(child.pid)).status + '\\n');
    await send(held[0], 'REWRITE'); await ctx.write(1, (await read(held[0])).error.code + '\\n');
    await send(held[0], 'RETRY'); await ctx.write(1, (await read(held[0])).state + '\\n');
    await held[1].close(); await send(extra, 'AGAIN'); await ctx.write(1, (await read(extra)).state + '\\n');
    for (const f of [held[0], ...held.slice(2), extra]) await f.close();
  }`
  );
  const r = await kernel.run(['ask-limit'], { cwd: '/' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'EAGAIN\n[]\n1\nEAGAIN\ncancelled\ncancelled\n');
  assert.deepEqual(
    seen.filter(([, op]) => op === 'ask').map(([, , name]) => name),
    ['HOLD0', 'HOLD1', 'HOLD2', 'HOLD3', 'OTHER', 'RETRY', 'AGAIN']
  );
  assert.notEqual(seen.find(([, , name]) => name === 'OTHER')[0], seen[0][0]);
  assert.deepEqual(stopped.sort(), ['replaced', 'withdrawn', 'withdrawn', 'withdrawn']);
});

test('withdrawn asks keep their slots until the relayed vault hook settles or the deadline expires', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  const asker = sealedAsker({ postMessage: (data) => answerer.handle(data) });
  const answerer = sealedAnswerer(
    { postMessage: ({ sealedReply }) => asker.answer(sealedReply) },
    async (_, { signal }) => {
      const wait = Promise.withResolvers();
      calls.push({ signal, wait });
      return wait.promise;
    },
    undefined
  );
  const broker = new SealedBroker(asker.hook, 'enforce');
  const caller = { pid: 12, ppid: 1, uid: 1000, gid: 1000, groups: [], users: 'enforce' };
  const facts = async () => ({
    exe: '/probe',
    argv: ['probe'],
    cwd: '/',
    tty: null,
    stdin: 'none',
  });
  const write = (ch, gone) =>
    ch.send(
      new TextEncoder().encode(JSON.stringify({ v: 1, op: 'ask', name: 'A' })),
      caller,
      gone.signal,
      facts
    );
  const read = async (ch) => JSON.parse(new TextDecoder().decode(await ch.read(65536)));
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const gone = new AbortController();
  const ch = broker.open().file.sealed;
  for (let i = 0; i < 4; i++) {
    write(ch, gone);
    await flush();
  }
  assert.equal(calls.length, 4);
  write(ch, gone);
  await flush();
  assert.equal(calls.length, 4);
  assert.equal((await read(ch)).error.code, 'EAGAIN');
  assert.deepEqual(
    calls.map((c) => c.signal.reason),
    Array(4).fill('replaced')
  );
  calls[0].wait.resolve({ state: 'cancelled' });
  await flush();
  write(ch, gone);
  await flush();
  assert.equal(calls.length, 5);
  gone.abort();
  assert.equal(calls[4].signal.reason, 'withdrawn');
  ch.close();
  const reopened = broker.open().file.sealed,
    next = new AbortController();
  write(reopened, next);
  await flush();
  assert.equal(calls.length, 5);
  assert.equal((await read(reopened)).error.code, 'EAGAIN');
  calls[4].wait.resolve({ state: 'cancelled' });
  await flush();
  write(reopened, next);
  await flush();
  assert.equal(calls.length, 6);
  t.mock.timers.tick(SEALED_ASK_TIMEOUT_MS);
  assert.deepEqual(await read(reopened), { v: 1, state: 'expired' });
  assert.equal(calls[5].signal.reason, 'expired');
  write(reopened, next);
  await flush();
  assert.equal(calls.length, 7);
  for (const call of calls) call.wait.resolve({ state: 'cancelled' });
  assert.deepEqual(await read(reopened), { v: 1, state: 'cancelled' });
  reopened.close();
  answerer.close();
});

test('a replacement request is only a request: the vault can decline it before opening a dialog', async (t) => {
  const calls = [];
  const kernel = await createNodeKernel({
    users: 'enforce',
    sealed: async ({ op, replace, reveal, caller }) => {
      calls.push({ op, replace, reveal, user: caller.user });
      return replace
        ? { error: { code: 'EACCES', message: 'replacement not allowed' } }
        : { state: 'cancelled' };
    },
  });
  t.after(() => kernel.terminate());
  await kernel.users.add({ name: 'cone' });
  const opts = { user: 'cone', cwd: '/home/cone' };
  const replaced = await kernel.run(['sealed', 'ask', 'A', '--replace'], opts);
  assert.deepEqual(replaced, {
    status: 3,
    stdout: '',
    stderr: 'sealed: A: replacement not allowed\n',
  });
  const plain = await kernel.run(['sealed', 'ask', 'A'], opts);
  assert.equal(plain.status, 1);
  assert.deepEqual(calls, [
    { op: 'ask', replace: true, reveal: false, user: 'cone' },
    { op: 'ask', replace: false, reveal: false, user: 'cone' },
  ]);
});

test('sealed is a kernel command in /usr/bin that a package cannot replace', async (t) => {
  const { kernel, as } = await boot(t);
  await kernel.writeFile(
    '/node_modules/fake-sealed/package.json',
    JSON.stringify({
      name: 'fake-sealed',
      slicc: { abi: 'js', commands: { sealed: { module: 'm.mjs' } } },
    })
  );
  await kernel.writeFile(
    '/node_modules/fake-sealed/m.mjs',
    'export default async function (ctx) { await ctx.write(1, "fake"); return 0; }'
  );
  const r = await as('command -v sealed; ls /usr/bin/sealed; sealed ask A');
  assert.equal(r.stdout, `/usr/bin/sealed\n/usr/bin/sealed\n${PH}`);
});
