import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryMeta } from '../../src/fs/meta.ts';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { RemoteWatch } from '../../src/fs/remote.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';

const from = '/job/source',
  to = '/job/target',
  index = '/.slicc-renames';
async function put(dir, name, text) {
  const f = await dir.getFileHandle(name, { create: true }),
    s = await f.createWritable();
  await s.write(text);
  await s.close();
  return f;
}
async function bytes(dir, name) {
  return (await (await dir.getFileHandle(name)).getFile()).text();
}

async function departingPeer(t, channel, lock) {
  const end = Promise.withResolvers(),
    stop = new AbortController(),
    granted = Promise.withResolvers(),
    hello = Promise.withResolvers();
  const locks = {
    query: () => navigator.locks.query(),
    request(name, ...args) {
      const cb = args.pop();
      return navigator.locks
        .request(name, { ...args[0], signal: stop.signal }, () => Promise.race([cb(), end.promise]))
        .catch((e) => {
          if (!stop.signal.aborted) throw e;
        });
    },
  };
  const watch = new RemoteWatch(channel + ':watch', { locks });
  const receive = watch.receive.bind(watch);
  let saved;
  watch.receive = (msg) => {
    if (msg.hello) {
      saved = msg;
      hello.resolve();
    } else receive(msg);
  };
  watch.quiet = () => new Promise(() => {});
  await watch.peered();
  void locks.request(lock, () => {
    granted.resolve();
    return end.promise;
  });
  await granted.promise;
  const close = () => {
    if (stop.signal.aborted) return;
    watch.channel.close();
    stop.abort();
    end.resolve();
  };
  t.after(close);
  return {
    id: watch.tab,
    hello: hello.promise,
    announce: () => watch.announce([]),
    flush: () => receive(saved),
    stop: close,
  };
}

async function setup(t) {
  const channel = crypto.randomUUID(),
    lock = 'slicc-rename:' + channel + ':' + crypto.randomUUID(),
    intent = index + '/' + crypto.randomUUID();
  const root = memoryRoot(),
    meta = new MemoryMeta(),
    job = await root.getDirectoryHandle('job', { create: true }),
    source = await job.getDirectoryHandle('source', { create: true }),
    target = await job.getDirectoryHandle('target', { create: true });
  const first = await put(source, 'first', 'first');
  await put(source, 'last', 'recovered');
  await first.move(target, 'first');
  await put(root, 'template', 'arriving');
  await put(root, 'unrelated', 'unchanged');
  await meta.update(from, () => ({ path: from, ino: 31 }));
  await meta.update('/alias', () => ({ path: '/alias', link: to }));
  await meta.update(intent, () => ({
    path: intent,
    rename: { from, to, at: 1, root: { ino: 31 }, lock },
  }));
  const holder = await departingPeer(t, channel, lock),
    { id } = holder;
  const fs = new OpfsFs(root, meta, channel),
    remote = fs.remote;
  const known = Promise.withResolvers(),
    flush = Promise.withResolvers(),
    gone = Promise.withResolvers();
  const arrive = remote.arrived.bind(remote),
    flushAt = remote.flushingAt.bind(remote),
    onGone = remote.gone;
  t.mock.method(remote, 'arrived', (who) => {
    arrive(who);
    if (who === id) known.resolve();
  });
  t.mock.method(remote, 'flushingAt', (who) => {
    flushAt(who);
    if (who === id) flush.resolve();
  });
  t.mock.method(remote, 'gone', () => {
    onGone();
    gone.resolve();
  });
  await holder.hello;
  await holder.announce();
  await known.promise;
  assert.deepEqual([...remote.peers], [id]);
  await fs.reconcile();
  assert.equal((await meta.get([intent]))[0].rename.lock, lock);
  holder.flush();
  await flush.promise;
  assert.ok(remote.flushes.has(id));
  return {
    root,
    source,
    target,
    meta,
    fs,
    remote,
    holder,
    id,
    lock,
    intent,
    alive: channel + ':watch:' + id,
    gone: gone.promise,
  };
}

async function independentCreate(t, fs, meta, queued) {
  const readAhead = Promise.withResolvers(),
    release = Promise.withResolvers();
  if (queued) {
    const under = meta.under.bind(meta);
    t.mock.method(meta, 'under', async (p) => {
      if (p === index) {
        readAhead.resolve();
        await release.promise;
      }
      return under(p);
    });
    void fs.orphans();
  }
  try {
    const outcome = await Promise.race([
      fs.createExclusive('/independent').then(() => 'created'),
      readAhead.promise.then(() => 'looked ahead'),
    ]);
    assert.equal(
      outcome,
      'created',
      'work still queued behind this replay must not gate a disjoint create'
    );
  } finally {
    release.resolve();
  }
}

for (const mode of [
  'destination after replay starts',
  'destination with undelayed join',
  'aliased source during discovery',
  'create after replay starts',
  'mkdir after replay starts',
]) {
  test('last peer departs during the create join: ' + mode, { timeout: 12000 }, async (t) => {
    const { root, source, target, meta, fs, remote, holder, id, lock, intent, alive, gone } =
      await setup(t);
    const early = mode.startsWith('aliased'),
      undelayed = mode.endsWith('undelayed join'),
      order = [],
      reading = Promise.withResolvers(),
      indexed = Promise.withResolvers(),
      inside = Promise.withResolvers(),
      release = Promise.withResolvers(),
      joining = Promise.withResolvers();
    const gated = Promise.withResolvers(),
      waitingForIndex = Promise.withResolvers();
    let allowIndex = !early;
    if (early) {
      const under = meta.under.bind(meta);
      t.mock.method(meta, 'under', async (p) => {
        if (p === index && !allowIndex) {
          reading.resolve();
          await indexed.promise;
        }
        return under(p);
      });
    }
    if (undelayed) {
      const scan = fs.finishRenames,
        claim = fs.copyInto;
      t.mock.method(fs, 'finishRenames', function (...args) {
        order.push('scan');
        return scan.apply(this, args);
      });
      t.mock.method(fs, 'copyInto', function (...args) {
        order.push('claim');
        return claim.apply(this, args);
      });
    }
    const move = fs.moveChild;
    t.mock.method(fs, 'moveChild', async function (f, dir, n) {
      if (n === 'last') {
        const barrier = [...this.renamingDirs].find((b) => b.from === from && b.to === to);
        assert.ok(barrier);
        const done = barrier.done;
        Object.defineProperty(barrier, 'done', {
          get() {
            gated.resolve();
            return done;
          },
        });
        if (undelayed) order.push('transfer');
        inside.resolve();
        await release.promise;
      }
      return move.call(this, f, dir, n);
    });
    if (early && fs.creationBlocked) {
      const block = fs.creationBlocked;
      t.mock.method(fs, 'creationBlocked', function (paths) {
        const wait = block.call(this, paths);
        if (wait) {
          if (!allowIndex) waitingForIndex.resolve();
          else if (paths.includes(to + '/last')) gated.resolve();
        }
        return wait;
      });
    }
    const join = remote.peered;
    t.mock.method(
      remote,
      'peered',
      async function () {
        const pending = join.call(this);
        joining.resolve();
        const answer = await pending;
        assert.equal(answer, false);
        if (undelayed) order.push('join returned false');
        else if (!early) await inside.promise;
        return answer;
      },
      { times: 1 }
    );
    const operation = early
      ? fs.copyFile('/alias/last', '/out', { exclusive: true })
      : mode.startsWith('mkdir')
        ? fs.mkdir(from + '/new')
        : mode.startsWith('create')
          ? fs.createExclusive('/alias/last')
          : fs.copyFile('/template', to + '/last', { exclusive: true });
    const result = operation.then(
      () => 'ok',
      (e) => e.code
    );
    try {
      await joining.promise;
      const census = await navigator.locks.query();
      assert.ok(census.held.some((l) => l.name === alive));
      assert.ok(census.held.some((l) => l.name === lock));
      assert.ok(census.pending.some((l) => l.name === alive));
      if (remote.departed) assert.equal(remote.departed.has(id), false);
      holder.stop();
      await gone;
      if (remote.departed) assert.ok(remote.departed.has(id));
      let discovery;
      if (early) {
        await reading.promise;
        discovery = await Promise.race([waitingForIndex.promise.then(() => 'waited'), result]);
        allowIndex = true;
        indexed.resolve();
      }
      await inside.promise;
      assert.equal(remote.peers.size, 0);
      assert.equal(remote.flushes.has(id), false);
      assert.equal(fs.amongPeers(), false);
      assert.equal(await bytes(target, 'first'), 'first');
      assert.equal(await bytes(source, 'last'), 'recovered');
      const disposition = undelayed
        ? undefined
        : await Promise.race([gated.promise.then(() => 'waited'), result]);
      assert.equal(await fs.readFile('/unrelated'), 'unchanged');
      await independentCreate(t, fs, meta, mode.startsWith('create'));
      await fs.writeFile('/independent', 'ok');
      assert.equal(await bytes(root, 'independent'), 'ok');
      const visible = await bytes(target, 'last').catch((e) => e.name);
      if (undelayed) order.push('released');
      release.resolve();
      await fs.replaying;
      const actual = {
        discovery,
        disposition,
        visible,
        result: await result,
        first: await bytes(target, 'first'),
        last: await bytes(target, 'last'),
        directories: (await Array.fromAsync((await root.getDirectoryHandle('job')).keys())).sort(),
        children: (await Array.fromAsync(target.keys())).sort(),
        intents: (await meta.under(intent)).length,
      };
      assert.deepEqual(actual, {
        discovery: early ? 'waited' : undefined,
        disposition: undelayed ? undefined : 'waited',
        visible: 'NotFoundError',
        result: early ? 'ok' : mode.startsWith('mkdir') ? 'ENOENT' : 'EEXIST',
        first: 'first',
        last: 'recovered',
        directories: ['target'],
        children: ['first', 'last'],
        intents: 0,
      });
      if (undelayed) {
        assert.deepEqual(order, ['scan', 'join returned false', 'transfer', 'released', 'claim']);
        assert.equal(await bytes(root, 'template'), 'arriving');
      }
      if (early) assert.equal(await bytes(root, 'out'), 'recovered');
    } finally {
      allowIndex = true;
      indexed.resolve();
      release.resolve();
    }
  });
}
