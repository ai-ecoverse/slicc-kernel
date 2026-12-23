import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { attachKernel, createNodeKernel } from '../../dist/node.js';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { userCred } from '../../src/kernel/cred.ts';
import { FdTable } from '../../src/kernel/fd-table.ts';
import { Launcher } from '../../src/launcher.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { messageWasm } from './cf/message-wasm.mjs';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const PLACEHOLDER = 'dummy_placeholder_0123456789abcdef';
const DUMMY = 'dummy-redaction-token-0001';
const SHOWN = 'dummy-shown-instead';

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

const STARTER = `export default async (ctx) => {
  await ctx.spawn({ argv: [ctx.argv[1]] });
}`;

const CALLER = `export default async function main(ctx) {
  const decode = (bytes) => new TextDecoder().decode(bytes);
  const quietly = (work) => work().catch(() => undefined);
  const exchange = async (path, line) => {
    const file = await ctx.open(path, { read: true, write: true });
    await ctx.write(file.fd, line);
    const reply = decode(await ctx.read(file.fd, 4096));
    await file.close();
    return reply;
  };
  await quietly(() => exchange('/dev/sealed', JSON.stringify({ v: 1, op: 'list' })));
  const headers = { authorization: 'Bearer ${PLACEHOLDER}' };
  await quietly(() => ctx.fetch('https://api.test/', { headers }));
  const reply = await exchange('/dev/embedder', '{"kind":"test.who"}\\n').catch((e) => e.code);
  const sudo = await ctx.spawn({ argv: ['sudo', '-v'], stderr: 'null' });
  await sudo.wait();
  const status = decode(await ctx.fs.readFile('/proc/self/status')).split('\\n');
  const field = (key) => status.filter((l) => l.startsWith(key + ':')).map((l) => l.split('\\t')[1]);
  const seen = {
    pid: ctx.pid,
    sudo: sudo.pid,
    ppid: field('PPid')[0],
    uid: Number(field('Uid')[0]),
    umask: field('Umask')[0],
    tags: field('Tag'),
    reply,
  };
  await ctx.fs.writeFile('/tmp/seen-' + ctx.argv[1], JSON.stringify(seen));
  while (!(await ctx.fs.exists('/tmp/finish'))) await new Promise((r) => setTimeout(r, 30));
}`;

async function eventually(read) {
  for (let i = 0; i < 600; i++) {
    const got = await read();
    if (got) return got;
    await delay(50);
  }
  assert.fail('nothing was reported');
}

async function holding(t, kernel, names) {
  const tmp = await kernel.root.getDirectoryHandle('tmp');
  const proto = Object.getPrototypeOf(await tmp.getFileHandle(names[0]));
  const { getFile } = proto;
  const held = Object.fromEntries(names.map((name) => [name, Promise.withResolvers()]));
  const resume = Promise.withResolvers();
  t.mock.method(proto, 'getFile', async function (...args) {
    if (Object.hasOwn(held, this.name)) {
      held[this.name].resolve();
      await resume.promise;
    }
    return getFile.apply(this, args);
  });
  return {
    reached: Promise.all(Object.values(held).map(({ promise }) => promise)),
    resume: resume.resolve,
  };
}

const ended = async (parents) => {
  for (const parent of parents) await parent.signal('SIGKILL');
  for (const parent of parents) await parent.ended;
};

const CASES = {
  two: { connection: 'red', added: 'one', tag: 'red', tags: ['red', 'one'] },
  other: { connection: 'blue', added: 'two', tag: 'blue', tags: ['blue', 'two'] },
  single: { connection: 'green', tag: 'green', tags: ['green'] },
  none: { tags: [] },
};

const pick = (from) =>
  Object.fromEntries(
    ['pid', 'uid', 'tag', 'tags'].filter((key) => key in from).map((key) => [key, from[key]])
  );

test('a child keeps its connection and labels for every hook that names the caller, through a held start', {
  timeout: 120_000,
}, async (t) => {
  const seen = { approve: {}, sealedRequest: {}, sealedFetch: {}, requests: {} };
  const byPid = (hook) => (caller) => {
    seen[hook][caller.pid] = pick(caller);
  };
  const kernel = await createNodeKernel({
    users: 'enforce',
    approve: (req) => {
      byPid('approve')(req);
      return 'deny';
    },
    sealed: {
      request: async (req) => {
        byPid('sealedRequest')(req.caller);
        return { v: 1, names: [] };
      },
      fetch: async (req) => {
        byPid('sealedFetch')(req.caller);
        throw new Error('mock');
      },
    },
    network: {
      transport: {
        traits: { manualRedirects: true, encodedBodies: true, maxRequestBody: 0 },
        fetch: () => assert.fail('the request left the mock'),
      },
    },
  });
  t.after(() => kernel.terminate());
  for (const pkg of ['wasm-bash', 'wasm-coreutils']) await install(kernel, pkg);
  await program(kernel, 'starter', STARTER);
  await program(kernel, 'caller', CALLER);
  await kernel.sealed.setPlaceholders([PLACEHOLDER]);
  const { uid } = await kernel.users.add({ name: 'cone', groups: ['sudo'] });
  const names = Object.keys(CASES);
  for (const name of names)
    await kernel.writeFile(`/tmp/start-${name}`, `#!/usr/bin/env bash\nexec caller ${name}\n`, {
      mode: 0o755,
    });
  const held = await holding(
    t,
    kernel,
    names.map((name) => `start-${name}`)
  );
  const parents = [];
  const clients = {};
  for (const [name, { connection, added }] of Object.entries(CASES)) {
    const requests = {
      kinds: { 'test.who': {} },
      handle: async ({ stamp }) => {
        seen.requests[stamp.pid] = { connection: name, ...pick(stamp) };
        return `answered ${name}`;
      },
    };
    clients[name] = await attachKernel(
      await kernel.connect({ user: 'cone', requests, ...(connection ? { tag: connection } : {}) })
    );
    parents.push(
      await clients[name].spawn(['bash', '-c', `umask 027; exec starter /tmp/start-${name}`], {
        cwd: '/tmp',
        ...(added ? { tag: added } : {}),
      })
    );
  }
  await held.reached;
  await ended(parents);
  held.resume();

  const observed = {};
  const expected = {};
  for (const [name, { tag, tags }] of Object.entries(CASES)) {
    const child = JSON.parse(
      await eventually(() =>
        kernel.readFile(`/tmp/seen-${name}`).then(
          (bytes) => new TextDecoder().decode(bytes),
          () => undefined
        )
      )
    );
    const { pid, sudo } = child;
    const record = (await clients[name].ps()).find((entry) => entry.pid === pid);
    observed[name] = {
      child,
      record: record && pick(record),
      approve: seen.approve[sudo] ?? 'not reached',
      sealedRequest: seen.sealedRequest[pid] ?? 'not reached',
      sealedFetch: seen.sealedFetch[pid] ?? 'not reached',
      requests: seen.requests[pid] ?? 'not reached',
    };
    const labels = {
      ...(tag ? { tag } : {}),
      ...(tags.length > 1 ? { tags } : {}),
    };
    const always = { ...(tag ? { tag, tags } : {}) };
    expected[name] = {
      child: { pid, sudo, ppid: '1', uid, umask: '0027', tags, reply: `answered ${name}` },
      record: { pid, uid, ...labels },
      approve: { pid: sudo, uid, ...labels },
      sealedRequest: { pid, uid, ...labels },
      sealedFetch: { pid, uid, ...labels },
      requests: { connection: name, pid, uid, ...always },
    };
    t.diagnostic(`${name}: ${JSON.stringify(observed[name])}`);
  }
  await kernel.writeFile('/tmp/finish', '');
  assert.deepEqual(observed, expected);
});

test("a child keeps its parent's output redaction through a held start", {
  timeout: 120_000,
}, async (t) => {
  const written = { '/dev/ttyUSB0': '', '/dev/ttyUSB1': '' };
  const ticket = '1'.repeat(32);
  const kernel = await createNodeKernel({
    users: 'enforce',
    sealed: async (req) =>
      req.op === 'materialize'
        ? { v: 1, ticket }
        : { values: { TOKEN: DUMMY }, placeholders: { TOKEN: SHOWN } },
    devices: {
      open: ({ path }) => ({
        readable: new ReadableStream(),
        writable: new WritableStream({
          write: (chunk) => {
            written[path] += new TextDecoder().decode(chunk);
          },
        }),
        control: () => undefined,
      }),
    },
  });
  t.after(() => kernel.terminate());
  for (const pkg of ['wasm-bash', 'wasm-coreutils']) await install(kernel, pkg);
  await program(kernel, 'starter', STARTER);
  await kernel.users.add({ name: 'cone' });
  for (const path of Object.keys(written)) await kernel.devices.add({ path, mode: 0o666 });
  for (const [name, path] of [
    ['start-sealed', '/dev/ttyUSB0'],
    ['start-plain', '/dev/ttyUSB1'],
  ])
    await kernel.writeFile(
      `/tmp/${name}`,
      `#!/usr/bin/env bash\nprintf 'value ${DUMMY} end\\n' > ${path}\n: > /tmp/done-${name}\n`,
      { mode: 0o755 }
    );
  const held = await holding(t, kernel, ['start-sealed', 'start-plain']);
  const client = await attachKernel(await kernel.connect({ user: 'cone' }));
  const argv = ['/usr/bin/starter', '/tmp/start-sealed'];
  const request = { v: 1, op: 'materialize', path: argv[0], argv, cwd: '/tmp', names: ['TOKEN'] };
  const script = [
    'exec 3<>/dev/sealed',
    'printf %s "$REQ" >&3',
    'read -r reply <&3',
    'exec 3>&-',
    `TOKEN=${SHOWN} SLICC_SEALED_TICKET=${ticket} exec ${argv.join(' ')}`,
  ].join('\n');
  const parents = [
    await client.spawn(['bash', '-c', script], {
      cwd: '/tmp',
      env: { REQ: JSON.stringify(request) },
    }),
    await client.spawn(['starter', '/tmp/start-plain'], { cwd: '/tmp' }),
  ];
  await held.reached;
  await ended(parents);
  held.resume();
  for (const name of ['start-sealed', 'start-plain'])
    await eventually(() => client.fs.exists(`/tmp/done-${name}`));
  await eventually(() => Object.values(written).every((text) => text.includes('end')));
  assert.deepEqual(written, {
    '/dev/ttyUSB0': `value ${SHOWN} end\n`,
    '/dev/ttyUSB1': `value ${DUMMY} end\n`,
  });
});

test('a start takes link rights and the process root from the context of the process that asked', async (t) => {
  const fs = new OpfsFs(memoryRoot());
  const l = new Launcher({
    fs,
    users: 'enforce',
    createWorker: () => assert.fail('no program may start'),
  });
  t.after(() => l.unmountAll());
  await fs.writeFile('/tool.wasm', messageWasm('mock').head);
  await l.fs.chmod('/tool.wasm', 0o755);
  const started = t.mock.method(l, 'start', (req) => ({
    pid: 90,
    cred: () => req.cred,
    exited: Promise.resolve(0),
    onState() {},
  }));
  l.creds.set(81, { cred: () => userCred(1000, 1000), dumpable: () => true });
  const own = Object.freeze({ links: 1000, rootId: await l.heldRoot(), sudoTree: {} });
  const planning = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const key = l.cacheKey.bind(l);
  t.mock.method(l, 'cacheKey', async (...args) => {
    planning.resolve();
    await resume.promise;
    return key(...args);
  });
  const spawn = l.spawner(81, assert.fail, own);
  const running = spawn(
    { file: '/tool.wasm', argv: ['/tool.wasm'], cwd: '/', env: {} },
    new FdTable()
  );
  await planning.promise;
  l.creds.delete(81);
  resume.resolve();
  await running;
  const [req] = started.mock.calls.at(-1).arguments;
  assert.equal(req.parent, own);
  assert.deepEqual([req.links, req.rootId], [1000, own.rootId]);
});
