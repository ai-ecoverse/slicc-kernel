import { longParent, overPath } from '../../fs/limits.ts';
import { JsCallError } from './js-kernel.ts';

type Check = (prefix: string, create?: { mode?: number }) => void | Promise<void>;
type Operation = (...args: never[]) => unknown;

function operands(name: string, args: readonly unknown[]): string[] {
  const a = args[0] as string;
  if (name === 'symlink') {
    if (overPath(a)) throw new JsCallError('ENAMETOOLONG', a);
    return [args[1] as string];
  }
  return name === 'link' || name === 'rename' ? [a, args[1] as string] : [a];
}

function tooLong(path: string): never {
  throw new JsCallError('ENAMETOOLONG', path);
}

function absent(error: unknown): false {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return false;
  throw error;
}

function checkPrefix(
  name: string,
  path: string,
  prefix: string,
  check: Check,
  options?: { recursive?: boolean; mode?: number }
) {
  const create = name === 'mkdir' && options?.recursive !== false ? (options ?? {}) : undefined;
  try {
    const result = check(prefix + '.', create);
    if (result !== undefined)
      return result.then(() => tooLong(path), name === 'exists' ? absent : undefined);
  } catch (err) {
    if (name === 'exists') return absent(err);
    throw err;
  }
  return tooLong(path);
}

export function limitOperation<F extends Operation>(
  name: string,
  fn: F,
  check: Check,
  async = false
): F {
  const run = (...args: never[]) => {
    const paths = operands(name, args);
    for (const path of paths) if (overPath(path)) tooLong(path);
    for (const path of paths) {
      const prefix = longParent(path);
      if (prefix !== undefined) return checkPrefix(name, path, prefix, check, args[1]);
    }
    return fn(...args);
  };
  return (async ? async (...args: never[]) => run(...args) : run) as F;
}

export function limitFilesystem<T extends object>(ops: T, check: Check, async = false): T {
  return Object.fromEntries(
    Object.entries(ops).map(([name, fn]) => [
      name,
      limitOperation(name, fn as Operation, check, async),
    ])
  ) as T;
}
