import type { LockManagerLike } from './remote.ts';
import { fsError } from './types.ts';

interface Activity {
  paths: string[];
  link: boolean;
}
interface Local extends Activity {
  done: Promise<void>;
}
const groups = new WeakMap<object, Set<Local>>();

function overlaps(a: Activity, b: Activity) {
  if (a.link === b.link) return false;
  const [publisher, change] = a.link ? [a, b] : [b, a];
  return change.paths.some((at) => publisher.paths.some((p) => p === at || p.startsWith(at + '/')));
}

function conflictNames(
  held: ReadonlyArray<{ name?: string }> | undefined,
  prefix: string,
  task: Activity
): string[] {
  const conflicts: string[] = [];
  for (const { name } of held ?? []) {
    if (!name?.startsWith(prefix)) continue;
    try {
      const [link, paths] = JSON.parse(name.slice(prefix.length));
      if (
        typeof link === 'boolean' &&
        Array.isArray(paths) &&
        paths.every((p) => typeof p === 'string') &&
        overlaps(task, { link, paths })
      )
        conflicts.push(name);
    } catch {}
  }
  return conflicts;
}

async function acrossTabs<T>(
  scope: string,
  task: Activity,
  locks: LockManagerLike,
  run: () => Promise<T>
): Promise<T> {
  const admit = 'slicc-link-parent:' + JSON.stringify(scope),
    prefix = admit + ':';
  const name = prefix + JSON.stringify([task.link, task.paths, crypto.randomUUID()]);
  const release = Promise.withResolvers<void>();
  let reservation: Promise<unknown> | undefined,
    conflicts: string[] = [];
  try {
    await locks.request(admit, async () => {
      conflicts = conflictNames((await locks.query()).held, prefix, task);
      if (task.link && conflicts.length) throw fsError('ESTALE', task.paths[0] ?? '/');
      const ready = Promise.withResolvers<void>();
      reservation = locks.request(name, async () => {
        ready.resolve();
        await release.promise;
      });
      await Promise.race([ready.promise, reservation]);
    });
    await Promise.all(conflicts.map((n) => locks.request(n, async () => {})));
    return await run();
  } finally {
    release.resolve();
    await reservation;
  }
}

export async function linkNamespace<T>(
  store: object,
  scope: string,
  paths: string[],
  link: boolean,
  locks: LockManagerLike | undefined,
  run: () => Promise<T>
): Promise<T> {
  if (paths.every((p) => p === '/')) return run();
  let active = groups.get(store);
  if (!active) groups.set(store, (active = new Set()));
  const { promise, resolve } = Promise.withResolvers<void>();
  const slot = { paths, link, done: promise };
  const prior = [...active].filter((other) => overlaps(other, slot));
  if (link && prior.length) throw fsError('ESTALE', paths[0] ?? '/');
  active.add(slot);
  try {
    if (prior.length) await Promise.all(prior.map((c) => c.done));
    return await (locks ? acrossTabs(scope, slot, locks, run) : run());
  } finally {
    active.delete(slot);
    resolve();
  }
}
