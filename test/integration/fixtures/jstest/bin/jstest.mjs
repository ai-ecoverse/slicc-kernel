const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const text = (bytes) => new TextDecoder().decode(bytes);

async function cat(ctx) {
  await ctx.stdin.pipeTo(ctx.stdout, { preventClose: true });
}

async function count(ctx) {
  let total = 0;
  for (;;) {
    const chunk = await ctx.read(0, 1 << 20);
    if (chunk.length === 0) break;
    total += chunk.length;
  }
  await ctx.write(1, `${total}\n`);
}

async function readycount(ctx) {
  await ctx.write(1, 'ready\n');
  await count(ctx);
}

async function yes(ctx) {
  const line = new TextEncoder().encode('y\n'.repeat(4096));
  for (;;) await ctx.write(1, line);
}

async function trap(ctx, [name = 'SIGINT', code = '130']) {
  let caught = 0;
  await ctx.signals.on(name, (sig) => {
    caught = sig;
  });
  await ctx.write(1, 'ready\n');
  while (!caught) await sleep(5);
  await ctx.write(1, `caught ${caught}\n`);
  return Number(code);
}

async function blocked(ctx) {
  await ctx.signals.on('SIGINT', () => ctx.exit(42));
  await ctx.write(1, 'ready\n');
  await ctx.read(0);
  return 0;
}

async function files(ctx, [path]) {
  const f = await ctx.open(path, { read: true, write: true, create: true, truncate: true });
  const big = new Uint8Array(3 * 1024 * 1024 + 17);
  for (let i = 0; i < big.length; i++) big[i] = i % 251;
  await f.write(0, big);
  await f.write(big.length, new TextEncoder().encode('tail'));
  const size = await f.size();
  const back = await f.read(1024 * 1024 - 3, 2 * 1024 * 1024 + 9);
  let same = back.length === 2 * 1024 * 1024 + 9;
  for (let i = 0; same && i < back.length; i++) same = back[i] === (1024 * 1024 - 3 + i) % 251;
  const end = text(await f.read(size - 4, 100));
  await f.truncate(10);
  await f.sync();
  const cut = await f.size();
  await f.close();
  const st = await ctx.fs.stat(path);
  const again = await ctx.open(path);
  const head = await again.read(0, 3);
  await ctx.close(again.fd);
  await ctx.write(1, `${size} ${same} ${end} ${cut} ${st.size} ${st.isFile} ${head.join('.')}\n`);
}

async function fsops(ctx, [dir]) {
  await ctx.fs.mkdir(`${dir}/a/b`);
  await ctx.fs.writeFile(`${dir}/a/b/one.txt`, 'one');
  await ctx.fs.rename(`${dir}/a/b/one.txt`, `${dir}/a/two.txt`);
  await ctx.fs.symlink('two.txt', `${dir}/a/link`);
  const listed = (await ctx.fs.readdir(`${dir}/a`)).sort().join(',');
  const linked = await ctx.fs.readlink(`${dir}/a/link`);
  const content = text(await ctx.fs.readFile(`${dir}/a/two.txt`));
  const lst = await ctx.fs.lstat(`${dir}/a/link`);
  await ctx.fs.unlink(`${dir}/a/link`);
  const gone = await ctx.fs.exists(`${dir}/a/link`);
  const errors = [];
  for (const attempt of [
    () => ctx.open(`${dir}/missing`),
    () => ctx.open(`${dir}/a/two.txt`, { create: true, exclusive: true }),
    () => ctx.open(`${dir}/a`),
  ]) {
    errors.push(
      await attempt().then(
        () => 'ok',
        (err) => err.code
      )
    );
  }
  await ctx.fs.rm(`${dir}/a`);
  await ctx.write(
    1,
    `${listed} ${linked} ${content} ${lst.isSymbolicLink} ${gone} ${errors.join(',')} ${await ctx.fs.exists(dir + '/a')}\n`
  );
}

async function coherent(ctx, [path]) {
  const f = await ctx.open(path, { read: true, write: true, create: true, truncate: true });
  await f.write(0, new TextEncoder().encode('hello'));
  const a = text(await ctx.fs.readFile(path));
  await ctx.fs.writeFile(path, 'world!');
  const b = text(await f.read(0, 10));
  await ctx.fs.rename(path, `${path}.moved`);
  await f.write(0, new TextEncoder().encode('W'));
  const c = text(await ctx.fs.readFile(`${path}.moved`));
  await ctx.fs.unlink(`${path}.moved`);
  await f.write(6, new TextEncoder().encode('?'));
  const d = text(await f.read(0, 10));
  await f.close();
  await ctx.write(1, `${a} ${b} ${c} ${d} ${await ctx.fs.exists(`${path}.moved`)}\n`);
}

async function append(ctx, [path]) {
  const f = await ctx.open(path, { write: true, create: true, truncate: true });
  await f.write(0, new TextEncoder().encode('ab'));
  await f.close();
  const g = await ctx.open(path, { append: true });
  await g.write(0, new TextEncoder().encode('cd'));
  await g.write(0, new TextEncoder().encode('ef'));
  await g.close();
  await ctx.write(1, `${text(await ctx.fs.readFile(path))}\n`);
}

const stamp = () => performance.timeOrigin + performance.now();

async function heldread(ctx, [dir, n]) {
  const f = await ctx.open(`${dir}/f`, { read: true });
  const late = [];
  for (let i = 1; i <= Number(n); i++) {
    await f.read(0, 64);
    await ctx.fs.writeFile(`${dir}/r${i}`, '');
    while (!(await ctx.fs.exists(`${dir}/m${i}`))) await sleep(2);
    const got = text(await f.read(0, 64));
    if (got !== `v${i}`) late.push(`${i}:${got}`);
  }
  await f.close();
  await ctx.write(1, `${late.length === 0 ? 'none' : late.join(' ')}\n`);
}

async function rewrites(ctx, [dir, n]) {
  for (let i = 1; i <= Number(n); i++) {
    while (!(await ctx.fs.exists(`${dir}/r${i}`))) await sleep(2);
    const f = await ctx.open(`${dir}/f`, { write: true, truncate: true });
    await f.write(0, new TextEncoder().encode(`v${i}`));
    await f.sync();
    await f.close();
    await ctx.fs.writeFile(`${dir}/m${i}`, '');
  }
}

async function fsyncfiles(ctx, [dir, n]) {
  for (let i = 1; i <= Number(n); i++) {
    while (!(await ctx.fs.exists(`${dir}/r${i}`))) await sleep(2);
    await sleep(3);
    const f = await ctx.open(`${dir}/f${i}`, { write: true });
    await f.write(0, new TextEncoder().encode('x'));
    await f.sync();
    await f.close();
    await ctx.fs.writeFile(`${dir}/m${i}`, '');
  }
}

async function peerwrite(ctx, [dir, n]) {
  while (!(await ctx.fs.exists(`${dir}/ready`))) await sleep(5);
  const done = [];
  for (let i = 1; i <= Number(n); i++) {
    await ctx.fs.writeFile(`${dir}/n${i}`, '');
    done.push(stamp());
    await sleep(10);
  }
  await ctx.fs.writeFile(`${dir}/stop`, '');
  await ctx.write(1, `${JSON.stringify(done)}\n`);
}

async function peerwatch(ctx, [dir]) {
  const missed = {};
  let k = 1;
  await ctx.fs.writeFile(`${dir}/ready`, '');
  while (!(await ctx.fs.exists(`${dir}/stop`))) {
    const at = stamp();
    if (await ctx.fs.exists(`${dir}/n${k}`)) k++;
    else missed[k] = at;
  }
  await ctx.write(1, `${JSON.stringify({ missed, k })}\n`);
}

async function exclusive(ctx, [path]) {
  const tries = await Promise.allSettled([
    ctx.open(path, { write: true, create: true, exclusive: true }),
    ctx.open(path, { write: true, create: true, exclusive: true }),
  ]);
  const got = tries.filter((t) => t.status === 'fulfilled');
  for (const t of got) await t.value.close();
  const codes = tries.filter((t) => t.status === 'rejected').map((t) => t.reason.code);
  await ctx.write(1, `${got.length} ${codes.join(',')}\n`);
}

async function lock(ctx, [path]) {
  const r = await ctx.open(path, { write: true, create: true, exclusive: true }).then(
    async (f) => {
      await f.close();
      return 'got';
    },
    (err) => err.code
  );
  await ctx.write(1, `${r}\n`);
}

async function closed(ctx, [path]) {
  const f = await ctx.open(path, { write: true, create: true, truncate: true });
  await f.close();
  const g = await ctx.open(`${path}.other`, {
    read: true,
    write: true,
    create: true,
    truncate: true,
  });
  await g.write(0, new TextEncoder().encode('keep'));
  const code = (p) =>
    p.then(
      () => 'ok',
      (err) => err.code
    );
  const after = [
    await code(f.write(0, new TextEncoder().encode('XX'))),
    await code(f.read(0, 4)),
    await code(f.truncate(0)),
    await code(f.size()),
    await code(f.sync()),
    await code(f.close()),
  ];
  const kept = text(await g.read(0, 10));
  await g.close();
  await ctx.write(1, `${after.join(',')} ${kept}\n`);
}

async function badtrunc(ctx, [path]) {
  const f = await ctx.open(path, { read: true, write: true, create: true, truncate: true });
  await f.write(0, new TextEncoder().encode('abc'));
  const code = (p) =>
    p.then(
      () => 'ok',
      (err) => err.code
    );
  const tries = [
    await code(f.truncate(-1)),
    await code(f.truncate(1.5)),
    await code(f.truncate(Number.NaN)),
  ];
  const size = await f.size();
  await f.close();
  await ctx.write(1, `${tries.join(',')} ${size} ${text(await ctx.fs.readFile(path))}\n`);
}

async function dangling(ctx, [path]) {
  await ctx.fs.symlink(`${path}.target`, path);
  const r = await ctx.open(path, { write: true, create: true, exclusive: true }).then(
    async (f) => {
      await f.close();
      return 'opened';
    },
    (err) => err.code
  );
  await ctx.write(1, `${r} ${await ctx.fs.exists(`${path}.target`)}\n`);
}

async function unawaited(ctx) {
  ctx.write(1, new Uint8Array(4 * 1024 * 1024).fill(121));
  return 0;
}

async function pid(ctx) {
  await ctx.write(1, `${ctx.pid} ${await ctx.ppid()}\n`);
}

async function queued(ctx) {
  const w = ctx.stdout.getWriter();
  for (let i = 0; i < 3; i++) w.write(new Uint8Array(1024 * 1024).fill(97 + i));
  w.write(new TextEncoder().encode('END\n'));
  return 0;
}

async function resetpipe(ctx) {
  await ctx.signals.reset('SIGPIPE');
  await yes(ctx);
}

async function ticker(ctx, [count = '20', ms = '50']) {
  for (let i = 0; i < Number(count); i++) {
    await ctx.write(1, `tick ${i}\n`);
    await sleep(Number(ms));
  }
}

async function nap(ctx, [ms = '1000']) {
  await ctx.write(1, 'ready\n');
  const started = performance.now();
  await sleep(Number(ms));
  const slept = performance.now() - started;
  await ctx.write(2, `${slept >= Number(ms) + 400 ? 'held' : 'ran'}\n`);
  return 3;
}

async function badmax(ctx) {
  const code = (p) =>
    p.then(
      () => 'ok',
      (err) => err.code
    );
  const out = [];
  for (const max of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])
    out.push(await code(ctx.read(0, max)));
  await ctx.write(1, `${out.join(',')}\n`);
}

async function strayw(ctx) {
  ctx.write(99, 'x');
  return 0;
}

async function ctxclose(ctx, [path]) {
  const f = await ctx.open(path, { write: true, create: true, truncate: true });
  await ctx.close(f.fd);
  const g = await ctx.open(`${path}.other`, {
    read: true,
    write: true,
    create: true,
    truncate: true,
  });
  await g.write(0, new TextEncoder().encode('keep'));
  const r = await f.write(0, new TextEncoder().encode('XX')).then(
    () => 'ok',
    (err) => err.code
  );
  const kept = text(await g.read(0, 10));
  await g.close();
  await ctx.write(1, `${g.fd === f.fd} ${r} ${kept}\n`);
}

async function badpos(ctx, [path]) {
  const f = await ctx.open(path, { read: true, write: true, create: true, truncate: true });
  await f.write(0, new TextEncoder().encode('abc'));
  const code = (p) =>
    p.then(
      () => 'ok',
      (err) => err.code
    );
  const one = new TextEncoder().encode('Z');
  const tries = [
    await code(f.read(-1, 1)),
    await code(f.read(1.5, 1)),
    await code(f.read(0, -1)),
    await code(f.read(0, Number.POSITIVE_INFINITY)),
    await code(f.write(-1, one)),
    await code(f.write(0.5, one)),
  ];
  await f.close();
  await ctx.write(1, `${tries.join(',')} ${text(await ctx.fs.readFile(path))}\n`);
}

async function selfloop(ctx, [path]) {
  await ctx.fs.symlink(path.split('/').pop(), path);
  const r = await ctx.open(path, { write: true, create: true, exclusive: true }).then(
    () => 'opened',
    (err) => err.code
  );
  await ctx.write(1, `${r}\n`);
}

async function alias(ctx, [dir]) {
  const enc = (t) => new TextEncoder().encode(t);
  await ctx.fs.mkdir(`${dir}/real`);
  await ctx.fs.symlink('real', `${dir}/alias`);
  const a = await ctx.open(`${dir}/alias/f`, {
    read: true,
    write: true,
    create: true,
    truncate: true,
  });
  const r = await ctx.open(`${dir}/real/f`, { read: true, write: true });
  await a.write(0, enc('one'));
  const seen1 = text(await r.read(0, 10));
  await r.write(0, enc('TWO'));
  const seen2 = text(await a.read(0, 10));
  await ctx.fs.unlink(`${dir}/alias`);
  await r.write(3, enc('+'));
  await a.close();
  await r.close();
  const final = text(await ctx.fs.readFile(`${dir}/real/f`));
  await ctx.write(1, `${seen1} ${seen2} ${final}\n`);
}

async function aliasrm(ctx, [dir]) {
  await ctx.fs.mkdir(`${dir}/real`);
  await ctx.fs.writeFile(`${dir}/real/f`, 'keep');
  await ctx.fs.symlink('real', `${dir}/alias`);
  const h = await ctx.open(`${dir}/alias/f`, { read: true, write: true });
  await ctx.fs.unlink(`${dir}/real/f`);
  const before = text(await h.read(0, 10));
  await h.write(4, new TextEncoder().encode('!'));
  const after = text(await h.read(0, 10));
  const gone = !(await ctx.fs.exists(`${dir}/real/f`));
  await h.close();
  await ctx.write(1, `${before} ${after} ${gone}\n`);
}

async function opens(ctx, [path, n = '200']) {
  const started = performance.now();
  for (let i = 0; i < Number(n); i++) {
    const f = await ctx.open(path, { read: true });
    await f.read(0, 16);
    await f.close();
  }
  await ctx.write(1, `${Math.round(performance.now() - started)}\n`);
}

const drainText = async (stream) => {
  let out = '';
  for await (const chunk of stream) out += text(chunk);
  return out;
};

async function spawning(ctx, [dir]) {
  const lines = [];
  const echo = await ctx.spawn({ argv: ['jstest', 'echo', 'a', 'b c'], stdout: 'pipe' });
  lines.push(`${(await drainText(echo.stdout)).split('\n')[0]} ${(await echo.wait()).status}`);
  const counting = await ctx.spawn({ argv: ['jstest', 'count'], stdin: 'pipe', stdout: 'pipe' });
  const w = counting.stdin.getWriter();
  await w.write(new TextEncoder().encode('hello'));
  await w.close();
  lines.push(`${(await drainText(counting.stdout)).trim()} ${(await counting.wait()).status}`);
  const status = await ctx.spawn({ argv: ['jstest', 'status', '7'] });
  lines.push(`status ${(await ctx.wait(status.pid)).status}`);
  await ctx.fs.mkdir(dir);
  const where = await ctx.spawn({
    argv: ['jstest', 'echo'],
    cwd: ctx.resolve(dir),
    stdout: 'pipe',
  });
  lines.push(`cwd ${(await drainText(where.stdout)).split('\n')[1] === ctx.resolve(dir)}`);
  await where.wait();
  const silent = await ctx.spawn({ argv: ['jstest', 'echo', 'hidden'], stdout: 'null' });
  await silent.wait();
  const waiting = await ctx.spawn({ argv: ['jstest', 'wait'], stdout: 'pipe' });
  const reader = waiting.stdout.getReader();
  await reader.read();
  await ctx.kill(waiting.pid, 'SIGTERM');
  const killed = await waiting.wait();
  lines.push(`killed ${killed.status} ${killed.signal}`);
  const failing = await ctx.spawn({ argv: ['jstest', 'throw', 'oops'], stderr: 'pipe' });
  lines.push(`stderr ${(await drainText(failing.stderr)).trim()} ${(await failing.wait()).status}`);
  const stopped = await ctx.spawn({ argv: ['jstest', 'wait'], stdout: 'pipe' });
  await stopped.stdout.getReader().read();
  await stopped.kill();
  lines.push(`child.kill ${(await stopped.wait()).status}`);
  const yes = await ctx.spawn({ argv: ['jstest', 'yes'], stdout: 'pipe' });
  const yesReader = yes.stdout.getReader();
  await yesReader.read();
  await yesReader.cancel();
  lines.push(`cancel ${(await yes.wait()).status}`);
  const aborted = await ctx.spawn({ argv: ['jstest', 'count'], stdin: 'pipe', stdout: 'pipe' });
  await aborted.stdin.abort();
  lines.push(`abort ${(await drainText(aborted.stdout)).trim()} ${(await aborted.wait()).status}`);
  const toErr = await ctx.spawn({ argv: ['jstest', 'echo', 'to-stderr'], stdout: 2 });
  await toErr.wait();
  const missing = await ctx.spawn({ argv: ['no-such-command'] }).then(
    () => 'ok',
    (err) => err.code
  );
  const empty = await ctx.spawn({ argv: [] }).then(
    () => 'ok',
    (err) => err.code
  );
  lines.push(`errors ${missing} ${empty}`);
  await ctx.write(1, `${lines.join('\n')}\n`);
  const inherited = await ctx.spawn({ argv: ['jstest', 'status', '0'], stdout: 'inherit' });
  await inherited.wait();
  const told = await ctx.spawn({ argv: ['jstest', 'echo', 'inherited'] });
  await told.wait();
}

async function numfd(ctx) {
  const free = [];
  for (let fd = 3; free.length < 2; fd++) {
    if (
      await ctx.fdStatus(fd).then(
        () => false,
        () => true
      )
    )
      free.push(fd);
  }
  const r = await ctx.spawn({ argv: ['jstest', 'echo'], stdin: 'pipe', stdout: free[1] }).then(
    () => 'spawned',
    (err) => err.code
  );
  await ctx.write(1, `${r}\n`);
}

async function stdiochecks(ctx) {
  const code = (p) =>
    p.then(
      () => 'ok',
      (err) => err.code
    );
  const typo = await code(ctx.spawn({ argv: ['jstest', 'echo'], stdout: 'pip' }));
  const c = await ctx.spawn({ argv: ['jstest', 'wait'], stdout: 'null', stderr: 'null' });
  await c.kill(0);
  await c.kill('SIGKILL');
  await c.wait();
  const gone = await code(c.kill(0));
  await ctx.close(2);
  const closed = await code(ctx.spawn({ argv: ['jstest', 'echo'], stdin: 'pipe' }));
  await ctx.write(1, `${typo} ${gone} ${closed}\n`);
}

async function ab(ctx) {
  let go = false;
  await ctx.signals.on('SIGUSR1', () => {
    go = true;
  });
  await ctx.write(1, 'A');
  while (!go) await sleep(5);
  await ctx.write(1, 'B');
}

async function lowestFree(ctx) {
  for (let fd = 3; ; fd++) {
    if (
      await ctx.fdStatus(fd).then(
        () => false,
        () => true
      )
    )
      return fd;
  }
}

async function readsteal(ctx) {
  const readEnd = await lowestFree(ctx);
  const c = await ctx.spawn({ argv: ['jstest', 'ab'], stdout: 'pipe', stderr: 'null' });
  const out = c.stdout.getReader();
  const a = text((await out.read()).value);
  const pending = out.read();
  await sleep(50);
  const cat = await ctx.spawn({ argv: ['jstest', 'cat'], stdin: readEnd, stdout: 'pipe' });
  await out.cancel();
  await pending;
  await c.kill('SIGUSR1');
  await c.wait();
  let got = '';
  const r = cat.stdout.getReader();
  for (let x = await r.read(); !x.done; x = await r.read()) got += text(x.value);
  await cat.wait();
  await ctx.write(1, `${a} ${got}\n`);
}

async function readcancel(ctx) {
  const c = await ctx.spawn({ argv: ['jstest', 'wait'], stdout: 'pipe', stderr: 'null' });
  const out = c.stdout.getReader();
  await out.read();
  const pending = out.read();
  await sleep(50);
  await out.cancel();
  const after = await pending;
  await c.kill();
  const exited = await c.wait();
  await ctx.write(1, `cancelled ${after.done} ${exited.status}\n`);
}

async function waitcount(ctx) {
  let go = false;
  await ctx.signals.on('SIGUSR1', () => {
    go = true;
  });
  await ctx.write(1, 'ready\n');
  while (!go) await sleep(5);
  let total = 0;
  for (;;) {
    const chunk = await ctx.read(0, 1 << 20);
    if (chunk.length === 0) break;
    total += chunk.length;
  }
  await ctx.write(1, `${total}`);
}

async function spawnabort(ctx) {
  const c = await ctx.spawn({
    argv: ['jstest', 'waitcount'],
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'null',
  });
  const out = c.stdout.getReader();
  await out.read();
  const w = c.stdin.getWriter();
  const big = 4 * 1024 * 1024;
  w.write(new Uint8Array(big)).catch(() => undefined);
  await sleep(50);
  await w.abort().catch(() => undefined);
  await c.kill('SIGUSR1');
  let got = '';
  for (let r = await out.read(); !r.done; r = await out.read()) got += text(r.value);
  await c.wait();
  const short = Number(got) < 1024 * 1024;
  const free = [];
  for (let fd = 3; free.length < 2; fd++) {
    if (
      await ctx.fdStatus(fd).then(
        () => false,
        () => true
      )
    )
      free.push(fd);
  }
  const badfd = await ctx.spawn({ argv: ['jstest', 'echo'], stdin: 'pipe', stdout: free[1] }).then(
    () => 'ok',
    (err) => err.code
  );
  await ctx.write(1, `aborted ${short} ${badfd}\n`);
  return 0;
}

async function nodir(ctx, [path]) {
  const r = await ctx.open(path, { write: true, create: true }).then(
    () => 'opened',
    (err) => err.code
  );
  await ctx.write(1, `${r}\n`);
}

async function fds(ctx) {
  const out = [];
  for (const fd of [0, 1, 2]) {
    const s = await ctx.fdStatus(fd);
    out.push(`${fd}:${s.type}:${s.tty}:${s.seekable}:${await ctx.isatty(fd)}`);
  }
  await ctx.write(2, `${out.join(' ')}\n`);
}

async function globals(ctx) {
  const names = [
    'fetch',
    'XMLHttpRequest',
    'WebSocket',
    'Worker',
    'indexedDB',
    'caches',
    'postMessage',
    'importScripts',
    'webkitRequestFileSystem',
    'webkitRequestFileSystemSync',
    'webkitResolveLocalFileSystemURL',
    'webkitResolveLocalFileSystemSyncURL',
    'FontFace',
    'FontFaceSet',
    'fonts',
  ];
  const seen = names.map((n) => `${n}=${typeof globalThis[n]}`);
  seen.push(`storage=${typeof globalThis.navigator?.storage}`);
  seen.push(`locks=${typeof globalThis.navigator?.locks}`);
  for (const n of [
    'VideoEncoder',
    'VideoDecoder',
    'AudioEncoder',
    'ImageDecoder',
    'OffscreenCanvas',
  ]) {
    seen.push(`${n}=${typeof globalThis[n]}`);
  }
  const slot = (name) => {
    try {
      globalThis[name] = () => name;
      return `${name}:${globalThis[name]?.() === name ? 'own' : 'kept'}`;
    } catch {
      return `${name}:fixed`;
    }
  };
  seen.push(`slots=${['fetch', 'WebSocket', 'EventSource', 'XMLHttpRequest'].map(slot).join(',')}`);
  await ctx.write(1, `${seen.join(' ')}\n`);
}

async function encode(ctx) {
  if (typeof VideoEncoder === 'undefined') {
    await ctx.write(2, 'no WebCodecs here\n');
    return 69;
  }
  const config = { codec: 'vp8', width: 64, height: 64, bitrate: 200_000, framerate: 30 };
  const { supported } = await VideoEncoder.isConfigSupported(config);
  const chunks = [];
  const encoder = new VideoEncoder({
    output: (chunk) => chunks.push(chunk),
    error: (err) => ctx.write(2, `${err.message}\n`),
  });
  encoder.configure(config);
  const canvas = new OffscreenCanvas(64, 64);
  const g = canvas.getContext('2d');
  for (let i = 0; i < 3; i++) {
    g.fillStyle = `rgb(${i * 80}, 40, 200)`;
    g.fillRect(0, 0, 64, 64);
    const frame = new VideoFrame(canvas, { timestamp: i * 33_333 });
    encoder.encode(frame, { keyFrame: i === 0 });
    frame.close();
  }
  await encoder.flush();
  encoder.close();
  const bytes = chunks.reduce((n, c) => n + c.byteLength, 0);
  await ctx.write(
    1,
    `supported=${supported} chunks=${chunks.length} first=${chunks[0]?.type} bytes>0=${bytes > 0}\n`
  );
}

async function full(ctx) {
  const r = await ctx.write(1, 'x').then(
    () => 'ok',
    (err) => err.code
  );
  await ctx.write(2, `${r}\n`);
}

async function devices(ctx) {
  const zero = await ctx.read(0, 8);
  await ctx.write(1, `${zero.length} ${zero.every((b) => b === 0)}\n`);
}

function synccat(ctx) {
  for (;;) {
    const chunk = ctx.sync.read(0, 1 << 20);
    if (chunk.length === 0) return 0;
    ctx.sync.write(1, chunk);
  }
}

async function syncyes(ctx, [how]) {
  const line = new TextEncoder().encode('y\n'.repeat(4096));
  if (how === 'ignore') await ctx.signals.ignore('SIGPIPE');
  try {
    for (;;) ctx.sync.write(1, line);
  } catch (err) {
    ctx.sync.write(2, `${err.code}\n`);
    return 7;
  }
}

async function synctrap(ctx) {
  let caught = 0;
  await ctx.signals.on('SIGUSR1', (sig) => {
    caught = sig;
  });
  await ctx.write(1, 'ready\n');
  let line = '';
  for (let chunk = ctx.sync.read(0); chunk.length > 0; chunk = ctx.sync.read(0))
    line += text(chunk);
  ctx.sync.write(1, `caught ${caught} ${line}`);
}

async function syncexit(ctx) {
  await ctx.signals.on('SIGINT', () => ctx.exit(42));
  await ctx.write(1, 'ready\n');
  ctx.sync.read(0);
  return 0;
}

async function syncthrow(ctx) {
  await ctx.signals.on('SIGINT', () => {
    throw new Error('handler boom');
  });
  await ctx.write(1, 'ready\n');
  ctx.sync.read(0);
  return 0;
}

function syncerr(fn) {
  try {
    fn();
    return 'ok';
  } catch (err) {
    return err.code;
  }
}

function syncfiles(ctx, [dir]) {
  const { sync } = ctx;
  sync.fs.mkdir(dir);
  const f = sync.open(`${dir}/big.bin`, { read: true, write: true, create: true });
  const big = new Uint8Array(2 * 1024 * 1024 + 5).map((_, i) => i % 251);
  const wrote = f.write(0, big);
  const back = f.read(1024 * 1024 - 1, 1024 * 1024 + 3);
  const same = back.every((b, i) => b === (1024 * 1024 - 1 + i) % 251);
  f.truncate(3);
  f.sync();
  const size = f.size();
  f.close();
  const errors = [
    syncerr(() => f.size()),
    syncerr(() => sync.open(`${dir}/none`)),
    syncerr(() => sync.open(`${dir}/big.bin`, { create: true, exclusive: true })),
    syncerr(() => sync.open(dir)),
    syncerr(() => sync.read(0, -1)),
    syncerr(() => sync.fs.stat(`${dir}/none`)),
    syncerr(() => sync.open(`${dir}/no/such`, { write: true, create: true })),
  ];
  const log = sync.open(`${dir}/log`, { write: true, append: true, create: true });
  log.write(0, new TextEncoder().encode('ab'));
  log.write(0, new TextEncoder().encode('cd'));
  sync.close(log.fd);
  errors.push(syncerr(() => log.sync()));
  sync.fs.writeFile(`${dir}/one`, 'one');
  sync.fs.rename(`${dir}/one`, `${dir}/two`);
  sync.fs.symlink('two', `${dir}/link`);
  const listed = sync.fs.readdir(dir).sort().join(',');
  const linked = `${sync.fs.readlink(`${dir}/link`)} ${text(sync.fs.readFile(`${dir}/link`))}`;
  const kinds = `${sync.fs.lstat(`${dir}/link`).isSymbolicLink} ${sync.fs.stat(`${dir}/log`).size}`;
  sync.fs.unlink(`${dir}/link`);
  const gone = sync.fs.exists(`${dir}/link`);
  sync.fs.rm(`${dir}/two`);
  const head = text(sync.open(`${dir}/log`).read(0, 10));
  sync.write(
    1,
    `${wrote} ${same} ${size} ${errors.join(',')} ${listed} ${linked} ${kinds} ${gone} ${head}\n`
  );
}

function syncdev(ctx) {
  const zero = ctx.sync.read(0, 8);
  ctx.sync.write(2, 'gone');
  ctx.sync.write(1, `${zero.length} ${zero.every((b) => b === 0)}\n`);
}

async function readAll(readable) {
  let out = '';
  for await (const chunk of readable) out += text(chunk);
  return out;
}

async function httpserver(ctx, [port = '0', count = '1']) {
  const listener = await ctx.net.listen({ port: Number(port) });
  await ctx.write(1, `listening ${listener.port > 0}\n`);
  let served = 0;
  for await (const c of listener) {
    const reader = c.readable.getReader();
    let head = '';
    while (!head.includes('\r\n\r\n')) {
      const next = await reader.read();
      if (next.done) break;
      head += text(next.value);
    }
    const path = head.split(' ')[1];
    const body = `hello from js ${path} ${c.remote.host}\n`;
    const w = c.writable.getWriter();
    await w.write(
      new TextEncoder().encode(
        `HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`
      )
    );
    await w.close();
    await c.close();
    if (++served >= Number(count)) await listener.close();
  }
  await ctx.write(1, `served ${served}\n`);
}

async function echoserver(ctx, [port]) {
  const listener = await ctx.net.listen({ port: Number(port) });
  await ctx.write(1, 'ready\n');
  const c = await listener.accept();
  await c.readable.pipeTo(c.writable);
  await c.close();
  await listener.close();
}

async function netclient(ctx, [port, message = 'ping']) {
  const c = await ctx.net.connect({ host: 'localhost', port: Number(port) });
  const w = c.writable.getWriter();
  await w.write(new TextEncoder().encode(message));
  await w.close();
  const answer = await readAll(c.readable);
  await c.close();
  await ctx.write(1, `${answer} ${c.local.host} ${c.remote.port === Number(port)}\n`);
}

async function netmisc(ctx) {
  const out = [];
  const code = (p) =>
    p.then(
      () => 'ok',
      (err) => (err.name === 'AbortError' ? 'AbortError' : err.code)
    );
  const l = await ctx.net.listen();
  out.push(`ephemeral ${l.port >= 32768} ${l.host}`);
  out.push(`inuse ${await code(ctx.net.listen({ port: l.port }))}`);
  out.push(`badport ${await code(ctx.net.listen({ port: 70000 }))}`);
  out.push(`v6 ${await code(ctx.net.listen({ host: '::1' }))}`);
  const c = new AbortController();
  setTimeout(() => c.abort(), 50);
  out.push(`abort ${await code(l.accept({ signal: c.signal }))}`);
  const client = await ctx.net.connect({ host: '127.0.0.1', port: l.port });
  const server = await l.accept();
  out.push(`next ${server.remote.port === client.local.port}`);
  await server.close();
  const w = client.writable.getWriter();
  let broken = 'ok';
  for (let i = 0; i < 64 && broken === 'ok'; i++) {
    broken = await w.write(new Uint8Array(64 * 1024)).then(
      () => 'ok',
      (err) => err.code
    );
  }
  out.push(`reset ${broken}`);
  await client.close();
  const other = await ctx.net.connect({ host: '127.0.0.1', port: l.port });
  const peer = await l.accept();
  await other.readable.cancel();
  await other.writable.abort();
  out.push(`cancelled ${(await readAll(peer.readable)) === ''}`);
  await peer.close();
  const closing = (async () => {
    const seen = [];
    for await (const conn of l) seen.push(conn);
    return seen.length;
  })();
  await sleep(20);
  await l.close();
  out.push(`iterclosed ${await closing}`);
  out.push(`refused ${await code(ctx.net.connect({ host: '127.0.0.1', port: l.port }))}`);
  const pre = new AbortController();
  pre.abort();
  out.push(
    `preabort ${await code(ctx.net.connect({ host: '127.0.0.1', port: 9, signal: pre.signal }))}`
  );
  out.push(`noname ${await code(ctx.net.connect({ host: 'no.such.name.invalid', port: 80 }))}`);
  const local = await ctx.net.listen();
  const plain = await ctx.net.connect({ port: local.port });
  out.push(`defaulthost ${plain.remote.host}:${plain.remote.port === local.port}`);
  await plain.close();
  out.push(`v6 ${await code(ctx.net.connect({ host: '::1', port: local.port }))}`);
  await local.close();
  await ctx.write(1, `${out.join('\n')}\n`);
}

function wsErr(err) {
  if (err.name === 'AbortError') return 'AbortError';
  return `${err.name}:${err.cause?.code ?? err.code ?? err.message}`;
}

async function wsTry(out, label, fn) {
  try {
    out.push(`${label} ${await fn()}`);
  } catch (err) {
    out.push(`${label} ${wsErr(err)}`);
  }
}

async function wsclient(ctx, [base]) {
  const out = [];
  const enc = new TextEncoder();
  await wsTry(out, 'echo', async () => {
    const ws = await ctx.websocket(`${base}/echo`, { protocols: ['chat', 'other'] });
    const w = ws.writable.getWriter();
    const r = ws.readable.getReader();
    await w.write('hi');
    await w.write(enc.encode('\x01\x02'));
    const a = (await r.read()).value;
    const b = (await r.read()).value;
    ws.close({ code: 4000, reason: 'done' });
    const end = await r.read();
    const closed = await ws.closed;
    return `${ws.protocol} ${a} ${[...b].join(',')} ${end.done} ${closed.code} ${closed.reason} ${ws.url}`;
  });
  await wsTry(out, 'serverclose', async () => {
    const ws = await ctx.websocket(base.replace(/^ws/, 'http') + '/echo');
    const w = ws.writable.getWriter();
    await w.write('bye');
    let n = 0;
    for await (const _ of ws.readable) n++;
    const closed = await ws.closed;
    return `${n} ${closed.code} ${closed.reason} ${ws.protocol === ''}`;
  });
  await wsTry(out, 'writerclose', async () => {
    const ws = await ctx.websocket(`${base}/echo`);
    await ws.writable.getWriter().close();
    return `${(await ws.closed).code}`;
  });
  await wsTry(out, 'cancel', async () => {
    const ws = await ctx.websocket(`${base}/echo`);
    await ws.readable.cancel();
    return `${(await ws.closed).code}`;
  });
  await wsTry(out, 'reset', async () => {
    const ws = await ctx.websocket(`${base}/reset`);
    const read = await ws.readable
      .getReader()
      .read()
      .then(() => 'read', wsErr);
    return `${read} ${await ws.closed.then(() => 'closed', wsErr)}`;
  });
  await wsTry(out, 'sendfail', async () => {
    const ws = await ctx.websocket(`${base}/echo`);
    return ws.writable
      .getWriter()
      .write('boom')
      .then(() => 'sent', wsErr);
  });
  await wsTry(out, 'backpressure', async () => {
    const ws = await ctx.websocket(`${base}/slow`);
    await ws.writable.getWriter().write('x');
    return 'sent';
  });
  await wsTry(out, 'sendafterclose', async () => {
    const ws = await ctx.websocket(`${base}/echo`);
    const w = ws.writable.getWriter();
    await w.write('bye');
    await ws.closed;
    return w.write('late').then(() => 'sent', wsErr);
  });
  await wsTry(out, 'abortbackpressure', async () => {
    const c = new AbortController();
    const ws = await ctx.websocket(`${base}/full`, { signal: c.signal });
    const writing = ws.writable
      .getWriter()
      .write('x')
      .then(() => 'sent', wsErr);
    await sleep(30);
    c.abort();
    return writing;
  });
  await wsTry(out, 'drainthenwrite', async () => {
    const ws = await ctx.websocket(`${base}/echo`);
    const w = ws.writable.getWriter();
    await w.write('bye');
    for await (const _ of ws.readable) {
    }
    await ws.closed;
    await sleep(20);
    return w.write('late').then(() => 'sent', wsErr);
  });
  await wsTry(out, 'localclose', async () => {
    const ws = await ctx.websocket(`${base}/echo`);
    const w = ws.writable.getWriter();
    ws.close();
    return w.write('late').then(() => 'sent', wsErr);
  });
  await wsTry(out, 'closewhilefull', async () => {
    const ws = await ctx.websocket(`${base}/fullbye`);
    return ws.writable
      .getWriter()
      .write('x')
      .then(() => 'sent', wsErr);
  });
  await wsTry(out, 'abortwriter', async () => {
    const ws = await ctx.websocket(`${base}/full`);
    const w = ws.writable.getWriter();
    const writing = w.write('x').then(() => 'sent', wsErr);
    await sleep(30);
    const aborting = w.abort(new Error('stop writing'));
    return `${await writing} ${await aborting.then(() => 'aborted', wsErr)} ${(await ws.closed).code}`;
  });
  await wsTry(out, 'writerabort', async () => {
    const ws = await ctx.websocket(`${base}/echo`);
    await ws.writable.abort();
    return `${(await ws.closed).code}`;
  });
  await wsTry(out, 'refused', () => ctx.websocket(`${base}/refuse`));
  await wsTry(out, 'badproto', () => ctx.websocket(`${base}/badproto`, { protocols: 'chat' }));
  await wsTry(out, 'abortopen', () => {
    const c = new AbortController();
    setTimeout(() => c.abort(), 50);
    return ctx.websocket(`${base}/hang`, { signal: c.signal });
  });
  await wsTry(out, 'preabort', () =>
    ctx.websocket(`${base}/echo`, { signal: AbortSignal.abort() })
  );
  await wsTry(out, 'abortlater', async () => {
    const c = new AbortController();
    const ws = await ctx.websocket(`${base}/echo`, { signal: c.signal });
    const reading = ws.readable
      .getReader()
      .read()
      .then(() => 'read', wsErr);
    c.abort();
    const closed = await ws.closed.then(() => 'closed', wsErr);
    const sent = await ws.writable
      .getWriter()
      .write('x')
      .then(() => 'sent', wsErr);
    return `${await reading} ${closed} ${sent}`;
  });
  await wsTry(out, 'badurl', () => ctx.websocket('ftp://x/y'));
  await wsTry(out, 'longreason', async () => {
    const ws = await ctx.websocket(`${base}/echo`);
    try {
      ws.close({ reason: 'é'.repeat(62) });
    } finally {
      ws.close({ reason: 'é'.repeat(61) });
    }
  });
  await wsTry(out, 'badcode', async () => {
    const ws = await ctx.websocket(`${base}/echo`);
    try {
      ws.close({ code: 1001 });
    } finally {
      ws.close();
    }
  });
  await ctx.write(1, `${out.join('\n')}\n`);
}

async function wsone(ctx, [url]) {
  const out = [];
  await wsTry(out, 'one', async () => (await ctx.websocket(url)).protocol);
  await ctx.write(1, `${out.join('\n')}\n`);
}

function fetchErr(err) {
  return `${err.name}:${err.cause?.code ?? err.message}`;
}

async function fetchTry(out, label, fn) {
  try {
    out.push(`${label} ${await fn()}`);
  } catch (err) {
    out.push(`${label} ${fetchErr(err)}`);
  }
}

async function fetches(ctx, [base]) {
  const out = [];
  const f = (path, init) => ctx.fetch(`${base}${path}`, init);
  const post = {
    method: 'POST',
    body: 'abc',
    headers: { authorization: 'a', 'content-type': 't' },
  };
  await fetchTry(out, 'get', async () => {
    const r = await f('/hello');
    return `${r.status} ${r.headers.get('x-test')} ${await r.text()} ${r.url === `${base}/hello`} ${r.redirected}`;
  });
  await fetchTry(out, 'post', async () => (await f('/echo', post)).text());
  await fetchTry(out, 'stream', async () => {
    const body = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode('st'));
        c.enqueue(new TextEncoder().encode('ream'));
        c.close();
      },
    });
    return (await f('/echo', { method: 'PUT', body, duplex: 'half' })).text();
  });
  await fetchTry(out, '303', async () => {
    const r = await f('/to/303/echo', post);
    return `${r.redirected} ${r.url === `${base}/echo`} ${await r.text()}`;
  });
  await fetchTry(out, '302', async () => (await f('/to/302/echo', post)).text());
  await fetchTry(out, '307', async () => (await f('/to/307/echo', post)).text());
  await fetchTry(out, 'xorigin', async () =>
    (
      await f('/away', {
        ...post,
        headers: { ...post.headers, cookie: 'c=1', 'proxy-authorization': 'p' },
      })
    ).text()
  );
  await fetchTry(out, 'fragment', async () => {
    const r = await f('/where#secret');
    return `${await r.text()} ${r.url}`;
  });
  await fetchTry(out, 'manual', async () => {
    const r = await f('/to/302/echo', { redirect: 'manual' });
    return `${r.status} ${r.headers.get('location')}`;
  });
  await fetchTry(out, 'error', () => f('/to/302/echo', { redirect: 'error' }));
  await fetchTry(out, 'loop', () => f('/loop'));
  await fetchTry(out, 'ftp', () => f('/ftp'));
  await fetchTry(out, 'teapot', async () => {
    const r = await f('/teapot');
    return `${r.status} ${await r.text()}`;
  });
  await fetchTry(out, 'down', () => f('/down'));
  await fetchTry(out, 'big', async () => {
    const r = await f('/echo#frag', { method: 'POST', body: 'x'.repeat(2000) });
    const copy = r.clone();
    return `${r.status} ${await r.text()} ${r.url === `${base}/echo`} ${copy.url === r.url}`;
  });
  await fetchTry(out, 'head', async () => {
    const r = await f('/hello', { method: 'HEAD' });
    return `${r.status} ${r.body === null}`;
  });
  await fetchTry(out, 'nocontent', async () => `${(await f('/204')).body === null}`);
  await fetchTry(out, 'info', () => f('/101'));
  await fetchTry(out, 'abort', () => {
    const c = new AbortController();
    setTimeout(() => c.abort(), 50);
    return f('/hang', { signal: c.signal });
  });
  await fetchTry(out, 'preaborted', () => f('/hello', { signal: AbortSignal.abort() }));
  await fetchTry(out, 'abortbody', async () => {
    const c = new AbortController();
    const reader = (await f('/forever', { signal: c.signal })).body.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    c.abort();
    return `${first} ${await reader.read().then(() => 'read', fetchErr)}`;
  });
  await fetchTry(out, 'cancel', async () => {
    const reader = (await f('/forever')).body.getReader();
    await reader.read();
    await reader.cancel();
    return 'cancelled';
  });
  await fetchTry(out, 'slowbody', () => {
    const c = new AbortController();
    setTimeout(() => c.abort(), 50);
    const body = new ReadableStream({ pull: () => new Promise(() => {}) });
    return f('/echo', { method: 'POST', body, duplex: 'half', signal: c.signal });
  });
  await fetchTry(out, 'brokenupload', () => {
    const body = new ReadableStream({
      pull(c) {
        c.error(new Error('upload broke'));
      },
    });
    return f('/echo', { method: 'POST', body, duplex: 'half' }).then(
      () => 'ok',
      (err) => `${err.name} ${err.message} ${err.cause?.message}`
    );
  });
  await fetchTry(out, 'chunks', async () => {
    const body = new ReadableStream({
      start(c) {
        c.enqueue('ab');
        c.enqueue(new Uint16Array([0x1234]));
        c.enqueue(new Uint8Array([0x41, 0x42]).buffer);
        c.close();
      },
    });
    return (await f('/hex', { method: 'PUT', body, duplex: 'half' })).text();
  });
  await fetchTry(out, 'badchunk', () => {
    const body = new ReadableStream({
      start(c) {
        c.enqueue(42);
        c.close();
      },
    });
    return f('/hex', { method: 'PUT', body, duplex: 'half' }).then(
      () => 'ok',
      (err) => `${err.name} ${err.message} ${err.cause?.message}`
    );
  });
  await fetchTry(out, 'bigstuck', async () => {
    const body = new ReadableStream({
      start(c) {
        c.enqueue(new Uint8Array(2000));
      },
      cancel: () => new Promise(() => {}),
    });
    return (await f('/hex', { method: 'PUT', body, duplex: 'half' })).status;
  });
  await fetchTry(out, 'abortearly', () => {
    const body = new ReadableStream({ pull: () => new Promise(() => {}) });
    const c = new AbortController();
    const fetching = f('/echo', { method: 'POST', body, duplex: 'half', signal: c.signal });
    c.abort();
    return fetching;
  });
  await fetchTry(out, 'idleabort', async () => {
    const c = new AbortController();
    const r = await f('/idle', { signal: c.signal });
    c.abort();
    const read = await r.text().then(() => 'read', fetchErr);
    await sleep(20);
    return `${read} ${await (await f('/idlecount')).text()}`;
  });
  await fetchTry(out, 'followed', async () => {
    const r = await f('/followed');
    const copy = r.clone();
    return `${r.redirected} ${r.url} ${copy.redirected} ${copy.url === r.url}`;
  });
  await fetchTry(out, 'abortredirect', async () => {
    const c = new AbortController();
    setTimeout(() => c.abort(), 30);
    const result = await f('/slowredirect', { signal: c.signal }).then(() => 'ok', fetchErr);
    return `${result} ${await (await f('/targethits')).text()}`;
  });
  await fetchTry(out, 'gzip', async () => (await f('/gzip')).text());
  await fetchTry(out, 'brokenbody', async () => (await f('/broken')).text());
  await ctx.write(1, `${out.join('\n')}\n`);
}

async function schemes(ctx, [base]) {
  const out = [];
  const show = async (r) => `${r.status} ${r.headers.get('content-type')} ${await r.text()}`;
  await fetchTry(out, 'plain', async () => show(await ctx.fetch('data:,Hello%2C%20World%21')));
  await fetchTry(out, 'base64', async () =>
    show(await ctx.fetch('data:text/plain ; base64,SGVsbG8=#frag'))
  );
  await fetchTry(out, 'charset', async () => {
    const r = await ctx.fetch('data:;charset=utf-8,%C3%A9');
    return `${await show(r)} ${r.url}`;
  });
  await fetchTry(out, 'badtype', async () => show(await ctx.fetch('data:nonsense,x')));
  await fetchTry(out, 'badbase64', () => ctx.fetch('data:;base64,%%%'));
  await fetchTry(out, 'nocomma', () => ctx.fetch('data:abc'));
  await fetchTry(out, 'post', async () =>
    show(await ctx.fetch('data:,x', { method: 'POST', body: 'y' }))
  );
  await fetchTry(out, 'big', async () => {
    const bytes = new Uint8Array(3 * 1024 * 1024).map((_, i) => (i * 7) % 251);
    let text = '';
    for (let at = 0; at < bytes.length; at += 0x8000)
      text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
    const url = `data:application/octet-stream;base64,${btoa(text)}`;
    const got = new Uint8Array(await (await ctx.fetch(url)).arrayBuffer());
    const hex = async (b) =>
      [...new Uint8Array(await crypto.subtle.digest('SHA-256', b))]
        .map((x) => x.toString(16).padStart(2, '0'))
        .join('');
    return `${url.length >= 4 * 1024 * 1024} ${got.length} ${(await hex(got)) === (await hex(bytes))}`;
  });
  await fetchTry(out, 'ftp', () => ctx.fetch('ftp://example.com/x'));
  await fetchTry(out, 'file', () => ctx.fetch('file:///etc/hosts'));
  if (base) await fetchTry(out, 'todata', () => ctx.fetch(`${base}/todata`));
  await ctx.write(1, `${out.join('\n')}\n`);
}

async function fetchone(ctx, [url, redirect = 'follow', upload]) {
  const out = [];
  const endless = {
    method: 'POST',
    duplex: 'half',
    body: new ReadableStream({ pull: () => new Promise(() => {}) }),
  };
  await fetchTry(out, 'one', async () => {
    const r = await ctx.fetch(url, { redirect, ...(upload === 'endless' ? endless : {}) });
    return `${r.status} ${(await r.text()).length > 0}`;
  });
  await ctx.write(1, `${out.join('\n')}\n`);
}

async function rawkeys(ctx) {
  await ctx.tty.setRaw(0, true);
  const raw = await ctx.tty.getAttr(0);
  await ctx.write(1, `raw ${(raw.c_lflag & 0o12) === 0}\n`);
  const keys = [];
  for (;;) {
    const bytes = await ctx.read(0, 1);
    keys.push(...bytes);
    if (bytes.length === 0 || bytes.includes(0x71)) break;
  }
  await ctx.tty.setRaw(0, false);
  await ctx.tty.setRaw(0, false);
  const back = await ctx.tty.getAttr(0);
  await ctx.write(
    1,
    `keys ${keys.map((k) => k.toString(16)).join(',')} cooked ${(back.c_lflag & 0o12) === 0o12}\n`
  );
}

async function rawtwice(ctx) {
  await ctx.tty.setRaw(0, true);
  await ctx.tty.setRaw(1, true);
  throw new Error('twice');
}

async function rawpair(ctx) {
  const cooked = async () => ((await ctx.tty.getAttr(0)).c_lflag & 0o12) === 0o12;
  await ctx.tty.setRaw(0, true);
  await ctx.tty.setRaw(1, true);
  await ctx.tty.setRaw(1, false);
  const one = await cooked();
  await ctx.tty.setRaw(0, true);
  await ctx.tty.setRaw(1, true);
  await ctx.tty.setRaw(0, false);
  await ctx.tty.setRaw(1, false);
  await ctx.write(1, `pair ${one} ${await cooked()}\n`);
}

async function rawpipe(ctx) {
  const code = await ctx.tty.setRaw(0, true).catch((err) => err.code);
  await ctx.write(1, `rawpipe ${code}\n`);
}

async function rawclosed(ctx, [which = 'one']) {
  await ctx.tty.setRaw(1, true);
  await ctx.close(1);
  if (which === 'all') {
    await ctx.close(0);
    await ctx.close(2);
  }
  throw new Error('closed');
}

async function rawthrow(ctx) {
  await ctx.tty.setRaw(0, true);
  throw new Error('boom');
}

async function ttyinfo(ctx, [fd = '0']) {
  const n = Number(fd);
  const out = [];
  const attempt = async (fn) => {
    try {
      out.push(await fn());
    } catch (err) {
      out.push(err.code);
    }
  };
  await attempt(async () => {
    const t = await ctx.tty.getAttr(n);
    return `icanon ${(t.c_lflag & 2) !== 0} echo ${(t.c_lflag & 8) !== 0}`;
  });
  await attempt(async () => {
    const size = await ctx.tty.size(n);
    return `${size.columns}x${size.rows}`;
  });
  await attempt(async () => `fg ${(await ctx.tty.foreground(n)) > 0}`);
  await ctx.write(1, `${out.join(' ')}\n`);
}

async function winch(ctx) {
  let seen = 0;
  await ctx.signals.on('SIGWINCH', async () => {
    const size = await ctx.tty.size(1);
    await ctx.write(1, `winch ${size.columns}x${size.rows}\n`);
    seen++;
  });
  await ctx.write(1, 'ready\n');
  while (seen === 0) await sleep(5);
}

async function ttyroundtrip(ctx) {
  const before = await ctx.tty.getAttr(0);
  await ctx.tty.setAttr(0, { ...before, c_lflag: before.c_lflag & ~0o10 });
  const noecho = await ctx.tty.getAttr(0);
  await ctx.tty.setAttr(0, before);
  const pgrp = await ctx.tty.foreground(0);
  await ctx.tty.setForeground(0, pgrp);
  await ctx.write(
    1,
    `noecho ${(noecho.c_lflag & 0o10) === 0} fg ${pgrp === (await ctx.tty.foreground(0))}\n`
  );
}

function crc(bytes, start = 0) {
  let h = start;
  for (let i = 0; i < bytes.length; i += 4096) h = (Math.imul(h, 31) + bytes[i]) | 0;
  return h;
}

async function readintowindows(ctx, [path]) {
  const { sync } = ctx;
  const MIB = 1 << 20;
  const size = 3 * MIB + 123;
  const byte = (i) => (i * 31 + (i >> 16)) & 0xff;
  const w = sync.open(path, { write: true, create: true, truncate: true });
  w.write(
    0,
    new Uint8Array(size).map((_, i) => byte(i))
  );
  const f = sync.open(path, { read: true });
  const out = [];
  for (const [at, len] of [
    [0, 2 * MIB + 7],
    [MIB - 5, MIB + 10],
    [MIB - 1, 2 * MIB],
    [size - 1000, 4096],
    [size + 10, 16],
  ]) {
    const buf = new Uint8Array(len + 8).fill(0xee);
    const n = f.readInto(at, buf, 4, len);
    let same =
      buf.slice(0, 4).every((b) => b === 0xee) && buf.slice(4 + n).every((b) => b === 0xee);
    for (let i = 0; i < n && same; i++) same = buf[4 + i] === byte(at + i);
    out.push(`${at}+${len}: ${n} ${same ? 'same' : 'DIFFERENT'}`);
  }
  const patch = new Uint8Array(MIB).fill(0x5a);
  w.write(MIB - 100, patch);
  const buf = new Uint8Array(2 * MIB);
  const n = f.readInto(MIB - 200, buf);
  const fresh =
    buf.subarray(100, 100 + MIB).every((b) => b === 0x5a) && buf[99] === byte(MIB - 101);
  out.push(`after write: ${n} ${fresh ? 'fresh' : 'STALE'}`);
  w.close();
  f.close();
  await ctx.write(1, `${out.join('\n')}\n`);
}

async function preadbench(ctx, [path]) {
  const sync = ctx.sync;
  const f = sync.open(path, { read: true });
  const size = f.size();
  const out = [];
  let want;
  for (const chunk of [65536, 1 << 20, 16 << 20]) {
    const buf = new Uint8Array(chunk);
    let sum = 0;
    const start = performance.now();
    for (let at = 0; at < size; at += chunk) {
      if (!f.readInto) break;
      const n = f.readInto(at, buf, 0, Math.min(chunk, size - at));
      sum = crc(buf.subarray(0, n), sum);
    }
    const took = (performance.now() - start) / 1000;
    want ??= sum;
    out.push(
      `readInto ${chunk} ${(size / took / 1e6).toFixed(0)} MB/s ${sum === want ? 'same' : 'DIFFERENT'}`
    );
  }
  for (const chunk of [65536, 1 << 20, 16 << 20]) {
    const start = performance.now();
    let sum = 0;
    for (let at = 0; at < size; at += chunk) sum = crc(f.read(at, chunk), sum);
    const took = (performance.now() - start) / 1000;
    out.push(
      `read ${chunk} ${(size / took / 1e6).toFixed(0)} MB/s ${sum === want ? 'same' : 'DIFFERENT'}`
    );
  }
  const tail = new Uint8Array(8).fill(7);
  out.push(`tail ${f.readInto(size - 3, tail, 2, 6)} ${tail.join(',')}`);
  let bad = 'none';
  try {
    f.readInto(0, new Uint8Array(4), 2, 4);
  } catch (err) {
    bad = err.code;
  }
  out.push(`small buffer ${bad}`);
  const af = await ctx.open(path, { read: true });
  const abuf = new Uint8Array(size);
  out.push(
    `async readInto ${await af.readInto(0, abuf)} ${crc(abuf) === want ? 'same' : 'DIFFERENT'}`
  );
  await af.close();
  f.close();
  await ctx.write(1, `${out.join('\n')}\n`);
}

async function readintoall(ctx, [dir]) {
  const out = [];
  const buf = new Uint8Array(8).fill(7);
  const zero = await ctx.open('/dev/zero', { read: true });
  out.push(`dev ${await zero.readInto(0, buf, 2, 4)} ${buf.join('')}`);
  await zero.close();
  const szero = ctx.sync.open('/dev/zero', { read: true });
  buf.fill(7);
  out.push(`sync dev ${szero.readInto(0, buf, 6)} ${buf.join('')}`);
  szero.close();
  const proc = await ctx.open('/proc/self/stat', { read: true });
  const pbuf = new Uint8Array(4);
  out.push(`proc ${await proc.readInto(0, pbuf)} ${pbuf.every((b) => b > 0)}`);
  await proc.close();
  const sproc = ctx.sync.open('/proc/self/stat', { read: true });
  out.push(`sync proc ${sproc.readInto(0, pbuf, 1, 2)}`);
  let bad = 'none';
  try {
    sproc.readInto(0, pbuf, 3, 4);
  } catch (err) {
    bad = err.code;
  }
  out.push(`sync proc small ${bad}`);
  sproc.close();
  const fifo = await ctx.open(`${dir}/p`, { read: true, write: true });
  await fifo.write(0, new TextEncoder().encode('abc'));
  const fbuf = new Uint8Array(6).fill(46);
  out.push(`fifo ${await fifo.readInto(0, fbuf, 1)} ${new TextDecoder().decode(fbuf)}`);
  let seek = 'none';
  try {
    await fifo.readInto(5, fbuf);
  } catch (err) {
    seek = err.code;
  }
  out.push(`fifo seek ${seek}`);
  await fifo.close();
  await ctx.write(1, `${out.join('\n')}\n`);
}

async function holdrename(ctx, [dir]) {
  const file = ctx.sync.open(`${dir}/f`, { read: true, write: true });
  await ctx.fs.writeFile(`${dir}/opened`, '');
  while (!(await ctx.fs.exists(`${dir}/go1`))) await sleep(10);
  await ctx.fs.rename(`${dir}/f`, `${dir}/g`);
  await ctx.fs.writeFile(`${dir}/renamed`, '');
  while (!(await ctx.fs.exists(`${dir}/go2`))) await sleep(10);
  let out;
  try {
    out = new TextDecoder().decode(file.read(0, 16)).trim();
  } catch (err) {
    out = `error ${err.code}`;
  }
  file.close();
  await ctx.write(1, `${out}\n`);
}

const modes = {
  preadbench,
  readintowindows,
  holdrename,
  readintoall,
  rawkeys,
  rawclosed,
  rawpair,
  rawpipe,
  rawthrow,
  rawtwice,
  ttyinfo,
  winch,
  ttyroundtrip,
  schemes,
  httpserver,
  echoserver,
  netclient,
  netmisc,
  wsclient,
  wsone,
  fetches,
  fetchone,
  stdiochecks,
  ab,
  readsteal,
  readcancel,
  waitcount,
  syncfs: async (ctx, [how, path, data]) => {
    try {
      if (how === 'read')
        await ctx.write(1, `read ${new TextDecoder().decode(ctx.sync.fs.readFile(path))}`);
      else {
        ctx.sync.fs.writeFile(path, data);
        await ctx.write(1, 'wrote\n');
      }
    } catch (err) {
      await ctx.write(1, `${how} ${err.code}\n`);
    }
  },
  echo: async (ctx, args) => {
    await ctx.write(
      1,
      `${ctx.argv.join('|')}\n${ctx.cwd}\n${ctx.env.JSTEST_PACKAGE ?? ''}\n${ctx.pid > 0}\n${ctx.resolve('../x/./y')}\n${args.length}\n`
    );
  },
  cat,
  count,
  readycount,
  yes,
  trap,
  blocked,
  files,
  fsops,
  fds,
  coherent,
  append,
  exclusive,
  peerwrite,
  fsyncfiles,
  heldread,
  rewrites,
  peerwatch,
  lock,
  nodir,
  spawning,
  spawnabort,
  numfd,
  alias,
  aliasrm,
  opens,
  selfloop,
  unawaited,
  pid,
  ticker,
  nap,
  badmax,
  queued,
  resetpipe,
  strayw,
  ctxclose,
  badpos,
  closed,
  badtrunc,
  dangling,
  synccat,
  syncyes,
  synctrap,
  syncfiles,
  syncdev,
  syncexit,
  syncthrow,
  globals,
  devices,
  full,
  encode,
  status: async (_ctx, [n]) => Number(n),
  exit: (ctx, [n]) => ctx.exit(Number(n)),
  throw: (_ctx, [m]) => {
    throw new Error(m);
  },
  wait: async (ctx) => {
    await ctx.write(1, 'ready\n');
    await new Promise(() => {});
  },
  stray: async () => {
    setTimeout(() => {
      throw new Error('late');
    }, 1);
    await new Promise(() => {});
  },
  ignore: async (ctx) => {
    await ctx.signals.ignore('SIGPIPE');
    try {
      await yes(ctx);
    } catch (err) {
      await ctx.write(2, `${err.code}\n`);
      return 7;
    }
  },
  badsig: async (ctx) => {
    const out = [];
    for (const s of ['SIGBOGUS', 0, 'SIGKILL']) {
      out.push(
        await ctx.signals
          .on(s, () => {})
          .then(
            () => 'ok',
            (err) => err.code
          )
      );
    }
    await ctx.signals.on(10, () => {});
    await ctx.signals.reset('SIGUSR1');
    await ctx.write(1, `${out.join(',')}\n`);
  },
};

export default async function main(ctx) {
  const [, mode, ...args] = ctx.argv;
  const run = modes[mode];
  if (!run) {
    await ctx.write(2, `usage: jstest <${Object.keys(modes).join('|')}>\n`);
    return 2;
  }
  return run(ctx, args);
}
