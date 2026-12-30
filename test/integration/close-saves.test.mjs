import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { HOSTS, program } from './packages.mjs';
import { held, MOUNT, picked, WASI, wasiPrograms } from './slow-saves.mjs';

const TIMEOUT = { timeout: 170_000 };
const FULL = /No space left on device/;
const WAITS_MS = 400;

const JS = `export default async function main(ctx) {
  const [, how, name = 'f'] = ctx.argv;
  const flags = { write: true, create: true, truncate: true };
  const path = '${MOUNT}/' + name;
  const bytes = new TextEncoder().encode('new');
  try {
    const file = how === 'sync' ? ctx.sync.open(path, flags) : await ctx.open(path, flags);
    await file.write(0, bytes);
    if (how === 'fsync') { await file.sync(); await ctx.write(1, 'synced'); }
    if (how === 'leave') return 0;
    await file.close();
  } catch (err) {
    await ctx.write(2, err.code === 'ENOSPC' ? 'No space left on device' : String(err));
    return 1;
  }
  return 0;
}`;
const ENOSPC = 51;
const PYTHON = `
import os, sys, threading
how = sys.argv[1]
failed = []
def work():
    try:
        fd = os.open('f', os.O_WRONLY | os.O_CREAT | os.O_TRUNC)
        reader = os.open('f', os.O_RDONLY) if 'reader' in sys.argv else None
        other = os.dup(fd) if 'dup' in sys.argv else None
        os.write(fd, b'new')
        if other is not None: os.close(other)
        if how == 'fsync': os.fsync(fd)
        if how == 'fdatasync': os.fdatasync(fd)
        if how.endswith('sync'):
            os.write(1, b'synced')
        if how == 'leave': os._exit(0)
        os.close(fd)
    except OSError as err: failed.append(err.strerror)
if 'thread' in sys.argv:
    t = threading.Thread(target=work); t.start(); t.join()
else: work()
if failed: sys.exit(failed[0])
`;
const python = (...how) => ['python3', '-c', PYTHON, ...how];

const PROGRAMS = [
  ['cp', ['cp', '/srv/new', 'f']],
  ['a shell that redirects cat', ['bash', '-c', 'cat /srv/new > f']],
  [
    'a group in a subshell',
    ['bash', '-c', '(exec > f; cat /srv/new; cat /srv/none 2>&-); exit $?'],
  ],
  ['a WASI program', ['wclose']],
  ['a WASI program with the file open for reading too', ['wreader']],
  ['WASIX Python', python('close')],
  ['a WASIX thread', python('close', 'thread')],
  ['Python with a second descriptor', python('close', 'dup')],
  ['Python with the file open for reading too', python('close', 'reader')],
  ['a JS program', ['saver', 'async'], 'js'],
  ['a JS program with the synchronous calls', ['saver', 'sync'], 'js'],
];
const LEAVING = [
  ['a WASI program that ends with the file open', ['wleave']],
  ['Python that ends with the file open', python('leave')],
  ['a JS program that ends with the file open', ['saver', 'leave'], 'js'],
];

function refused(who, [name], status, stderr) {
  if (name in WASI) return assert.equal(status, ENOSPC, who);
  assert.notEqual(status, 0, who);
  assert.match(stderr, FULL, who);
}

const PACKAGES = ['wasm-bash', 'wasm-coreutils', 'wasix-python'];

async function ready(t, options) {
  const made = await picked(t, { ...options, packages: PACKAGES });
  await program(made.kernel, 'saver', JS);
  await wasiPrograms(made.kernel);
  await made.kernel.writeFile('/srv/new', 'new');
  return made;
}

const old = async ({ kernel, disk }) => {
  await kernel.writeFile(`${MOUNT}/f`, 'old');
  assert.equal(disk.tree().f, 'old');
};

for (const { name, options, js, skip } of HOSTS) {
  const runs = (list) => list.filter(([, , kind]) => js || kind !== 'js');

  test(`a program that closed a file in a picked folder ends only once the file is saved (${name}, #3102)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const made = await ready(t, options);
    for (const [who, argv] of [...runs(PROGRAMS), ...runs(LEAVING)]) {
      await old(made);
      const save = held(made.saves);
      let ended = false;
      const running = made.kernel.run(argv, { cwd: MOUNT }).finally(() => {
        ended = true;
      });
      await Promise.race([save.started, running]);
      await sleep(WAITS_MS);
      assert.equal(ended, false, who);
      save.end();
      const { stderr } = await running;
      assert.equal(made.disk.tree().f, 'new', `${who}: ${stderr}`);
    }
  });

  test(`a save that fails for lack of space is an error of the program that closed the file (${name}, #3102)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const made = await ready(t, options);
    for (const [who, argv] of runs(PROGRAMS)) {
      await old(made);
      made.saves.fail = 'QuotaExceededError';
      const { status, stderr } = await made.kernel.run(argv, { cwd: MOUNT });
      made.saves.fail = undefined;
      refused(who, argv, status, stderr);
    }
  });

  test(`a shell says when what a builtin wrote could not be saved, and goes on (${name}, #3102)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const made = await ready(t, options);
    await old(made);
    made.saves.fail = 'QuotaExceededError';
    const inherited = '{ echo new; (:); } > f';
    const script = `echo new > f; echo next; { echo new; } > f; ${inherited}; echo last`;
    const { status, stdout, stderr } = await made.kernel.run(['bash', '-c', script], {
      cwd: MOUNT,
    });
    assert.deepEqual([status, stdout], [0, 'next\nlast\n']);
    const line = `bash: ${MOUNT}/f: No space left on device\n`;
    assert.equal(stderr, line + line + line);
  });

  test(`fsync and fdatasync return once the file is saved, or with its error (${name}, #3102)`, {
    ...TIMEOUT,
    skip,
  }, async (t) => {
    const made = await ready(t, options);
    const synced = runs([
      ['fd_sync of a WASI program', ['wsync']],
      ['fsync', python('fsync')],
      ['fdatasync', python('fdatasync')],
      ['fsync in a thread', python('fsync', 'thread')],
      ['sync() of a JS program', ['saver', 'fsync'], 'js'],
    ]);
    for (const [who, argv] of synced) {
      await old(made);
      const save = held(made.saves);
      let said = '';
      const running = made.kernel.run(argv, {
        cwd: MOUNT,
        onStdout: (text) => {
          said += text;
        },
      });
      await Promise.race([save.started, running]);
      await sleep(WAITS_MS);
      assert.equal(said, '', who);
      save.end();
      assert.equal((await running).stdout, 'synced', who);
      assert.equal(made.disk.tree().f, 'new', who);

      made.saves.fail = 'QuotaExceededError';
      const { status, stderr } = await made.kernel.run(argv, { cwd: MOUNT });
      made.saves.fail = undefined;
      refused(who, argv, status, stderr);
    }
    for (const how of ['fsync', 'fdatasync']) {
      await old(made);
      made.saves.fail = 'QuotaExceededError';
      const dd = ['dd', 'if=/srv/new', 'of=f', `conv=${how}`, 'status=none'];
      const { status, stderr } = await made.kernel.run(dd, { cwd: MOUNT });
      made.saves.fail = undefined;
      assert.equal(status, 1);
      assert.equal(stderr, `dd: ${how} failed for 'f': No space left on device\n`);
    }
  });
}
