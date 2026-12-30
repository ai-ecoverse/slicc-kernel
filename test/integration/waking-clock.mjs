const { setTimeout: later } = globalThis;
const turn = () => new Promise(setImmediate);

export const moment = () => new Promise((resolve) => later(resolve, 50));

export function gate() {
  const { promise, resolve } = Promise.withResolvers();
  return { closed: promise, open: resolve };
}

export const outcome = (p) =>
  p.then(
    () => 'ok',
    (err) => err.code
  );

export function clock(t) {
  let now = 0;
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  t.mock.method(performance, 'now', () => now);
  return async (seconds, step = 1) => {
    for (let left = seconds; left > 0; left -= step) {
      now += step * 1000;
      t.mock.timers.tick(step * 1000);
      await turn();
      await turn();
    }
    await moment();
  };
}
