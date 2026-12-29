import { AsyncLocalStorage } from 'node:async_hooks';
import { memoryRoot } from '../../src/node/memory-root.ts';

const CALLS = ['getDirectoryHandle', 'getFileHandle', 'removeEntry', 'createExclusiveChild'];
const STORE = ['get', 'fresh', 'under', 'update', 'updateMany', 'remove', 'move'];
const IDLE = 4;

const side = new AsyncLocalStorage();
let run;

function give(to) {
  run.turn = to;
  run.last = performance.now();
  for (const go of run.waiting[to].splice(0)) go();
}

const turnOf = (me) => new Promise((resolve) => run.waiting[me].push(resolve));

async function step() {
  const me = side.getStore();
  if (me === undefined || !run || run.done[me]) return;
  const other = 1 - me;
  if (run.turn !== me && !run.done[other]) await turnOf(me);
  run.last = performance.now();
  run.steps++;
  if (!run.at.includes(run.steps) || run.done[other]) return;
  run.switched++;
  give(other);
  await turnOf(me);
}

export function stepping(t, exclusive) {
  const proto = Object.getPrototypeOf(memoryRoot());
  for (const name of CALLS) {
    const plain = proto[name];
    t.after(() => {
      proto[name] = plain;
    });
    proto[name] = async function (...args) {
      await step();
      return plain.apply(this, args);
    };
  }
  if (!exclusive) proto.createExclusiveChild = undefined;
}

export const steppingStore = (meta) =>
  new Proxy(meta, {
    get(target, name) {
      const value = Reflect.get(target, name, target);
      if (typeof value !== 'function') return value;
      if (!STORE.includes(name)) return value.bind(target);
      return async (...args) => {
        await step();
        return value.apply(target, args);
      };
    },
  });

async function inOrder(at, acts) {
  const mine = { at, steps: 0, switched: 0, turn: 0, waiting: [[], []], done: [false, false] };
  run = { ...mine, last: performance.now() };
  const blocked = setInterval(() => {
    if (performance.now() - run.last > IDLE && !run.done[1 - run.turn]) give(1 - run.turn);
  }, 1);
  const says = await Promise.all(
    acts.map((act, me) =>
      side.run(me, async () => {
        const said = await act().then(
          () => 'ok',
          (err) => err.code ?? String(err)
        );
        run.done[me] = true;
        give(me);
        give(1 - me);
        return said;
      })
    )
  );
  clearInterval(blocked);
  const { steps, switched } = run;
  run = undefined;
  return { says, steps, switched };
}

export async function everyOrder(switches, prepare, check) {
  const wrong = [];
  let orders = 0;
  const visit = async (at) => {
    const state = await prepare();
    const { says, steps, switched } = await inOrder(at, state.acts);
    orders++;
    const found = await check(state, says);
    if (found.length > 0) wrong.push({ at, says, found });
    if (switched < at.length || at.length === switches) return;
    for (let next = (at.at(-1) ?? 0) + 1; next <= steps; next++) await visit([...at, next]);
  };
  await visit([]);
  return { wrong, orders };
}
