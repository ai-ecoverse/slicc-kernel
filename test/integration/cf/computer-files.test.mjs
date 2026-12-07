import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, describe, it } from 'node:test';
import { VfsNodes } from '../../../src/kernel/vfs-file.ts';
import { computerWith, run, workspaceDriver } from './computer-harness.mjs';

const MOUNT = '/workspace';

function permissions(st) {
  const type = st.isDirectory ? 'd' : st.isSymbolicLink ? 'l' : '-';
  const bits = st.isSymbolicLink ? 0o777 : st.mode & 0o777;
  const rwx = [6, 3, 0]
    .map((shift) => {
      const part = (bits >> shift) & 7;
      return `${part & 4 ? 'r' : '-'}${part & 2 ? 'w' : '-'}${part & 1 ? 'x' : '-'}`;
    })
    .join('');
  return `${type}${rwx}`;
}

async function landing(fs, path, want, previous = '') {
  const seen = [];
  const deadline = Date.now() + 5000;
  for (;;) {
    const text = await fs.readFile(path, 'utf8').catch((err) => {
      if (err.code !== 'ENOENT') throw err;
      return undefined;
    });
    if (text === want) return seen;
    const shown = text === undefined ? 'ENOENT' : JSON.stringify(text);
    if (seen.at(-1) !== shown) seen.push(shown);
    const states = seen.join(' then ');
    if (text !== undefined && text !== '' && text !== previous)
      assert.fail(`${path} showed ${shown} instead of ${JSON.stringify(want)}: ${states}`);
    if (Date.now() >= deadline)
      assert.fail(`${path} never showed ${JSON.stringify(want)} within 5 s: ${states}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe('the Workspace mounted in the kernel', () => {
  let computer;
  let ws;
  before(async () => {
    computer = await computerWith();
    ws = computer.workspace;
  });
  after(() => computer.close());

  it('reads a file written with workspace.fs with cat, and the reverse', async () => {
    await ws.fs.mkdir(`${MOUNT}/both`, { recursive: true });
    await ws.fs.writeFile(`${MOUNT}/both/from-ws.txt`, 'written by the Workspace\n');
    const read = await run(ws, 'cat both/from-ws.txt');
    assert.equal(read.exitCode, 0, read.stderr);
    assert.equal(read.stdout, 'written by the Workspace\n');

    const wrote = await run(ws, 'printf "written by bash\\n" > both/from-bash.txt');
    assert.equal(wrote.exitCode, 0, wrote.stderr);
    assert.equal(await ws.fs.readFile(`${MOUNT}/both/from-bash.txt`, 'utf8'), 'written by bash\n');
  });

  it('lands mkdir -p, mv, rm -r, ln -s and chmod +x in the Workspace', async () => {
    const script = [
      'set -e',
      'mkdir -p tree/a/b/c',
      'echo leaf > tree/a/b/c/leaf.txt',
      'mv tree/a tree/moved',
      'ln -s moved/b/c/leaf.txt tree/link',
      'mkdir -p tree/doomed/inner && echo x > tree/doomed/inner/x',
      'rm -r tree/doomed',
      "printf '#!/bin/bash\\necho ran with %s\\n' '$1' > tree/run.sh",
      'chmod +x tree/run.sh',
      './tree/run.sh arg',
      'cat tree/link',
    ].join('\n');
    const result = await run(ws, script);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout, 'ran with arg\nleaf\n');

    assert.equal((await ws.fs.lstat(`${MOUNT}/tree/moved/b/c`)).isDirectory, true);
    await assert.rejects(ws.fs.lstat(`${MOUNT}/tree/a`), { code: 'ENOENT' });
    await assert.rejects(ws.fs.lstat(`${MOUNT}/tree/doomed`), { code: 'ENOENT' });
    assert.equal((await ws.fs.lstat(`${MOUNT}/tree/link`)).isSymbolicLink, true);
    assert.equal(await ws.fs.readlink(`${MOUNT}/tree/link`), 'moved/b/c/leaf.txt');
    assert.equal((await ws.fs.stat(`${MOUNT}/tree/run.sh`)).mode & 0o777, 0o755);
  });

  it('shows in ls -la what the Workspace shows', async () => {
    const dir = `${MOUNT}/listing`;
    await ws.fs.mkdir(`${dir}/sub`, { recursive: true });
    await ws.fs.writeFile(`${dir}/private`, 'secret', { mode: 0o600 });
    await ws.fs.writeFile(`${dir}/tool`, '#!/bin/bash\n', { mode: 0o755 });
    await ws.fs.writeFile(`${dir}/plain`, 'x'.repeat(1234));
    await ws.fs.symlink('plain', `${dir}/pointer`);
    await ws.fs.chmod(`${dir}/sub`, 0o700);

    const result = await run(ws, 'ls -la --time-style=+%s listing');
    assert.equal(result.exitCode, 0, result.stderr);
    const rows = result.stdout
      .split('\n')
      .slice(1)
      .filter(Boolean)
      .map((line) => line.split(/\s+/))
      .filter((cols) => cols[6] !== '.' && cols[6] !== '..');
    const names = rows.map((cols) => cols[6]).sort();
    const listed = (await ws.fs.readdir(dir)).map((entry) => entry.name).sort();
    assert.deepEqual(names, listed);
    for (const [perms, , , , size, mtime, name, arrow, target] of rows) {
      const st = await ws.fs.lstat(`${dir}/${name}`);
      assert.equal(perms, permissions(st), name);
      assert.equal(Number(mtime), Math.floor(st.mtime / 1000), name);
      if (!st.isDirectory) assert.equal(Number(size), st.size, name);
      if (st.isSymbolicLink) {
        assert.equal(arrow, '->');
        assert.equal(target, await ws.fs.readlink(`${dir}/${name}`));
      }
    }
  });

  it('appends, truncates and overwrites in the middle of a file', async () => {
    const script = [
      'set -e',
      'mkdir -p edits',
      'echo one > edits/f',
      'echo two >> edits/f',
      'truncate -s 6 edits/f',
      'printf XY | dd of=edits/f bs=1 seek=2 conv=notrunc status=none',
      'truncate -s 9 edits/f',
      'printf Z >> edits/f',
    ].join('\n');
    const result = await run(ws, script);
    assert.equal(result.exitCode, 0, result.stderr);
    const bytes = new Uint8Array(
      await new Response(await ws.fs.readFile(`${MOUNT}/edits/f`)).arrayBuffer()
    );
    assert.deepEqual([...bytes], [...new TextEncoder().encode('onXYtw\0\0\0Z')]);
  });

  it('shows a file it creates while the file is still open', async () => {
    const script = [
      'mkdir -p open',
      'exec 3>open/pending.txt',
      'ls open',
      'stat -c %s open/pending.txt',
      'echo hi >&3',
      'set -C',
      '(echo x > open/pending.txt) 2>/dev/null || echo refused',
      'set +C',
      'chmod 600 open/pending.txt',
      'exec 3>&-',
      'cat open/pending.txt',
      ': > open/empty.txt',
      '(umask 077; echo s > open/secret.txt)',
      'mv open/pending.txt open/moved.txt',
    ].join('\n');
    const result = await run(ws, script);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout, 'pending.txt\n0\nrefused\nhi\n');
    assert.equal(await ws.fs.readFile(`${MOUNT}/open/moved.txt`, 'utf8'), 'hi\n');
    assert.equal((await ws.fs.stat(`${MOUNT}/open/moved.txt`)).mode & 0o777, 0o600);
    assert.equal((await ws.fs.stat(`${MOUNT}/open/empty.txt`)).size, 0);
    assert.equal((await ws.fs.stat(`${MOUNT}/open/secret.txt`)).mode & 0o777, 0o600);
    const missing = await run(ws, 'echo x > open/no/such/file');
    assert.notEqual(missing.exitCode, 0);
    assert.match(missing.stderr, /No such file or directory/);
  });

  it('keeps the mode of a file it rewrites', async () => {
    await ws.fs.writeFile(`${MOUNT}/kept.sh`, 'old', { mode: 0o750 });
    const result = await run(ws, 'echo new > kept.sh && cat kept.sh');
    assert.equal(result.stdout, 'new\n');
    assert.equal((await ws.fs.stat(`${MOUNT}/kept.sh`)).mode & 0o777, 0o750);
  });

  it('sees what workspace.fs changes between runs at once', async () => {
    await ws.fs.writeFile(`${MOUNT}/changing.txt`, 'first');
    assert.equal((await run(ws, 'cat changing.txt')).stdout, 'first');
    await ws.fs.writeFile(`${MOUNT}/changing.txt`, 'second, longer');
    assert.equal((await run(ws, 'cat changing.txt')).stdout, 'second, longer');
    await ws.fs.rm(`${MOUNT}/changing.txt`);
    assert.equal((await run(ws, 'test -e changing.txt || echo gone')).stdout, 'gone\n');
  });

  it('answers a hard link the way other link-less mounts do', async () => {
    await ws.fs.writeFile(`${MOUNT}/single.txt`, 'one name');
    const result = await run(ws, 'ln single.txt second.txt');
    assert.notEqual(result.exitCode, 0);
    assert.match(result.stderr, /hard link/);
    await assert.rejects(ws.fs.lstat(`${MOUNT}/second.txt`), { code: 'ENOENT' });
  });

  it('reports no owners but the mount options', async () => {
    const result = await run(ws, 'touch owned && stat -c "%u %g" owned && chown 1000 owned');
    assert.equal(result.stdout, '0 0\n');
    assert.notEqual(result.exitCode, 0);
  });
});

describe('closed files committed behind the run', () => {
  let computer;
  let ws;
  const writes = [];
  const counting = (fs) =>
    new Proxy(fs, {
      get(target, key) {
        const value = target[key];
        if (typeof value !== 'function') return value;
        if (key !== 'writeFile' && key !== 'rm') return value.bind(target);
        return async (path, ...rest) => {
          const done = await value.call(target, path, ...rest);
          writes.push(`${key} ${path}`);
          return done;
        };
      },
    });
  before(async () => {
    computer = await computerWith({
      wrapFs: counting,
      backend: { writeBehind: { idleMs: 60_000, maxMs: 60_000 } },
    });
    ws = computer.workspace;
  });
  after(() => computer.close());

  it('lands every file before the result, and a removed temporary file never', async () => {
    writes.length = 0;
    const result = await run(
      ws,
      'mkdir -p wb/d && for i in 1 2 3; do echo $i > wb/f$i; done; echo t > wb/tmp; rm wb/tmp; echo x > wb/d/x; rm -r wb/d; cat wb/f2'
    );
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout, '2\n');
    for (const i of [1, 2, 3])
      assert.equal(await ws.fs.readFile(`${MOUNT}/wb/f${i}`, 'utf8'), `${i}\n`);
    await assert.rejects(ws.fs.lstat(`${MOUNT}/wb/tmp`), { code: 'ENOENT' });
    await assert.rejects(ws.fs.lstat(`${MOUNT}/wb/d`), { code: 'ENOENT' });
    assert.ok(!writes.some((entry) => entry.endsWith('/wb/tmp')), writes.join('\n'));
    for (const i of [1, 2, 3])
      assert.equal(writes.filter((entry) => entry === `writeFile ${MOUNT}/wb/f${i}`).length, 1);
  });

  it('a WASI create commits once unless O_EXCL requests an immediate claim', async () => {
    const fixture = new URL('../fixtures/excltest/', import.meta.url);
    for (const file of ['package.json', 'bin/excltest.wasm']) {
      await computer.kernel.writeFile(
        `/node_modules/excltest/${file}`,
        await readFile(new URL(file, fixture))
      );
    }
    for (const [how, count] of [
      ['trunc', 1],
      ['excl', 2],
    ]) {
      const dir = `${MOUNT}/wasi-${how}`;
      await ws.fs.mkdir(dir, { recursive: true });
      writes.length = 0;
      const result = await run(ws, `excltest create ${dir} 1 ${how}`);
      assert.equal(result.exitCode, 0, result.stderr);
      assert.equal(await ws.fs.readFile(`${dir}/f0`, 'utf8'), 'x');
      assert.equal(writes.filter((entry) => entry === `writeFile ${dir}/f0`).length, count);
    }
  });

  for (const competing of [false, true]) {
    it(`waits for the Workspace to ${competing ? 'refuse' : 'commit'} an exclusive create`, async () => {
      const fs = ws.fs;
      const file = `/exclusive-${competing ? 'taken' : 'free'}`;
      const submitted = Promise.withResolvers();
      const proceed = Promise.withResolvers();
      let settled = false;
      const driver = workspaceDriver(
        {
          lstat: (path) => fs.lstat(path),
          stat: (path) => fs.stat(path),
          async writeFile(path, content, options) {
            const data = new Uint8Array(await new Response(content).arrayBuffer());
            submitted.resolve();
            await proceed.promise;
            try {
              return await fs.writeFile(path, data, options);
            } finally {
              settled = true;
            }
          },
        },
        { writeBehind: { idleMs: 60_000, maxMs: 60_000 } }
      );
      const creation = driver
        .open(file, {
          write: true,
          create: true,
          exclusive: true,
          truncate: false,
          owner: { mode: 0o600 },
        })
        .then((fh) => driver.release(fh))
        .then(
          () => ({ result: 'created', settled }),
          (err) => ({ result: err.code, settled })
        );
      try {
        await Promise.race([submitted.promise, creation]);
        if (competing) await fs.writeFile(file, 'existing', { mode: 0o640 });
      } finally {
        proceed.resolve();
      }
      const outcome = await creation;
      const pending = driver.pending();
      const flushError = await driver.flush().catch((err) => err.code);
      assert.deepEqual(outcome, { result: competing ? 'EEXIST' : 'created', settled: true });
      assert.equal(pending, false);
      assert.equal(flushError, undefined);
      assert.equal(await fs.readFile(file, 'utf8'), competing ? 'existing' : '');
      assert.equal((await fs.stat(file)).mode & 0o777, competing ? 0o640 : 0o600);
      if (!competing) {
        const writer = await driver.open(file, {
          write: true,
          create: false,
          exclusive: false,
          truncate: false,
        });
        await driver.write(writer, 0, new TextEncoder().encode('later'));
        await driver.release(writer);
        assert.equal(await fs.readFile(file, 'utf8'), '');
        await driver.flush();
        assert.equal(await fs.readFile(file, 'utf8'), 'later');
      }
    });
  }

  it('publishes an ordinary create as an overwrite if another Workspace writer creates the name before flush', async () => {
    const fs = ws.fs;
    const path = '/plain-race';
    const driver = workspaceDriver(fs, { writeBehind: { idleMs: 60_000, maxMs: 60_000 } });
    const fh = await driver.open(path, {
      write: true,
      create: true,
      truncate: true,
      exclusive: false,
    });
    await driver.write(fh, 0, new TextEncoder().encode('buffered'));
    await driver.release(fh);
    await assert.rejects(fs.lstat(path), { code: 'ENOENT' });
    await fs.writeFile(path, 'competing');
    await driver.flush();
    assert.equal(await fs.readFile(path, 'utf8'), 'buffered');
  });

  it('returns the confirmed exclusive handle even if retiring an old draft times out', {
    timeout: 2000,
  }, async () => {
    const fs = ws.fs;
    const path = '/confirmed-claim';
    const oldReply = Promise.withResolvers();
    const oldBody = Promise.withResolvers();
    let claims = 0;
    let stale = true;
    const driver = workspaceDriver(
      {
        stat: (p) => fs.stat(p),
        lstat: (p) => fs.lstat(p),
        async writeFile(p, data, flags) {
          if (flags.exclusive) claims++;
          else if (stale) {
            try {
              await fs.writeFile(p, data, flags);
              oldBody.resolve('committed');
            } catch (err) {
              oldBody.resolve(err.code);
            }
            await oldReply.promise;
            return;
          }
          return fs.writeFile(p, data, flags);
        },
      },
      { backendTimeoutMs: 30, writeBehind: { idleMs: 60_000, maxMs: 60_000 } }
    );
    const flags = { write: true, create: true, exclusive: false, truncate: true };
    await fs.writeFile(path, 'old');
    try {
      const old = await driver.open(path, flags);
      await driver.write(old, 0, new TextEncoder().encode('obsolete'));
      await driver.release(old);
      await fs.rm(path);
      stale = false;
      const claim = await driver.open(path, { ...flags, exclusive: true, truncate: false });
      assert.equal(driver.pending(), false);
      assert.equal(await oldBody.promise, 'ECANCELED');
      assert.equal(await fs.readFile(path, 'utf8'), '');
      await driver.write(claim, 0, new TextEncoder().encode('fresh'));
      await driver.release(claim);
      await driver.flush();
      assert.equal(await fs.readFile(path, 'utf8'), 'fresh');
      assert.equal(claims, 1);
    } finally {
      oldReply.resolve();
    }
  });

  it('old open handles cannot change the replacement after an exclusive claim, even with no pending draft', async () => {
    const fs = ws.fs;
    const driver = workspaceDriver(fs, { writeBehind: { idleMs: 60_000, maxMs: 60_000 } });
    const flags = { write: true, create: false, exclusive: false, truncate: false };
    const claim = { ...flags, create: true, exclusive: true };
    const bytes = (value) => new TextEncoder().encode(value);
    for (const pending of [true, false]) {
      const path = `/retired-${pending}`;
      await fs.writeFile(path, 'old');
      const old = await driver.open(path, flags);
      const idle = await driver.open(path, flags);
      const reader = await driver.open(path, { ...flags, write: false });
      await assert.rejects(driver.open(path, claim), { code: 'EEXIST' });
      await driver.write(old, 0, bytes('old draft'));
      if (!pending) await driver.flush(true);
      await fs.rm(path);
      const fresh = await driver.open(path, claim);
      await driver.write(fresh, 0, bytes('fresh'));
      await assert.rejects(driver.write(old, 0, bytes('stale')), { code: 'ESTALE' });
      await assert.rejects(driver.write(idle, 0, bytes('stale')), { code: 'ESTALE' });
      await assert.rejects(driver.read(reader, 0, 5), { code: 'ESTALE' });
      for (const fh of [old, idle, reader]) await driver.release(fh);
      assert.equal(await fs.readFile(path, 'utf8'), '');
      await driver.release(fresh);
      await driver.flush();
      assert.equal(await fs.readFile(path, 'utf8'), 'fresh');
    }
  });

  it('cancels a read body delivered after the backend deadline without blocking other reads', {
    timeout: 2000,
  }, async () => {
    const fs = ws.fs;
    const path = '/late-body';
    await fs.writeFile(path, 'ok');
    const late = Promise.withResolvers();
    let calls = 0;
    let cancelled = 0;
    const driver = workspaceDriver(
      {
        lstat: (p) => fs.lstat(p),
        readFile: (p, opts) => (++calls === 1 ? late.promise : fs.readFile(p, opts)),
      },
      { backendTimeoutMs: 30 }
    );
    const reader = await driver.open(path, {
      write: false,
      create: false,
      exclusive: false,
      truncate: false,
    });
    await assert.rejects(driver.read(reader, 0, 2), { code: 'ETIMEDOUT' });
    assert.equal(new TextDecoder().decode(await driver.read(reader, 0, 2)), 'ok');
    late.resolve(
      new ReadableStream({
        cancel() {
          cancelled++;
        },
      })
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(cancelled, 1);
    await driver.release(reader);
  });

  it('times out a lost exclusive-create reply without undoing or repeating the commit', {
    timeout: 1500,
  }, async () => {
    const fs = ws.fs;
    const path = '/ambiguous';
    const committed = Promise.withResolvers();
    const reply = Promise.withResolvers();
    let claims = 0;
    const driver = workspaceDriver(
      {
        stat: (p) => fs.stat(p),
        lstat: (p) => fs.lstat(p),
        async writeFile(p, data, flags) {
          if (!flags.exclusive) return fs.writeFile(p, data, flags);
          claims++;
          await fs.writeFile(p, data, flags);
          committed.resolve();
          await reply.promise;
        },
      },
      { backendTimeoutMs: 30, writeBehind: { idleMs: 60_000, maxMs: 60_000 } }
    );
    await fs.writeFile(path, 'old');
    const old = await driver.open(path, {
      create: false,
      write: true,
      truncate: true,
      exclusive: false,
    });
    await driver.write(old, 0, new TextEncoder().encode('obsolete'));
    await fs.rm(path);
    const flags = {
      create: true,
      exclusive: true,
      truncate: false,
      write: true,
      owner: { mode: 0o600 },
    };
    const opening = driver.open(path, flags);
    try {
      await committed.promise;
      await assert.rejects(opening, { code: 'ETIMEDOUT' });
      await assert.rejects(driver.write(old, 0, Uint8Array.of(1)), { code: 'ESTALE' });
      await driver.release(old);
      assert.equal(driver.pending(), false);
      await assert.rejects(driver.open(path, flags), { code: 'EEXIST' });
      assert.equal(claims, 1);
      await driver.flush(true);
      assert.equal(await fs.readFile(path, 'utf8'), '');
      assert.equal((await fs.stat(path)).mode & 0o777, 0o600);
    } finally {
      reply.resolve();
    }
    await driver.settled();
  });

  it('releases the driver queue after a stalled lookup or stream read', {
    timeout: 1500,
  }, async () => {
    const fs = ws.fs;
    const path = '/read-timeout';
    await fs.writeFile(path, 'x');
    const reply = Promise.withResolvers();
    let stalled = true;
    let cancelled = false;
    const driver = workspaceDriver(
      {
        lstat: (p) => (stalled ? reply.promise : fs.lstat(p)),
        readFile: async () =>
          new ReadableStream({
            cancel() {
              cancelled = true;
            },
          }),
      },
      { backendTimeoutMs: 30 }
    );
    const lookup = driver.getattr(path);
    try {
      await assert.rejects(lookup, { code: 'ETIMEDOUT' });
    } finally {
      stalled = false;
      reply.resolve(await fs.lstat(path));
    }
    const fh = await driver.open(path, {
      write: false,
      create: false,
      exclusive: false,
      truncate: false,
    });
    await assert.rejects(driver.read(fh, 0, 1), { code: 'ETIMEDOUT' });
    assert.equal(cancelled, true);
    await driver.release(fh);
    assert.equal((await driver.getattr(path)).size, 1);
  });

  it('bounds streaming write waits without expiring a healthy idle file handle', {
    timeout: 2000,
  }, async () => {
    const path = '/stream-timeout';
    const fs = ws.fs;
    let stalled = false;
    const driver = workspaceDriver(
      {
        stat: (p) => fs.stat(p),
        lstat: (p) => fs.lstat(p),
        writeFile: (p, data, flags) =>
          stalled ? new Promise(() => {}) : fs.writeFile(p, data, flags),
      },
      { backendTimeoutMs: 30, bufferBytes: 4 }
    );
    const flags = { write: true, create: true, truncate: true, exclusive: false };
    const healthy = await driver.open(path, flags);
    await new Promise((resolve) => setTimeout(resolve, 65));
    await driver.write(healthy, 0, new TextEncoder().encode('still open'));
    await driver.release(healthy);
    assert.equal(await fs.readFile(path, 'utf8'), 'still open');
    stalled = true;
    const blocked = await driver.open(path, flags);
    await assert.rejects(driver.write(blocked, 0, new Uint8Array(8)), { code: 'ETIMEDOUT' });
    await assert.rejects(driver.release(blocked), { code: 'ETIMEDOUT' });
    const noReply = await driver.open('/no-commit-reply', flags);
    await driver.write(noReply, 0, Uint8Array.of(1));
    await assert.rejects(driver.release(noReply), { code: 'ETIMEDOUT' });
    assert.equal(driver.pending(), false);
    assert.equal((await driver.getattr(path)).size, 10);
  });

  it('a plain recreate aborts the superseded draft and detaches its handles', {
    timeout: 2000,
  }, async () => {
    const fs = ws.fs;
    const at = '/plain-recreate';
    const ended = Promise.withResolvers();
    let streams = 0;
    const driver = workspaceDriver(
      {
        stat: (p) => fs.stat(p),
        lstat: (p) => fs.lstat(p),
        readFile: (p, opts) => fs.readFile(p, opts),
        writeFile: async (p, data, options) => {
          if (++streams !== 1) return fs.writeFile(p, data, options);
          try {
            await fs.writeFile(p, data, options);
            ended.resolve('committed');
          } catch (err) {
            ended.resolve(err.code);
            throw err;
          }
        },
      },
      { writeBehind: { idleMs: 60_000, maxMs: 60_000 } }
    );
    const flags = { write: true, create: true, exclusive: false, truncate: true };
    const bytes = (s) => new TextEncoder().encode(s);
    await fs.writeFile(at, 'before');
    const old = await driver.open(at, flags);
    await driver.write(old, 0, bytes('obsolete'));
    await fs.rm(at);
    const replacement = await driver.open(at, flags);
    await driver.write(replacement, 0, bytes('new'));
    await assert.rejects(driver.write(old, 1, bytes('x')), { code: 'ESTALE' });
    await driver.release(old);
    assert.equal(await ended.promise, 'ECANCELED');
    await assert.rejects(fs.lstat(at), { code: 'ENOENT' });
    await driver.release(replacement);
    await driver.flush();
    assert.equal(await fs.readFile(at, 'utf8'), 'new');
  });

  it('discards a closed draft only after an exclusive create replaces the deleted file', async () => {
    const fs = ws.fs;
    const driver = workspaceDriver(fs, { writeBehind: { idleMs: 60_000, maxMs: 60_000 } });
    const path = '/recreated';
    const flags = { write: true, create: true, exclusive: false, truncate: true };
    const claim = () => driver.open(path, { ...flags, exclusive: true, truncate: false });
    const draft = async (text) => {
      const fh = await driver.open(path, flags);
      await driver.write(fh, 0, new TextEncoder().encode(text));
      await driver.release(fh);
    };
    await fs.writeFile(path, 'first');
    await draft('retained');
    await assert.rejects(claim(), { code: 'EEXIST' });
    await driver.flush();
    assert.equal(await fs.readFile(path, 'utf8'), 'retained');
    await draft('obsolete');
    await fs.rm(path);
    await driver.release(await claim());
    await driver.flush(true);
    assert.equal(await fs.readFile(path, 'utf8'), '');
  });

  it('a plain create, write and close uses just the existence check, parent check and one Workspace write', async () => {
    const path = '/plain-cost';
    const calls = [];
    const backend = new Proxy(ws.fs, {
      get(fs, key) {
        const fn = Reflect.get(fs, key, fs);
        if (typeof fn !== 'function') return fn;
        return (...args) => {
          calls.push([key, args[0]]);
          return Reflect.apply(fn, fs, args);
        };
      },
    });
    const driver = workspaceDriver(backend, { writeBehind: { idleMs: 60_000, maxMs: 60_000 } });
    const handle = await driver.open(path, {
      write: true,
      create: true,
      newEntry: true,
      exclusive: false,
      truncate: false,
    });
    await driver.write(handle, 0, new TextEncoder().encode('payload'));
    await driver.release(handle);
    await assert.rejects(ws.fs.lstat(path), { code: 'ENOENT' });
    await driver.flush();
    assert.deepEqual(calls, [
      ['lstat', path],
      ['stat', '/'],
      ['writeFile', path],
    ]);
    assert.equal(await ws.fs.readFile(path, 'utf8'), 'payload');
  });

  it('an independent lookup takes the backing inode observed only after the created draft finishes', async () => {
    const path = '/wait-for-backing';
    const landed = Promise.withResolvers();
    const reply = Promise.withResolvers();
    const fs = ws.fs;
    const driver = workspaceDriver(
      {
        stat: (p) => fs.stat(p),
        lstat: (p) => fs.lstat(p),
        async writeFile(p, data, opts) {
          await fs.writeFile(p, data, opts);
          landed.resolve();
          await reply.promise;
        },
      },
      { writeBehind: { idleMs: 60_000, maxMs: 60_000 } }
    );
    const handle = await driver.open(path, {
      write: true,
      create: true,
      newEntry: true,
      exclusive: false,
      truncate: false,
    });
    await driver.write(handle, 0, Uint8Array.of(65));
    await driver.release(handle);
    const pending = await driver.getattr(path);
    assert.equal(pending.ino, undefined);
    assert.equal(pending.pendingIdentity, true);
    let answered = false;
    const opening = driver.getattr(path, true).then((st) => {
      answered = true;
      return st;
    });
    try {
      await landed.promise;
      assert.equal(answered, false);
      const original = (await fs.stat(path)).inode;
      await fs.rm(path);
      await fs.writeFile(path, 'replacement');
      const replacement = (await fs.stat(path)).inode;
      assert.notEqual(original, replacement);
      reply.resolve();
      const opened = await opening;
      assert.equal(opened.ino, replacement);
      assert.equal(opened.pendingIdentity, undefined);
      assert.equal(await fs.readFile(path, 'utf8'), 'replacement');
    } finally {
      reply.resolve();
    }
  });

  for (const emscripten of ['glue', 'kernel'])
    it(`a truncating reopen preserves the held description and offset with or without write-behind (${emscripten})`, {
      timeout: 20_000,
    }, async () => {
      const script =
        'set -e; printf abcdefgh > held; exec 3<>held; printf 12 >&3; printf 34 >&3; printf 0123456789 > held; printf ZZ >&3; exec 3>&-; cat held';
      for (const writeBehind of [false, true]) {
        const box = await computerWith({ backend: { writeBehind }, kernelOptions: { emscripten } });
        try {
          const result = await run(box.workspace, script);
          assert.equal(result.exitCode, 0, result.stderr);
          assert.equal(result.stderr, '');
          assert.equal(result.stdout, '0123ZZ6789');
          assert.equal(await box.workspace.fs.readFile(`${MOUNT}/held`, 'utf8'), '0123ZZ6789');
        } finally {
          await box.close();
        }
      }
    });

  it('commits a file rewritten many times in one run about once', async () => {
    await ws.fs.mkdir(`${MOUNT}/wb`, { recursive: true });
    await ws.fs.writeFile(`${MOUNT}/wb/again.sh`, 'old', { mode: 0o750 });
    writes.length = 0;
    const result = await run(
      ws,
      'for i in $(seq 1 20); do echo $i > wb/again.sh; echo $i > wb/new.txt; done'
    );
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(await ws.fs.readFile(`${MOUNT}/wb/again.sh`, 'utf8'), '20\n');
    assert.equal(await ws.fs.readFile(`${MOUNT}/wb/new.txt`, 'utf8'), '20\n');
    assert.equal((await ws.fs.stat(`${MOUNT}/wb/again.sh`)).mode & 0o777, 0o750);
    const commits = writes.filter((entry) => entry.includes('/wb/')).length;
    assert.ok(commits <= 6, writes.join('\n'));
  });

  it('lands what a background process writes after the run ends', { timeout: 20_000 }, async () => {
    const prompt = await computerWith();
    try {
      const fs = prompt.workspace.fs;
      const path = `${MOUNT}/wb/late.txt`;
      const script =
        'mkdir -p wb && mkfifo /tmp/go || exit 1; (read -r go < /tmp/go && echo late > wb/late.txt) > /dev/null 2>&1 &';
      const result = await run(prompt.workspace, script);
      assert.equal(result.exitCode, 0, result.stderr);
      await assert.rejects(fs.lstat(path), { code: 'ENOENT' });
      const [, signal] = await Promise.all([
        landing(fs, path, 'late\n'),
        prompt.kernel.run(['bash', '-c', 'echo go > /tmp/go']),
      ]);
      assert.equal(signal.status, 0, signal.stderr);
    } finally {
      await prompt.close();
    }
  });

  it('truncating a closed write-behind draft to zero still commits within write-behind', async () => {
    const path = '/truncate-closed-draft';
    await ws.fs.writeFile(path, 'original');
    const driver = workspaceDriver(ws.fs, { writeBehind: { idleMs: 20, maxMs: 50 } });
    const h1 = await driver.open(path, {
      write: true,
      create: false,
      exclusive: false,
      truncate: false,
    });
    await driver.write(h1, 0, new TextEncoder().encode('updated'));
    await driver.release(h1);
    await driver.setattr(path, { size: 0 });
    await landing(ws.fs, path, '', 'original');
    assert.equal(driver.pending(), false);
    assert.equal(await ws.fs.readFile(path, 'utf8'), '');
  });

  it('shows a file a background process holds open as empty', { timeout: 20_000 }, async () => {
    const prompt = await computerWith();
    try {
      const fs = prompt.workspace.fs;
      const path = `${MOUNT}/wb/held.txt`;
      const script =
        'mkdir -p wb && mkfifo /tmp/open /tmp/write || exit 1; (read -r go < /tmp/open && exec 3> wb/held.txt && read -r go < /tmp/write && echo late >&3) > /dev/null 2>&1 &';
      const result = await run(prompt.workspace, script);
      assert.equal(result.exitCode, 0, result.stderr);
      const signal = (fifo) => prompt.kernel.run(['bash', '-c', `echo go > ${fifo}`]);
      const [, opened] = await Promise.all([landing(fs, path, ''), signal('/tmp/open')]);
      assert.equal(opened.status, 0, opened.stderr);
      assert.equal(await fs.readFile(path, 'utf8'), '');
      const [seen, wrote] = await Promise.all([landing(fs, path, 'late\n'), signal('/tmp/write')]);
      assert.equal(wrote.status, 0, wrote.stderr);
      assert.deepEqual(seen, ['""']);
    } finally {
      await prompt.close();
    }
  });
});

describe('orphaned kernel file descriptions', () => {
  it('does not fetch or write back ranged pages through the replacement pathname', async () => {
    const path = '/swap';
    const calls = [];
    const nodes = new VfsNodes({
      stat: async () => ({ ranged: true, dev: 4, ino: 1, size: 10 * 1024 * 1024 }),
      pread: async (_, at, n) => {
        calls.push(['read', at]);
        return new Uint8Array(n).fill(97);
      },
      pwrite: async (_, at) => {
        calls.push(['write', at]);
      },
      truncate: async () => {
        calls.push(['truncate']);
      },
    });
    const old = nodes.open(path, undefined, true, undefined, 1, 4);
    assert.deepEqual(await old.pread(1, 0), Uint8Array.of(97));
    const replacement = nodes.open(path, undefined, true, undefined, 2, 4);
    assert.equal(nodes.holding(path), replacement);
    calls.length = 0;
    assert.deepEqual(await old.pread(1, 0), Uint8Array.of(97));
    await old.pwrite(new Uint8Array(9 * 1024 * 1024), 0);
    assert.deepEqual(await old.pread(1, 9 * 1024 * 1024 - 1), Uint8Array.of(0));
    await assert.rejects(old.pread(1, 9 * 1024 * 1024 + 1), { code: 'ESTALE' });
    assert.equal((await old.pread(1, 10 * 1024 * 1024)).length, 0);
    await old.flush();
    assert.deepEqual(calls, []);
  });

  it('a shell fd held across an outside rm and exclusive recreate cannot overwrite the new file', {
    timeout: 30_000,
  }, async (t) => {
    const box = await computerWith({ backend: { writeBehind: false } });
    try {
      const { kernel, workspace } = box;
      const path = MOUNT + '/held';
      const warm = await run(workspace, 'true');
      assert.equal(warm.exitCode, 0, warm.stderr);
      await workspace.fs.mkdir(MOUNT, { recursive: true });
      await workspace.fs.writeFile(path, 'old');
      await kernel.writeFile('/tmp/payload', new Uint8Array(9 * 1024 * 1024));
      const ready = Promise.withResolvers();
      const script =
        'set -e; mkfifo /tmp/resume; exec 3<>held; read -r -n1 letter <&3; echo ready; cat /tmp/resume >/dev/null; cat /tmp/payload >&3; exec 3>&-';
      const shell = kernel.run(['bash', '-c', script], {
        cwd: MOUNT,
        onStdout: (text) => {
          if (text.includes('ready')) ready.resolve();
        },
      });
      await Promise.race([
        ready.promise,
        shell.then((r) => assert.fail('shell ended before ready: ' + r.stderr)),
      ]);
      await workspace.fs.rm(path);
      const signal = await run(
        workspace,
        'set -C; echo fresh >held; rc=$?; echo go >/tmp/resume; exit "$rc"'
      );
      assert.equal(signal.exitCode, 0, signal.stderr);
      const result = await shell;
      await t.test('the replacement still contains exactly the six bytes fresh\\n', async () => {
        assert.equal((await workspace.fs.stat(path)).size, 6);
        assert.equal(await workspace.fs.readFile(path, 'utf8'), 'fresh\n');
      });
      await t.test('the write through the old fd and its close succeed', () => {
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stderr, '');
      });
    } finally {
      await box.close();
    }
  });
});

describe('a close that reaches the mount after the run has ended', () => {
  it('finds the bytes already landed by the flush before the exit event', async () => {
    const computer = await computerWith();
    try {
      const { fs } = computer.workspace;
      const driver = workspaceDriver(fs, { root: '/late', writeBehind: true });
      await driver.mount();
      const bytes = (text) => new TextEncoder().encode(text);
      const flags = { write: true, create: true, truncate: false, exclusive: false };
      const temporary = await driver.open('/temp', flags);
      await driver.write(temporary, 0, bytes('buffered'));
      await driver.release(temporary);
      await assert.rejects(fs.lstat('/late/temp'), { code: 'ENOENT' });
      await driver.unlink('/temp');
      await driver.flush();
      await assert.rejects(fs.lstat('/late/temp'), { code: 'ENOENT' });
      const first = await driver.open('/f', flags);
      await driver.write(first, 0, bytes('one\n'));
      await driver.release(first);
      const second = await driver.open('/f', flags);
      await driver.write(second, 4, bytes('Z'));
      await driver.flush();
      await assert.rejects(fs.lstat('/late/f'), { code: 'ENOENT' });
      assert.equal(driver.pending(), true);
      await driver.flush(true);
      assert.equal(await fs.readFile('/late/f', 'utf8'), 'one\nZ');
      assert.equal(driver.pending(), false);
      await driver.release(second);
      await driver.flush(true);
      assert.equal(await fs.readFile('/late/f', 'utf8'), 'one\nZ');
      const third = await driver.open('/f', flags);
      await driver.write(third, 5, bytes('!'));
      await driver.release(third);
      await driver.flush(true);
      assert.equal(await fs.readFile('/late/f', 'utf8'), 'one\nZ!');
    } finally {
      await computer.close();
    }
  });
});
