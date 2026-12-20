const COUNTERS = [
  'slicc_fs_calls',
  'slicc_opfs_calls',
  'slicc_opfs_ops',
  'slicc_meta_transactions',
];
const EINVAL = 28;

function noise(seed, size) {
  const out = new Uint8Array(size);
  let x = Math.imul(seed + 1, 2654435761) >>> 0 || 1;
  for (let i = 0; i < size; i++) {
    x = (x ^ (x << 13)) >>> 0;
    x = (x ^ (x >>> 17)) >>> 0;
    x = (x ^ (x << 5)) >>> 0;
    out[i] = x & 255;
  }
  return out;
}

export function createImports(ctx) {
  const decode = (bytes) => new TextDecoder().decode(bytes);
  const encode = (text) => new TextEncoder().encode(text);
  const text = (ptr, len) => decode(new Uint8Array(ctx.memory().buffer, ptr, len).slice());
  const clock = () => performance.timeOrigin + performance.now();
  const counters = () =>
    COUNTERS.flatMap((name) =>
      decode(ctx.fs.readFile(`/proc/sys/kernel/${name}`))
        .trim()
        .split(/\s+/)
        .map(Number)
    );
  const steps = {
    setup: (from, to, i, mode, size) => ctx.fs.writeFile(`${from}/s${i}`, noise(i, size)),
    copy: (from, to, i, mode) =>
      ctx.fs.copyFile(`${from}/s${i}`, `${to}/f${i}`, { mode, excl: true }),
    symlink: (from, to, i) => ctx.fs.symlink(`${from}/s${i}`, `${to}/f${i}`),
    again: (from, to, i, mode) => {
      try {
        ctx.fs.copyFile(`${from}/s${i}`, `${to}/f${i}`, { mode, excl: true });
        return 0;
      } catch (err) {
        return ctx.errno(err);
      }
    },
  };
  return {
    copy_host: {
      copy(src, srcLen, dst, dstLen, mode) {
        const from = text(src, srcLen);
        const to = text(dst, dstLen);
        const kind = ctx.env.BENCH_KIND;
        const out = ctx.env.BENCH_OUT;
        const first = Number(ctx.env.BENCH_FIRST);
        const n = Number(ctx.env.BENCH_N);
        const size = Number(ctx.env.BENCH_SIZE);
        const step = Object.hasOwn(steps, kind) ? steps[kind] : undefined;
        if (!step || !out || !Number.isInteger(first) || !Number.isInteger(n)) return EINVAL;
        try {
          const before = counters();
          const ready = counters();
          const times = [];
          const results = [];
          const start = clock();
          for (let i = first; i < first + n; i++) {
            const t0 = performance.now();
            results.push(step(from, to, i, mode, size));
            times.push(performance.now() - t0);
          }
          const end = clock();
          const done = counters();
          if (kind === 'again') ctx.fs.writeFile(`${to}/f${first}`, encode(ctx.env.BENCH_WRITE));
          const kernel = done.map((value, k) => value - 2 * ready[k] + before[k]);
          const report = { kind, first, n, start, end, times, kernel };
          if (kind === 'again') report.results = results;
          ctx.fs.writeFile(out, encode(JSON.stringify(report)));
          return 0;
        } catch (err) {
          return ctx.errno(err);
        }
      },
    },
  };
}
