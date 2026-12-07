import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';
import { selfSigned } from './test-certs.mjs';

const PROGRAM = `const enc = new TextEncoder();
const dec = new TextDecoder();
const text = (r) => (r.done ? null : dec.decode(r.value));
const outcome = (p) => p.then(() => 'ok', (e) => e.code ?? e.name);
async function rest(reader) {
  let all = '';
  for (;;) {
    const r = await reader.read();
    if (r.done) return all;
    all += dec.decode(r.value);
  }
}
async function pair(ctx) {
  const [a, b] = await ctx.socketpair();
  return Promise.all([ctx.net.adopt(a), ctx.net.adopt(b)]);
}
async function send(conn, words) {
  const w = conn.writable.getWriter();
  await w.write(enc.encode(words));
  w.releaseLock();
}
async function end(conn, words) {
  const w = conn.writable.getWriter();
  await w.write(enc.encode(words));
  await w.close();
}
function watched(reader) {
  const seen = { state: 'pending' };
  seen.done = reader.read().then(
    (r) => {
      seen.state = 'read';
      seen.value = text(r);
    },
    (e) => {
      seen.state = e.name === 'TypeError' ? e.name : (e.code ?? e.name);
    }
  );
  return seen;
}
const OTHER = { server: 'client', client: 'server' };
function upgrade(ctx, o, role, conn) {
  if (role === 'server') return ctx.net.secure(conn, o.server);
  return ctx.net.connect({ socket: conn, host: 'localhost', tls: o.client });
}
function refuse(ctx, o, role, conn) {
  if (role === 'server') return ctx.net.secure(conn, { ...o.server, handshakeTimeout: 0 });
  return ctx.net.connect({ socket: conn, host: 'localhost', tls: { ...o.client, servername: 'not a host' } });
}
async function secured(ctx, o, role, me, peer) {
  const [mine, theirs] = await Promise.all([upgrade(ctx, o, role, me), upgrade(ctx, o, OTHER[role], peer)]);
  await end(theirs, 'hello over tls');
  const next = await rest(mine.readable.getReader());
  await end(mine, 'reply');
  const reply = await rest(theirs.readable.getReader());
  const out = { path: mine.tls.path, same: mine.readable === me.readable, next, reply };
  await Promise.all([mine.close(), theirs.close()]);
  return out;
}
const rows = {
  async abandoned(ctx, o, role) {
    const [me, peer] = await pair(ctx);
    const reader = me.readable.getReader();
    const pending = watched(reader);
    await me.stopReading();
    const atStop = pending.state;
    reader.releaseLock();
    await pending.done;
    return { atStop, released: pending.state, ...(await secured(ctx, o, role, me, peer)) };
  },
  async taken(ctx, o, role) {
    const [me, peer] = await pair(ctx);
    await send(peer, 'plain before');
    const reader = me.readable.getReader();
    const order = [];
    const first = reader.read().then((r) => {
      order.push('read');
      return text(r);
    });
    await me.stopReading().then(() => order.push('stopped'));
    const plain = await first;
    reader.releaseLock();
    return { order, plain, ...(await secured(ctx, o, role, me, peer)) };
  },
  async writing(ctx, o, role) {
    const [me, peer] = await pair(ctx);
    const reader = me.readable.getReader();
    const pending = watched(reader);
    const size = 200000;
    const big = new Uint8Array(size).map((_, i) => i % 251);
    const w = me.writable.getWriter();
    let wrote = 'pending';
    const writing = w.write(big).then(() => {
      wrote = 'done';
    });
    await me.stopReading();
    const atStop = { read: pending.state, write: wrote };
    reader.releaseLock();
    await pending.done;
    const pr = peer.readable.getReader();
    let got = 0;
    let wrong = 0;
    while (got < size) {
      const { value } = await pr.read();
      for (let i = 0; i < value.length; i++) if (value[i] !== (got + i) % 251) wrong++;
      got += value.length;
    }
    pr.releaseLock();
    await writing;
    w.releaseLock();
    return { atStop, got, wrong, wrote, ...(await secured(ctx, o, role, me, peer)) };
  },
  async refused(ctx, o, role) {
    const [me, peer] = await pair(ctx);
    const reader = me.readable.getReader();
    const pending = watched(reader);
    await me.stopReading();
    reader.releaseLock();
    await pending.done;
    await send(peer, 'after');
    const refusal = await outcome(refuse(ctx, o, role, me));
    const next = me.readable.getReader();
    const first = text(await next.read());
    await end(peer, 'more');
    const tail = await rest(next);
    await end(me, 'still open');
    const back = await rest(peer.readable.getReader());
    await Promise.all([me.close(), peer.close()]);
    return { released: pending.state, refusal, first, tail, back };
  },
  async idle(ctx, o, role) {
    const [me, peer] = await pair(ctx);
    await send(peer, 'first');
    const reader = me.readable.getReader();
    const first = text(await reader.read());
    await send(peer, 'second');
    const waiting = async () => (await ctx.select({ read: [me.fd], timeoutMs: 0 })).read.includes(me.fd);
    const before = await waiting();
    await me.stopReading();
    const after = await waiting();
    reader.releaseLock();
    const refusal = await outcome(refuse(ctx, o, role, me));
    const next = me.readable.getReader();
    const second = text(await next.read());
    await Promise.all([me.close(), peer.close()]);
    return { first, before, after, refusal, second };
  },
  async reset(ctx, o, role) {
    const [me, peer] = await pair(ctx);
    const pending = watched(me.readable.getReader());
    await me.stopReading();
    await me.reset();
    await pending.done;
    const theirs = await outcome(peer.readable.getReader().read());
    await peer.close();
    return { pending: pending.state, theirs };
  },
  async closed(ctx, o, role) {
    const [me, peer] = await pair(ctx);
    const pending = watched(me.readable.getReader());
    await me.stopReading();
    await me.close();
    await pending.done;
    await peer.close();
    return { pending: pending.state };
  },
};
export default async function main(ctx) {
  const o = JSON.parse(ctx.argv[1]);
  const out = {};
  for (const role of ['server', 'client']) out[role] = await rows[o.row](ctx, o, role);
  ctx.write(1, JSON.stringify(out));
  return 0;
}
`;

let booted;

function kernel() {
  booted ??= (async () => {
    const k = await createNodeKernel({ users: 'off' });
    const base = new URL('../../node_modules/@ai-ecoverse/wasm-tls-engine/', import.meta.url);
    const entries = await readdir(base, { recursive: true, withFileTypes: true });
    for (const entry of entries.filter((e) => e.isFile())) {
      const file = join(entry.parentPath, entry.name);
      await k.writeFile(
        `/node_modules/@ai-ecoverse/wasm-tls-engine/${relative(fileURLToPath(base), file)}`,
        await readFile(file)
      );
    }
    await k.writeFile(
      '/node_modules/handover/package.json',
      JSON.stringify({
        name: 'handover',
        slicc: { commands: { handover: { abi: 'js', module: 'h.mjs' } } },
      })
    );
    await k.writeFile('/node_modules/handover/h.mjs', PROGRAM);
    return k;
  })();
  return booted;
}

after(async () => {
  if (booted) (await booted).terminate();
});

const own = selfSigned('localhost');
const TLS = {
  server: { server: true, cert: own.cert, key: own.key },
  client: { ca: own.cert, servername: 'localhost' },
};

async function run(row) {
  const r = await (await kernel()).run(['handover', JSON.stringify({ row, ...TLS })], { cwd: '/' });
  assert.equal(r.stderr, '');
  assert.equal(r.status, 0);
  return JSON.parse(r.stdout);
}

const both = (row) => ({ server: row, client: row });
const SECURED = { path: 'kernel', same: true, next: 'hello over tls', reply: 'reply' };
const TIMEOUT = { timeout: 90_000 };

test(
  'conn.stopReading() abandons a read still waiting for bytes: that read stays pending and takes nothing, releasing the reader rejects it, and the upgrade then secures the connection for a new reader, on the server (secure) and the client (connect({ socket })) (#2608)',
  TIMEOUT,
  async () => {
    assert.deepEqual(
      await run('abandoned'),
      both({ atStop: 'pending', released: 'TypeError', ...SECURED })
    );
  }
);

test(
  'a read that took bytes before conn.stopReading() resolves with them before stopReading does, and the secured reader never sees them (#2608)',
  TIMEOUT,
  async () => {
    assert.deepEqual(
      await run('taken'),
      both({ order: ['read', 'stopped'], plain: 'plain before', ...SECURED })
    );
  }
);

test(
  'conn.stopReading() resolves while a plain write is still pending; the write then finishes, its bytes arrive once and in order, and the upgrade follows (#2608)',
  TIMEOUT,
  async () => {
    assert.deepEqual(
      await run('writing'),
      both({
        atStop: { read: 'pending', write: 'pending' },
        got: 200000,
        wrong: 0,
        wrote: 'done',
        ...SECURED,
      })
    );
  }
);

test(
  'after conn.stopReading() and a refused upgrade, a new plain reader gets the bytes that came in meanwhile, then the rest and the end, and the connection still sends (#2608)',
  TIMEOUT,
  async () => {
    assert.deepEqual(
      await run('refused'),
      both({
        released: 'TypeError',
        refusal: 'EINVAL',
        first: 'after',
        tail: 'more',
        back: 'still open',
      })
    );
  }
);

test(
  'a connection with no read() pending has taken nothing from the socket: its bytes stay there across conn.stopReading() and a refused upgrade, for the next reader (#2608)',
  TIMEOUT,
  async () => {
    assert.deepEqual(
      await run('idle'),
      both({ first: 'first', before: true, after: true, refusal: 'EINVAL', second: 'second' })
    );
  }
);

test(
  'reset() ends a stopped connection as close() does: its stopped read fails with EBADF and the peer reads ECONNRESET (#2608)',
  TIMEOUT,
  async () => {
    assert.deepEqual(await run('reset'), both({ pending: 'EBADF', theirs: 'ECONNRESET' }));
  }
);

test(
  'closing a connection whose read conn.stopReading() stopped fails that read with EBADF, as closing does (#2608)',
  TIMEOUT,
  async () => {
    assert.deepEqual(await run('closed'), both({ pending: 'EBADF' }));
  }
);
