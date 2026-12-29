const { writeSync } = require('node:fs');
const { relative } = require('node:path');
const { isMainThread } = require('node:worker_threads');

const LIMIT_MS = 120_000;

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
    process.exit(1);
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
