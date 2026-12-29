'use strict';
const wt = require('node:worker_threads');
const { syncBuiltinESMExports } = require('node:module');
const fs = require('node:fs');

if (wt.isMainThread && process.env.HUNT) {
  const { Worker, MessageChannel, BroadcastChannel } = wt;
  const { setTimeout, clearTimeout } = globalThis;
  const all = [];
  const now = () => Math.round(performance.now());
  const say = (line) => fs.writeSync(2, `HUNT ${line}\n`);
  const where = () =>
    new Error().stack
      .split('\n')
      .slice(3)
      .filter((l) => !/node:internal|hunt-track/.test(l))
      .slice(0, 5)
      .map((l) =>
        l
          .trim()
          .replace(/^at /, '')
          .replace(/file:\/\/.*\/(dist|test)\//, '$1/')
      )
      .join(' < ');
  let row = '';
  let faked = false;
  class TWorker extends Worker {
    constructor(...args) {
      super(...args);
      const r = {
        kind: 'worker',
        id: this.threadId,
        made: now(),
        row,
        at: where(),
        ref: new WeakRef(this),
      };
      this.__r = r;
      all.push(r);
      super.once('online', () => (r.online = now()));
    }
    postMessage(message, transfer) {
      if (message?.args && this.__r.program === undefined)
        this.__r.program = `${message.argv0} ${JSON.stringify(message.args).slice(0, 120)} pid ${message.pid}`;
      return super.postMessage(message, transfer);
    }
    terminate() {
      if (this.__r.told === undefined) {
        this.__r.told = now();
        this.__r.toldAt = where();
        if (process.env.HUNT_FAKE && !faked && this.__r.program?.includes(process.env.HUNT_FAKE)) {
          faked = true;
          this.__r.faked = true;
        }
      }
      if (this.__r.faked) {
        super.ref();
        return new Promise(() => {});
      }
      return super.terminate();
    }
  }
  class TChannel extends MessageChannel {
    constructor() {
      super();
      const at = where();
      for (const kind of ['port1', 'port2']) {
        const r = { kind, made: now(), row, at };
        const port = this[kind];
        const close = port.close.bind(port);
        port.close = (...args) => {
          r.told ??= now();
          return close(...args);
        };
        port.once('close', () => (r.over = now()));
        port.unref();
        all.push(r);
      }
    }
  }
  class TBroadcast extends BroadcastChannel {
    constructor(name) {
      super(name);
      this.__r = { kind: 'broadcast', name, made: now(), row, at: where() };
      all.push(this.__r);
    }
    close() {
      this.__r.over = now();
      return super.close();
    }
  }
  wt.Worker = TWorker;
  wt.MessageChannel = globalThis.MessageChannel = TChannel;
  wt.BroadcastChannel = globalThis.BroadcastChannel = TBroadcast;
  syncBuiltinESMExports();
  const left = () =>
    all.filter((r) => {
      if (r.kind !== 'worker') return r.over === undefined;
      const worker = r.ref.deref();
      return worker !== undefined && worker.threadId !== -1;
    });
  const read = (path) => {
    try {
      return fs.readFileSync(path, 'utf8').trim();
    } catch (err) {
      return err.code;
    }
  };
  const threads = () => {
    const out = new Map();
    let tids = [];
    try {
      tids = fs.readdirSync('/proc/self/task');
    } catch {}
    for (const tid of tids) {
      const stat = read(`/proc/self/task/${tid}/stat`);
      const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const at = `/proc/self/task/${tid}`;
      out.set(tid, {
        name: read(`${at}/comm`),
        state: rest[0],
        ticks: +rest[11] + +rest[12],
        wchan: read(`${at}/wchan`),
        call: read(`${at}/syscall`),
      });
    }
    return out;
  };
  const report = () => {
    say('asking every worker for its stack');
    process.report.excludeNetwork = true;
    const { workers = [], javascriptStack } = process.report.getReport();
    say(
      `${workers.length} workers answered; main: ${javascriptStack?.stack?.slice(0, 3).join(' | ')}`
    );
    for (const w of workers) {
      say(`worker thread ${w.header?.threadId}: ${w.javascriptStack?.message ?? ''}`);
      for (const line of (w.javascriptStack?.stack ?? []).slice(0, 25)) say(`  js ${line.trim()}`);
      for (const f of (w.nativeStack ?? []).slice(0, 45)) say(`  native ${f.symbol}`);
    }
  };
  let shown = false;
  const dump = async (why) => {
    if (shown) return;
    shown = true;
    const items = left();
    say(
      `STUCK ${why}: ${items.length} left; Node lists ${process.getActiveResourcesInfo().join()}`
    );
    for (const r of items) {
      const { ref, ...told } = r;
      say(`  ${JSON.stringify(told)}`);
    }
    const before = threads();
    const cpu = process.cpuUsage();
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const used = process.cpuUsage(cpu);
    say(`CPU over 2 s: ${((used.user + used.system) / 2e6).toFixed(2)} cores`);
    for (const [tid, t] of threads())
      say(
        `  thread ${tid} ${t.name} ${t.state} +${t.ticks - (before.get(tid)?.ticks ?? 0)} ticks wchan ${t.wchan} syscall ${t.call}`
      );
    if (items.some((r) => r.kind === 'worker')) report();
    say('done');
    process.exit(97);
  };
  const STAYS = Number(process.env.HUNT_STAYS_MS ?? 12_000);
  const { after, beforeEach, afterEach } = require('node:test');
  beforeEach((t) => (row = t.name.slice(0, 90)));
  const told = () =>
    left().filter((r) => r.kind === 'worker' && r.told !== undefined && now() - r.told > STAYS);
  const looking = setInterval(() => {
    const late = told();
    if (late.length > 0)
      void dump(`a worker told to stop ${now() - late[0].told} ms ago still runs`);
  }, 1000);
  looking.unref();
  after(() => {
    setTimeout(() => void dump('after the last row'), STAYS).unref();
  });
  process.on('exit', (code) => {
    if (!shown)
      say(
        `end ${code}: ${all.filter((r) => r.kind === 'worker').length} workers, ${left().length} left`
      );
  });
}
