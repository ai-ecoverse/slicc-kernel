import { fsError } from '../mount/driver.ts';
import type { WorkspaceFilesystemLike } from './computer-driver.ts';

export function backendTimeout(option: number = 15_000): number {
  if (!Number.isInteger(option) || option <= 0 || option > 0x7fffffff)
    throw new RangeError('backendTimeoutMs must be a positive integer no greater than 2147483647');
  return option;
}

export async function within<T>(
  result: Promise<T>,
  ms: number,
  late?: (value: T, reason: Error) => Promise<void> | void
): Promise<T> {
  const pending = Promise.resolve(result);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = fsError('ETIMEDOUT', 'the Workspace backend did not answer');
      reject(err);
      if (late) void pending.then((value) => late(value, err)).catch(() => undefined);
    }, ms);
  });
  try {
    return await Promise.race([pending, expired]);
  } finally {
    clearTimeout(timer);
  }
}

export function timedFilesystem(fs: WorkspaceFilesystemLike, ms: number): WorkspaceFilesystemLike {
  return new Proxy({} as WorkspaceFilesystemLike, {
    get(_, key) {
      const member = Reflect.get(fs, key, fs);
      if (typeof member !== 'function') return member;
      return (...args: unknown[]) => {
        const result = Reflect.apply(member, fs, args) as Promise<unknown>;
        if (key === 'readFile') {
          return within(
            result as ReturnType<WorkspaceFilesystemLike['readFile']>,
            ms,
            (body, reason) => {
              if (typeof body !== 'string') return body.cancel(reason);
            }
          );
        }
        return key === 'writeFile' && args[1] instanceof ReadableStream
          ? result
          : within(result, ms);
      };
    },
  });
}
