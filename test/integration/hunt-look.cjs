'use strict';
const { readdirSync, readFileSync, writeSync } = require('node:fs');
const { isMainThread } = require('node:worker_threads');

const say = (line) => writeSync(2, `HUNT ${line}\n`);
const read = (path) => {
  try {
    return readFileSync(path, 'utf8').trim();
  } catch (err) {
    return err.code;
  }
};

function listeners(handle) {
  const key = Object.getOwnPropertySymbols(handle).find((s) => String(s) === 'Symbol(kEvents)');
  const heard = [];
  for (let at = handle[key]?.get('message')?.next; at; at = at.next) {
    const fn = at.callback ?? at.listener;
    heard.push(
      String(fn?.deref?.() ?? fn)
        .replace(/\s+/g, ' ')
        .slice(0, 200)
    );
  }
  return heard.join(' | ');
}

function tasks() {
  try {
    return readdirSync('/proc/self/task');
  } catch {
    return [];
  }
}

function threads() {
  const out = new Map();
  for (const tid of tasks()) {
    const at = `/proc/self/task/${tid}`;
    const stat = read(`${at}/stat`);
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const told = `${read(`${at}/comm`)} ${rest[0]} wchan ${read(`${at}/wchan`)} syscall ${read(`${at}/syscall`)}`;
    out.set(tid, { told, ticks: Number(rest[11]) + Number(rest[12]) });
  }
  return out;
}

function stacks() {
  say('asking every worker for its stack');
  process.report.excludeNetwork = true;
  const { workers = [], libuv = [] } = process.report.getReport();
  for (const h of libuv) if (h.is_active) say(`uv ${JSON.stringify(h).slice(0, 200)}`);
  say(`${workers.length} workers answered`);
  for (const w of workers) {
    say(`worker thread ${w.header?.threadId}: ${w.javascriptStack?.message ?? ''}`);
    for (const line of (w.javascriptStack?.stack ?? []).slice(0, 30)) say(`  js ${line.trim()}`);
    for (const frame of (w.nativeStack ?? []).slice(0, 60)) say(`  native ${frame.symbol}`);
  }
}

async function look(limit) {
  say(
    `STUCK: still there ${limit} ms after the last row: ${process.getActiveResourcesInfo().join()}`
  );
  for (const handle of process._getActiveHandles())
    say(`  ${handle.constructor.name} fd ${handle.fd ?? '-'} ${listeners(handle)}`);
  const before = threads();
  await new Promise((resolve) => setTimeout(resolve, 2000));
  for (const [tid, { told, ticks }] of threads())
    say(`  thread ${tid} +${ticks - (before.get(tid)?.ticks ?? 0)} ticks ${told}`);
  stacks();
  say('done');
  process.exit(97);
}

const isTestFile = process.env.NODE_TEST_CONTEXT && /\.test\.mjs$/.test(process.argv[1] ?? '');
if (isTestFile && isMainThread) {
  const { after } = require('node:test');
  const { setTimeout } = globalThis;
  const limit = Number(process.env.HUNT_STAYS_MS ?? 15_000);
  after(() => {
    setTimeout(() => void look(limit), limit).unref();
  });
}
