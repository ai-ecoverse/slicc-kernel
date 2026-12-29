import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { memoryRoot } from '../../src/node/memory-root.ts';
import { ALICE, BOB, rights, sharedLocks, tabLocks, WholeMeta } from './rename-keeps-rights.mjs';

const FROM = '/srv/old';
const TO = '/srv/new';
const SENT = 'what is renamed';
const LANDS = 60;
const SOURCES = [
  ['a private file', (fs) => fs.writeFile(FROM, SENT, { ...ALICE, mode: 0o600 }), '1000:1000 600'],
  [
    'a file about which nothing is stored',
    async (_, root) => {
      const srv = await root.getDirectoryHandle('srv');
      const file = await (await srv.getFileHandle('old', { create: true })).createWritable();
      await file.write(SENT);
      await file.close();
    },
    '0:0 644',
  ],
  [
    'a private folder',
    async (fs) => {
      await fs.mkdir(FROM, { owner: { ...ALICE, mode: 0o700 } });
      await fs.writeFile(`${FROM}/in`, SENT, { ...ALICE, mode: 0o600 });
    },
    '1000:1000 700',
    '/in',
  ],
];
const MAKES = [
  ['a folder', (fs) => fs.mkdir(TO, { owner: { ...BOB, mode: 0o755 } }), '1001:1001 755'],
  [
    'a folder with its parents',
    (fs) => fs.mkdir(TO, { recursive: true, owner: { ...BOB, mode: 0o755 } }),
    '1001:1001 755',
  ],
  [
    'a file that must not be there yet',
    (fs) => fs.createExclusive(TO, { ...BOB, mode: 0o644 }),
    '1001:1001 644',
  ],
];
const TARGETS = [
  ['a new name', async () => {}],
  [
    'a new name in a renamed folder',
    async (fs) => {
      await fs.rm('/srv', { recursive: true });
      await fs.mkdir('/earlier', { owner: { uid: 0, gid: 0, mode: 0o777 } });
      await fs.rename('/earlier', '/srv');
    },
  ],
  [
    'a name whose file went away around the kernel',
    async (fs, root) => {
      await fs.writeFile(TO, 'gone', { ...BOB, mode: 0o640 });
      await (await root.getDirectoryHandle('srv')).removeEntry('new');
    },
  ],
];
const ROOTS = [
  ['a root that makes files exclusively', true],
  ['a root that, like Chrome’s, has no exclusive create', false],
];
const CALLS = ['getDirectoryHandle', 'getFileHandle', 'removeEntry', 'createExclusiveChild'];

const STORE = ['get', 'fresh', 'under', 'update', 'updateMany', 'remove', 'move', 'moveIfVacant'];

const stepping = new AsyncLocalStorage();
const step = async () => {
  const run = stepping.getStore();
  if (!run) return;
  if (!run.over && ++run.steps === run.at) await run.meanwhile();
  if (run.over) await stepping.exit(run.look);
};

function steps(target, only) {
  return new Proxy(target, {
    get(on, name) {
      const value = Reflect.get(on, name, on);
      if (typeof value !== 'function') return value;
      if (only && !only.includes(name)) return value.bind(on);
      return async (...args) => {
        await step();
        return value.apply(on, args);
      };
    },
  });
}

function patched(t, proto, name, exclusive = true) {
  const plain = proto[name];
  t.after(() => {
    proto[name] = plain;
  });
  proto[name] = exclusive
    ? async function (...args) {
        await step();
        return plain.apply(this, args);
      }
    : undefined;
}

async function stepped(t, exclusive) {
  const root = memoryRoot();
  const file = await root.getFileHandle('file', { create: true });
  for (const name of CALLS)
    patched(t, Object.getPrototypeOf(root), name, exclusive || name !== 'createExclusiveChild');
  patched(t, Object.getPrototypeOf(file), 'move');
}

async function prepared(t, source, target) {
  const root = memoryRoot();
  const meta = new WholeMeta();
  const name = crypto.randomUUID();
  const all = sharedLocks();
  const ends = new Map();
  const tab = async () => {
    const locks = tabLocks(all);
    t.after(() => locks.end());
    const store = steps(meta, STORE);
    const fs = new OpfsFs(root, store, name, { locks });
    fs.trackOwners();
    await fs.reconcile();
    ends.set(fs, () => locks.end());
    return fs;
  };
  const maker = await tab();
  const renamer = await tab();
  await maker.mkdir('/srv', { owner: { uid: 0, gid: 0, mode: 0o777 } });
  await target(maker, root);
  await source(maker, root);
  const look = async () => {
    const srv = await root.getDirectoryHandle('srv');
    const file = await srv.getFileHandle('new').then(
      (found) => found.getFile(),
      () => undefined
    );
    if ((await file?.text()) !== SENT) return undefined;
    const [row] = await meta.get([TO]);
    return row ?? {};
  };
  return { root, maker, renamer, tab, look, end: (fs) => ends.get(fs)() };
}

const more = ({ uid = 0, gid = 0, mode = 0o644 }, want) => {
  const [owner, rights] = want.split(' ');
  return `${uid}:${gid}` !== owner || (mode & ~Number.parseInt(rights, 8)) !== 0;
};

const code = (work) =>
  work.then(
    () => 'ok',
    (err) => err.code ?? String(err)
  );

async function between(state, at, first, second) {
  const run = { at, steps: 0, over: false, seen: new Set() };
  run.look = async () => run.seen.add(await state.look());
  let other;
  run.meanwhile = async () => {
    run.over = true;
    other = stepping.exit(() => code(second()));
    run.landed = await Promise.race([other.then(() => true), sleep(LANDS, false)]);
  };
  const answer = await stepping.run(run, () => code(first()));
  run.over = true;
  return {
    reached: run.steps >= at,
    landed: run.landed,
    answers: [answer, await other],
    seen: run.seen,
  };
}

async function wrong(state, { want, made, within, clash }, [making, renaming]) {
  const found = [];
  for (const fs of [state.maker, state.renamer, await state.tab()]) {
    const text = await fs.readFile(TO + within).catch((err) => err.code);
    const at = text === SENT ? TO : FROM;
    if ((await fs.readFile(at + within).catch((err) => err.code)) !== SENT)
      found.push('what is renamed is gone');
    const now = await rights(fs, at);
    if (now !== want) found.push(`what is renamed is ${now}`);
    if (at === FROM && making === 'ok' && (await rights(fs, TO)) !== made)
      found.push(`what is new is ${await rights(fs, TO)}`);
    if (clash && at === TO && making === 'ok') found.push('both were told that they made the name');
    if (at === FROM && renaming === 'ok') found.push('the rename says it is done');
    if (making !== 'ok' && renaming !== 'ok')
      found.push(`nobody got the name: ${making}, ${renaming}`);
  }
  return found;
}

for (const [where, exclusive] of ROOTS)
  for (const [target, prepare] of TARGETS)
    for (const [source, write, want, within = ''] of SOURCES)
      for (const [what, make, made] of MAKES)
        for (const turn of ['before each step of the making', 'before each step of the rename'])
          test(`${source} renamed to ${target} keeps its owner and mode when another tab makes ${what} there, ${turn}, on ${where}`, async (t) => {
            t.mock.method(console, 'warn', () => {});
            await stepped(t, exclusive);
            const clash = within === '' && what.startsWith('a folder');
            const closed = source.startsWith('a private');
            const expected = { want, made, within, clash };
            const seen = [];
            let landed = 0;
            for (let at = 1, reached = true; reached; at++) {
              const state = await prepared(t, write, prepare);
              const making = () => make(state.maker);
              const renaming = () => state.renamer.rename(FROM, TO);
              const works = turn.endsWith('making') ? [making, renaming] : [renaming, making];
              const got = await between(state, at, ...works);
              reached = got.reached;
              if (!reached) break;
              if (got.landed) landed++;
              const answers = turn.endsWith('making') ? got.answers : got.answers.toReversed();
              await sleep(5);
              const errors = await wrong(state, expected, answers);
              for (const row of got.seen)
                if (row && closed && more(row, want))
                  errors.push(`on the way it is ${JSON.stringify(row)}`);
              if (errors.length > 0) seen.push({ at, answers, errors: [...new Set(errors)] });
            }
            assert.deepEqual(seen, []);
            assert.ok(landed > 2, `the other tab finished in between ${landed} times`);
          });

async function stuck(t, exclusive) {
  t.mock.method(console, 'warn', () => {});
  await stepped(t, exclusive);
  const state = await prepared(t, SOURCES[0][1], TARGETS[0][1]);
  const srv = await state.root.getDirectoryHandle('srv');
  const file = await srv.getFileHandle('old');
  const reached = Promise.withResolvers();
  const go = Promise.withResolvers();
  file.move = async (...args) => {
    reached.resolve();
    await go.promise;
    return Object.getPrototypeOf(file).move.apply(file, args);
  };
  const renaming = code(state.renamer.rename(FROM, TO));
  await reached.promise;
  return { ...state, renaming, go: go.resolve };
}

for (const [where, exclusive] of ROOTS)
  for (const [what, make, made] of MAKES) {
    test(`${what} is made at the new name of a file whose rename ended with its tab, on ${where}, and both have their own owner and mode`, async (t) => {
      const state = await stuck(t, exclusive);
      state.end(state.renamer);
      assert.equal(await code(make(state.maker)), 'ok');
      for (const fs of [state.maker, await state.tab()]) {
        assert.equal(await rights(fs, TO), made);
        assert.equal(await rights(fs, FROM), '1000:1000 600');
        assert.equal(await fs.readFile(FROM), SENT);
      }
    });

    test(`making ${what} at the new name of a file that another tab takes long to rename answers EBUSY, on ${where}, and the file keeps its owner and mode`, async (t) => {
      const state = await stuck(t, exclusive);
      assert.equal(await code(make(state.maker)), 'EBUSY');
      state.go();
      assert.equal(await state.renaming, 'ok');
      await sleep(20);
      for (const fs of [state.maker, state.renamer, await state.tab()]) {
        assert.equal(await rights(fs, TO), '1000:1000 600');
        assert.equal(await fs.readFile(TO), SENT);
      }
    });
  }
