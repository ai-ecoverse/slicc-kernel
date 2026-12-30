const { writeSync } = require('node:fs');
const { relative } = require('node:path');
const { isMainThread, Worker } = require('node:worker_threads');

const { setTimeout: later } = globalThis;
const LIMIT_MS = 120_000;
const LOOKS = 10;
const KILL = 'setTimeout(() => process.kill(process.pid, "SIGKILL"), 10_000)';

function workerStacks(stacks, but) {
  const { workers = [] } = process.report.getReport();
  for (const { header, javascriptStack } of workers) {
    const id = header.threadId;
    if (id === but) continue;
    const { message, stack } = javascriptStack ?? {};
    const idle = !stack || message === 'No stack.';
    if (!idle || !stacks.has(id)) stacks.set(id, idle ? undefined : stack.slice(0, 5));
  }
}

async function workersLeft() {
  const guard = new Worker(KILL, { eval: true }).threadId;
  const pause = (ms) => new Promise((resolve) => later(resolve, ms));
  const before = process.cpuUsage();
  await pause(1000);
  const { user, system } = process.cpuUsage(before);
  const stacks = new Map();
  process.report.excludeNetwork = true;
  for (let look = 0; look < LOOKS; look++) {
    workerStacks(stacks, guard);
    await pause(10);
  }
  if (stacks.size === 0) return 'No worker is left.\n';
  const lines = [...stacks].map(
    ([id, stack]) => `  worker ${id}: ${stack?.join(' < ') ?? 'no JavaScript seen on its stack'}\n`
  );
  const cores = ((user + system) / 1e6).toFixed(1);
  return `Workers left: ${stacks.size}. The process uses ${cores} cores.\n${lines.join('')}`;
}

function watchForTheEnd() {
  const { after, afterEach, beforeEach } = require('node:test');
  const { clearTimeout, setTimeout } = globalThis;
  const limit = Number(process.env.SLICC_TEST_STAYS_MS ?? LIMIT_MS);
  let over = false;
  let rows = 0;
  let timer;

  const fail = () => {
    const kinds = Object.groupBy(process.getActiveResourcesInfo(), (kind) => kind);
    const open = Object.entries(kinds).map(([kind, all]) => `${all.length} ${kind}`);
    const children = process._getActiveHandles().filter(({ spawnfile }) => spawnfile);
    const names = children.map(({ pid, spawnfile }) => `${spawnfile} (pid ${pid})`);
    writeSync(
      2,
      `${relative(process.cwd(), process.argv[1])}: its last row ended ${limit / 1000} s ago, but its process is still there. ` +
        `What it has open: ${[...open, ...names].join(', ') || 'nothing Node lists'}\n`
    );
    void workersLeft().then((left) => {
      writeSync(2, left);
      process.exit(1);
    });
  };
  const watch = () => {
    clearTimeout(timer);
    timer = setTimeout(fail, limit).unref();
  };

  beforeEach(() => {
    rows++;
    clearTimeout(timer);
  });
  afterEach(() => {
    rows--;
    if (over && rows <= 0) watch();
  });
  after(() => {
    over = true;
    rows = 0;
    watch();
  });
}

const isTestFile = process.env.NODE_TEST_CONTEXT && /\.test\.mjs$/.test(process.argv[1] ?? '');
if (isTestFile && isMainThread) watchForTheEnd();
