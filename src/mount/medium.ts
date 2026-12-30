import { type FilesystemHandlers, fsError } from './driver.ts';
import type { DriverAttr, DriverStatfs, PathKeys } from './protocol.ts';

export type MediumHandlers = Required<
  Omit<
    FilesystemHandlers,
    | 'mount'
    | 'statfs'
    | 'link'
    | 'mkfifo'
    | 'createChecked'
    | 'nofollow'
    | 'keyed'
    | 'opened'
    | 'setOpened'
  >
> &
  Pick<FilesystemHandlers, 'statfs' | 'createChecked' | 'opened' | 'setOpened'> & {
    nofollow?: MediumHandlers;
    keyed?: (keys: PathKeys) => MediumHandlers;
  };

function having<T>(handler: T | undefined): T {
  if (!handler) throw fsError('ENOTSUP');
  return handler;
}

export interface MediumSlot<K> {
  readonly handlers: FilesystemHandlers;
  present(): boolean;
  insert(key: K, handlers: MediumHandlers): void;
  eject(): void;
}

const EMPTY_ROOT: DriverAttr = { kind: 'directory', size: 0, mtime: 0, mode: 0o40755 };

export const absent = () => fsError('ENOMEDIUM', 'No medium found');

export function mediumSlot<K>(
  lost: (err: unknown, key: K) => Promise<boolean>,
  onLost: (key: K) => void
): MediumSlot<K> {
  let current: { key: K; handlers: MediumHandlers } | undefined;
  function wrap<A extends unknown[], R>(
    pick: (h: MediumHandlers) => (...args: A) => Promise<R>
  ): (...args: A) => Promise<R> {
    return async (...args) => {
      const medium = current;
      if (!medium) throw absent();
      try {
        return await pick(medium.handlers)(...args);
      } catch (err) {
        if (!(await lost(err, medium.key))) throw err;
        if (current === medium) {
          current = undefined;
          onLost(medium.key);
        }
        throw absent();
      }
    };
  }
  const served = (of: (h: MediumHandlers) => MediumHandlers): FilesystemHandlers => {
    const on = <A extends unknown[], R>(pick: (h: MediumHandlers) => (...args: A) => Promise<R>) =>
      wrap((h) => pick(of(h)));
    const getattr = on((h) => h.getattr);
    const readdir = on((h) => h.readdir);
    const statfs = on((h) => async () => (await h.statfs?.()) ?? null);
    return {
      getattr: (path) => (current || path !== '/' ? getattr(path) : Promise.resolve(EMPTY_ROOT)),
      readdir: (path) => (current || path !== '/' ? readdir(path) : Promise.resolve([])),
      open: on((h) => h.open),
      read: on((h) => h.read),
      write: on((h) => h.write),
      release: on((h) => h.release),
      createChecked: on((h) => having(h.createChecked)),
      opened: on((h) => having(h.opened)),
      setOpened: on((h) => having(h.setOpened)),
      mkdir: on((h) => h.mkdir),
      rmdir: on((h) => h.rmdir),
      unlink: on((h) => h.unlink),
      rename: on((h) => h.rename),
      symlink: on((h) => h.symlink),
      readlink: on((h) => h.readlink),
      setattr: on((h) => h.setattr),
      statfs: () => (current ? statfs() : Promise.resolve(null)) as Promise<DriverStatfs>,
    };
  };
  const straight = (h: MediumHandlers) => having(h.nofollow);
  return {
    handlers: {
      ...served((h) => h),
      nofollow: served(straight),
      keyed: (keys) => served((h) => having(h.keyed)(keys)),
    },
    present: () => current !== undefined,
    insert(key, handlers) {
      current = { key, handlers };
    },
    eject() {
      current = undefined;
    },
  };
}
