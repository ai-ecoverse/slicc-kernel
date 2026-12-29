import type { Worker } from 'node:worker_threads';

export const STOP_PAUSES_MS = [250, 500, 1000, 2000, 4000];

interface Ending {
  who: string | undefined;
  over: Promise<void>;
}

const endings = new WeakMap<Worker, Ending>();

async function stopped(worker: Worker): Promise<boolean> {
  for (const pause of STOP_PAUSES_MS) {
    const late = Promise.withResolvers<false>();
    const timer = setTimeout(() => late.resolve(false), pause);
    const gone = await Promise.race([worker.terminate().then(() => true), late.promise]);
    clearTimeout(timer);
    if (gone) return true;
  }
  return false;
}

async function ended(worker: Worker, who: () => string | undefined): Promise<void> {
  const began = performance.now();
  if (await stopped(worker)) return;
  worker.unref();
  const seconds = Math.round((performance.now() - began) / 1000);
  const name = who();
  const which = name === undefined ? 'a spare worker' : `the worker of ${name}`;
  process.emitWarning(`${which} still runs, ${seconds} s after it was told to stop`, {
    type: 'SliccKernelWarning',
    code: 'SLICC_WORKER_STAYS',
  });
}

export function endWorker(worker: Worker, who?: string): Promise<void> {
  const known = endings.get(worker);
  if (known) {
    known.who ??= who;
    return known.over;
  }
  const ending: Ending = { who, over: ended(worker, () => ending.who) };
  endings.set(worker, ending);
  return ending.over;
}
