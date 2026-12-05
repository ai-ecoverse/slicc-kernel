import { writeFile } from 'node:fs/promises';

export const settled = (run) =>
  Promise.resolve()
    .then(run)
    .then(
      (value) => ({ value }),
      (error) => ({ error: `${error?.name ?? 'Error'}: ${error?.message ?? error}` })
    );

export function split(stderr) {
  const lines = String(stderr ?? '').split('\n');
  const line = lines.find((l) => l.startsWith('diag '));
  const rest = lines.filter((l) => l !== line && l !== '').join('\n');
  if (!line) return { rest, diag: { error: 'no diag line' } };
  try {
    return { rest, diag: { value: JSON.parse(line.slice(5)) } };
  } catch (error) {
    return { rest, diag: { error: `${error.name}: ${error.message}` } };
  }
}

export const dumped = (tab, role) =>
  settled(() =>
    tab.evaluate(
      (r) =>
        new Promise((resolve) => {
          const channel = new BroadcastChannel('move-diag');
          const seq = Math.random();
          const timer = setTimeout(() => {
            channel.close();
            resolve({ unanswered: r });
          }, 10000);
          channel.onmessage = ({ data }) => {
            if (data?.seq !== seq) return;
            clearTimeout(timer);
            channel.close();
            resolve(data);
          };
          channel.postMessage({ dump: r, seq });
        }),
      role
    )
  );

export const backed = (tab, path) =>
  settled(() =>
    tab.evaluate(async (p) => {
      try {
        const text = await window.opfs.read(p);
        return text === null ? { present: true, unreadable: true } : { present: true, text };
      } catch (error) {
        if (error?.name === 'NotFoundError') return { present: false };
        return { present: 'unknown', error: `${error?.name}: ${error?.message}` };
      }
    }, path)
  );

export const listed = (tab, path) =>
  settled(() =>
    tab.evaluate(async (p) => {
      try {
        return { present: true, names: await window.opfs.list(p) };
      } catch (error) {
        if (error?.name === 'NotFoundError') return { present: false };
        return { present: 'unknown', error: `${error?.name}: ${error?.message}` };
      }
    }, path)
  );

export const LABELS = {
  clocks:
    'writer and mover: performance.timeOrigin + performance.now() in each kernel worker, epoch ms; guest: time.time() (Date.now in the process worker) and time.monotonic() for durations; page: Date.now in the test process. Offsets between realms are not measured except by the ready bracket and the posted-to-heard lags',
  heard:
    'begun and took bracket the BroadcastChannel handler in the writer kernel worker; that the rename is applied inside it is from reading the source, not instrumented',
  posted:
    'the mover kernel worker posting the metadata move, which the source does after the IndexedDB transaction completes; move is the OPFS move() promise settling, begun its call',
  req: 'a WASI/WASIX process request as the kernel worker receives it, with the path the process sent; the kernel reply and its errno are not observable here',
  backend:
    'OPFS rejections and access-handle throws in the writer kernel worker, by file name; they are not guest replies',
  guest:
    'errno, op and durations as Python saw them; fd and names were read after the failure returned',
  stale:
    'heard begun minus the end of the paired move(); moves and posts are paired by order, only when their counts match',
};

const stats = (list) => {
  if (list.length === 0) return { n: 0 };
  const sorted = [...list].sort((a, b) => a - b);
  const at = (q) => Math.round(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]);
  return { n: list.length, min: at(0), median: at(0.5), p90: at(0.9), max: at(1) };
};

const BACKEND = new Set([
  'lookup',
  'sah-open',
  'sah-write',
  'sah-flush',
  'sah-truncate',
  'getFile',
  'createWritable',
  'warn',
]);

function relative(events, zero, role) {
  return events.map((e) => [Math.round(e[0] - zero), role, ...e.slice(1)]);
}

export function summary({ guest, writer, mover, page, n }) {
  const g = guest?.value ?? {};
  const w = writer?.value ?? {};
  const m = mover?.value ?? {};
  const we = Array.isArray(w.events) ? w.events : [];
  const me = Array.isArray(m.events) ? m.events : [];
  const of = (events, kind) => events.filter((e) => e[1] === kind);
  const key = (e) => `${e[3]}>${e[4]}>${e[5]}`;
  const posted = of(me, 'posted-moved');
  const heard = of(we, 'heard-moved');
  const heardAt = new Map(heard.map((e) => [key(e), e]));
  const lags = posted.map((e) => heardAt.get(key(e))).map((h, k) => h && h[6] - posted[k][0]);
  const moves = of(me, 'move');
  const ok = moves.filter((e) => e[4] === 'ok');
  const paired = ok.length === posted.length;
  const stale = paired
    ? ok
        .map((e, k) => {
          const h = heardAt.get(key(posted[k]));
          return h
            ? [Math.round(h[6] - e[0]), k + 1, e[2], e[3], Math.round(e[0] - page.began)]
            : null;
        })
        .filter(Boolean)
    : [];
  const renames = of(me, 'req').filter((e) => e[2] === 'rename');
  const ready = we.find((e) => e[1] === 'req-first' && String(e[3]).endsWith('/rc/ready'));
  const bracket =
    ready && Array.isArray(g.ready)
      ? {
          before: Math.round(g.ready[0] * 1000 - ready[0]),
          after: Math.round(g.ready[1] * 1000 - ready[0]),
        }
      : 'unmatched';
  const fail = g.first?.[0];
  const start = fail ? (fail.wall - fail.took) * 1000 : undefined;
  const around = fail
    ? [...relative(we, start, 'writer'), ...relative(me, start, 'mover')]
        .filter((e) => e[0] >= -3000 && e[0] <= fail.took * 1000 + 1000)
        .sort((a, b) => a[0] - b[0])
        .slice(0, 200)
    : [];
  const backend = we.filter((e) => BACKEND.has(e[1]) && e[0] >= page.began);
  const zero = start ?? backend[0]?.[0] ?? page.began;
  const shots = Array.isArray(w.snapshots)
    ? w.snapshots.map((shot) => ({
        at: Math.round(shot.at - zero),
        kind: shot.kind,
        name: shot.name,
        before: relative(shot.before, zero, 'req'),
        after: relative(shot.after, zero, 'req'),
      }))
    : w.snapshots;
  return {
    labels: LABELS,
    roles: {
      writer: w.role ?? writer,
      mover: m.role ?? mover,
      urls: [w.url, m.url],
    },
    clocks: {
      page,
      writer: { timeOrigin: w.timeOrigin, installed: w.installed, dumped: w.dumped },
      mover: { timeOrigin: m.timeOrigin, installed: m.installed, dumped: m.dumped },
      surround: {
        writer: [w.installed < page.began, w.dumped > page.ended],
        mover: [m.installed < page.began, m.dumped > page.ended],
        renames: renames.length
          ? [Math.round(renames[0][0] - page.began), Math.round(page.ended - renames.at(-1)[0])]
          : 'none',
      },
      readyBracket: bracket,
      postedToHeard: stats(lags.filter((x) => typeof x === 'number')),
    },
    guest: {
      n,
      reason: g.reason,
      clock: g.clock,
      first: g.first,
      most: g.most,
      slow: Array.isArray(g.slow)
        ? { n: g.slow.length, top: [...g.slow].sort((a, b) => b[2] - a[2]).slice(0, 12) }
        : g.slow,
      final: g.final,
      error: guest?.error,
    },
    mover: {
      renameRequests: renames.length,
      moves: moves.length,
      notOk: moves.filter((e) => e[4] !== 'ok').map((e) => e.slice(2)),
      posted: posted.length,
      dropped: m.dropped,
      counts: m.counts,
    },
    writer: {
      heard: heard.length,
      heardTook: stats(heard.map((e) => e[7])),
      backend: relative(backend.slice(0, 24), zero, 'writer'),
      snapshots: shots,
      dropped: w.dropped,
      armed: w.armed,
      counts: w.counts,
    },
    stale: {
      paired,
      lag: stats(stale.map((e) => e[0])),
      worst: [...stale].sort((a, b) => b[0] - a[0]).slice(0, 6),
    },
    zero:
      start === undefined ? 'first backend event or page.began' : 'start of the failing guest call',
    around,
  };
}

export async function observed(page, other, { diag, began, ended, n }) {
  const writer = await dumped(page, 'writer');
  const mover = await dumped(other, 'mover');
  const backing = {
    f: await backed(page, 'root/rc/f'),
    g: await backed(page, 'root/rc/g'),
    names: await listed(page, 'root/rc'),
  };
  const agent = await settled(() => page.evaluate(() => navigator.userAgent));
  const record = { guest: diag, writer, mover, page: { began, ended }, backing, agent };
  const saved = await settled(() =>
    writeFile(new URL('move-diag-2534.json', page.dir), JSON.stringify(record))
  );
  const brief = await settled(() => summary({ ...record, n }));
  console.log(
    `move diag: ${JSON.stringify({ saved, backing, agent, ...(brief.value ?? { summary: brief }) })}`
  );
}
