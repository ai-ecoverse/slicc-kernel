import { writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

export const probeWorker = (role, key, dir) =>
  '/rename/probe-worker.js?' + new URLSearchParams({ role, key, dir });

export const cutWorker = (role, key, dir, cut = 0) =>
  '/rename/probe-cut-worker.js?' + new URLSearchParams({ role, key, dir, cut: String(cut) });

export function listen(tab, key) {
  return tab.evaluate((k) => {
    const events = [],
      channel = new BroadcastChannel('survivor-probes:' + k);
    channel.onmessage = ({ data }) => events.push(data);
    const ask = new BroadcastChannel('survivor-probes-ask:' + k);
    window.probeLog = { events, channel, ask };
    ask.postMessage('boot');
    return true;
  }, key);
}

export const probeCount = (tab) => tab.evaluate(() => window.probeLog.events.length);

export const probeEvents = (tab, from = 0) =>
  tab.evaluate((i) => window.probeLog.events.slice(i), from);

export function cuts(tab, key) {
  return tab.evaluate((k) => {
    const seen = {
        mover: Promise.withResolvers(),
        survivor: Promise.withResolvers(),
        armed: Promise.withResolvers(),
      },
      channel = new BroadcastChannel('survivor-cut:' + k);
    channel.onmessage = ({ data }) => {
      if (data === 'armed') seen.armed.resolve(true);
      else if (data?.role) seen[data.role].resolve(data);
    };
    window.cutState = { seen, channel };
    return true;
  }, key);
}

export const cutSeen = (tab, what, ms = 60000) =>
  tab.evaluate(
    (w, limit) =>
      Promise.race([
        window.cutState.seen[w].promise,
        new Promise((done) => setTimeout(() => done(null), limit)),
      ]),
    what,
    ms
  );

export const cutSay = (tab, message) =>
  tab.evaluate((m) => {
    window.cutState.channel.postMessage(m);
    return true;
  }, message);

export const killed = (tab, name = 'k') =>
  tab.evaluate((n) => {
    const at = performance.timeOrigin + performance.now();
    window[n].terminate();
    return at;
  }, name);

const ms = (t, at) => (t === undefined ? undefined : Math.round((t - at) * 10) / 10);
const short = (ctx) => ctx?.replace(/:([0-9a-f]{4})[0-9a-f]*$/, ':$1');
const lockName = (name) =>
  name.includes(':watch:')
    ? `alive:…${name.slice(-6)}`
    : name.replace(/^(slicc-rename(?:-admit)?:).*?([0-9a-f]{6})?$/, '$1…$2');
const isShell = (dir) => (e) =>
  e.kind === 'spawn' && e.cmd.includes(`cd ${dir} && for x in a b`) && !e.fork;

function metaLine(e) {
  const writes = e.writes.map((w) =>
    [
      w.op,
      w.path,
      w.vacated ? 'vacated' : '',
      w.ino !== undefined ? `ino=${w.ino}` : '',
      w.owner ? `owner=${short(w.owner)}` : '',
      w.commit ? 'commit' : '',
      w.rename
        ? `rename ${w.rename.from}->${w.rename.to}${w.rename.lock ? ` lock=${lockName(w.rename.lock)}` : ''}${w.rename.roll ? ' roll' : ''}${w.rename.bound ? ' bound' : ''}${w.rename.cleanup !== undefined ? ' cleanup' : ''}`
        : '',
    ]
      .filter(Boolean)
      .join(' ')
  );
  return `meta ${e.phase} #${e.id} ${writes.join('; ')}${e.below ? ` +${e.below} below` : ''}`;
}

function describe(e) {
  switch (e.kind) {
    case 'lock':
      return `lock ${e.phase} ${lockName(e.name)}#${e.id}`;
    case 'meta':
      return metaLine(e);
    case 'dir':
      return `dir ${e.op} ${e.parent}/${e.name}${e.phase ? ` ${e.phase}` : ''}${e.error ? ` ${e.error}` : ''}`;
    case 'spawn':
      return `spawn ${e.pid} ${e.cmd.slice(0, 60)}`;
    case 'end':
      return `end ${e.pid}`;
    case 'req':
      return `req ${e.pid} ${e.op} ${e.path}`;
    case 'rep':
      return `rep ${e.pid} ${e.op} ${e.path} ${e.errno ?? (e.ok ? `ok${e.dir ? ' dir' : ''}` : e.undecoded)}`;
    case 'sys':
      return `sys ${e.pid} ${e.call}(${e.path}) = ${e.ret}${e.errno ? ` ${e.errno}` : ''}`;
    case 'boot':
      return 'boot';
    default:
      return undefined;
  }
}

export function timeline(events, at, limit = 160) {
  const lines = [],
    sorted = [...events].sort((x, y) => x.t - y.t);
  let run;
  const flush = () => {
    if (run)
      lines.push(
        `${ms(run.t0, at)}..${ms(run.t1, at)} ${short(run.ctx)} moves ${run.n} ${run.first}..${run.last}`
      );
    run = undefined;
  };
  for (const e of sorted) {
    if (e.kind === 'move' && e.phase === 'start') {
      if (run?.ctx === e.ctx) Object.assign(run, { n: run.n + 1, last: e.name, t1: e.t });
      else {
        flush();
        run = { ctx: e.ctx, n: 1, first: e.name, last: e.name, t0: e.t, t1: e.t };
      }
      continue;
    }
    const text =
      e.kind === 'move' && e.phase === 'error' ? `move error #${e.id} ${e.error}` : describe(e);
    if (!text) continue;
    flush();
    lines.push(`${ms(e.t, at)} ${short(e.ctx)} ${text}`);
  }
  flush();
  if (lines.length <= limit) return lines;
  const half = Math.floor(limit / 2);
  return [
    ...lines.slice(0, half),
    `… ${lines.length - 2 * half} lines in the artifact`,
    ...lines.slice(-half),
  ];
}

function replayState(own, pid, at) {
  const held = new Map(),
    asked = new Map(),
    answers = [];
  let moves = 0,
    meta;
  for (const e of own) {
    if (e.kind === 'lock' && e.phase === 'granted') held.set(e.id, lockName(e.name));
    if (e.kind === 'lock' && e.phase === 'released') held.delete(e.id);
    if (e.kind === 'move' && e.phase === 'ok' && e.t >= at) moves++;
    if (e.kind === 'meta' && e.phase === 'complete') meta = e;
    if (e.pid !== pid) continue;
    if (e.kind === 'req') asked.set(e.id, e);
    if (e.kind !== 'rep') continue;
    const req = asked.get(e.id);
    asked.delete(e.id);
    answers.push({
      op: e.op,
      path: e.path,
      ...(e.errno
        ? { errno: e.errno, message: e.message }
        : { ok: e.ok === true, dir: e.dir, ino: e.ino }),
      asked: ms(req?.t, at),
      answered: ms(e.t, at),
      heldLocks: [...held.values()],
      localMovesSinceKill: moves,
      lastMeta: meta && metaLine(meta),
    });
  }
  const unanswered = [...asked.values()].map((e) => ({
    op: e.op,
    path: e.path,
    asked: ms(e.t, at),
    heldLocks: [...held.values()],
  }));
  return { answers, unanswered };
}

export function shellProbes(events, { role = 'survivor', dir, at }) {
  return events
    .filter((e) => e.role === role && isShell(dir)(e))
    .map((spawn) => {
      const own = events.filter((e) => e.ctx === spawn.ctx).sort((x, y) => x.seq - y.seq),
        end = own.find((e) => e.kind === 'end' && e.pid === spawn.pid),
        probes = events
          .filter((e) => e.kind === 'sys' && e.kernel === spawn.ctx && e.pid === spawn.pid)
          .sort((x, y) => x.seq - y.seq)
          .map((e) => ({
            call: e.call,
            path: e.path,
            ret: e.ret,
            ...(e.errno ? { errno: e.errno } : {}),
            began: ms(e.began, at),
            t: ms(e.t, at),
          }));
      return {
        kernel: short(spawn.ctx),
        pid: spawn.pid,
        started: ms(spawn.t, at),
        ended: ms(end?.t, at),
        probes,
        ...replayState(own, spawn.pid, at),
      };
    });
}

export function shapes(events) {
  const by = new Map();
  for (const e of events) {
    if (e.kind !== 'boot') continue;
    const same = JSON.stringify(e.before) === JSON.stringify(e.after),
      seen = by.get(e.ctx);
    if (seen?.same && !same) Object.assign(seen, { same, before: e.before, after: e.after });
    else if (!seen)
      by.set(e.ctx, {
        kernel: short(e.ctx),
        role: e.role,
        same,
        ...(same
          ? { move: Object.keys(e.before).filter((k) => k.endsWith('.move') && e.before[k].own) }
          : { before: e.before, after: e.after }),
      });
  }
  return [...by.values()];
}

export function shapeProblem(boots, roles) {
  const missing = roles.filter((role) => !boots.some((b) => b.role === role));
  if (missing.length) return `no shape report from ${missing.join(', ')}`;
  const changed = boots.filter((b) => !b.same);
  if (changed.length) return `a native shape changed in ${changed.map((b) => b.kernel).join(', ')}`;
  return null;
}

export function predicates(shell) {
  const first = (name) => {
    const p = shell?.probes.find(
      (x) => x.call !== 'chdir' && new RegExp(`(^|/)${name}$`).test(x.path)
    );
    return p && { call: p.call, path: p.path, ret: p.ret, ...(p.errno ? { errno: p.errno } : {}) };
  };
  return { a: first('a'), b: first('b') };
}

export function replays(events, at) {
  const by = new Map();
  for (const e of events) {
    if (e.kind !== 'move' && e.kind !== 'lock') continue;
    const s = by.get(e.ctx) ?? {
      before: 0,
      after: 0,
      libBefore: 0,
      libAfter: 0,
      open: new Map(),
      locks: [],
    };
    by.set(e.ctx, s);
    if (e.kind === 'lock' && e.phase !== 'request')
      s.locks.push(`${ms(e.t, at)} ${e.phase} ${lockName(e.name)}#${e.id}`);
    if (e.kind === 'move' && e.phase === 'start') s.open.set(e.id, e);
    if (e.kind === 'move' && e.phase === 'ok') {
      const lib = s.open.get(e.id)?.into === 'lib';
      s.open.delete(e.id);
      if (e.t < at) {
        s.before++;
        if (lib) s.libBefore++;
      } else {
        s.after++;
        if (lib) s.libAfter++;
      }
    }
  }
  return Object.fromEntries(
    [...by].map(([ctx, s]) => [
      short(ctx),
      {
        movesBeforeKill: s.before,
        movesAfterKill: s.after,
        libMovesBefore: s.libBefore,
        libMovesAfter: s.libAfter,
        inFlight: [...s.open.values()].map((e) => e.name),
        locks: s.locks.slice(-12),
      },
    ])
  );
}

export async function probed(
  tab,
  from,
  { dir, at, name, roles = ['survivor'], wait = 0, lines = 0 }
) {
  let events = await probeEvents(tab, from);
  for (let waited = 0; waited < wait; waited += 50) {
    const shells = events.filter(isShell(dir));
    if (
      shells.length &&
      shells.every((s) =>
        events.some((e) => e.kind === 'end' && e.ctx === s.ctx && e.pid === s.pid)
      )
    )
      break;
    await sleep(50);
    events = await probeEvents(tab, from);
  }
  if (name && tab.dir)
    await writeFile(new URL(`survivor-probes-${name}.json`, tab.dir), JSON.stringify(events)).catch(
      () => null
    );
  return {
    shells: Object.fromEntries(roles.map((role) => [role, shellProbes(events, { role, dir, at })])),
    replays: replays(events, at),
    boots: shapes(events),
    events: events.length,
    ...(lines ? { timeline: timeline(events, at, lines) } : {}),
  };
}

export function matchesHistory(shell, view, files) {
  const emptyShell = shell?.status === 0 && shell.stdout === '' && shell.stderr === '';
  const laterWhole =
    view?.counts?.[0] === null &&
    view.counts[1] === files &&
    view.missing === 0 &&
    view.duplicates === 0 &&
    view.intents.length === 0 &&
    view.source?.vacated === true &&
    view.target !== null &&
    view.target?.vacated === false &&
    view.held.length === 0 &&
    view.pending.length === 0;
  return { emptyShell, laterWhole, both: emptyShell && laterWhole };
}
