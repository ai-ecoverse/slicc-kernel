import { longParent, overPath } from '../../fs/limits.ts';
import { JsCallError } from './js-kernel.ts';

type Check = (path: string) => void | Promise<void>;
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

export function limitOperation<F extends Operation>(name: string, fn: F, check: Check): F {
  return ((...args: never[]) => {
    for (const path of operands(name, args)) {
      if (overPath(path)) tooLong(path);
      const prefix = longParent(path);
      if (prefix !== undefined) {
        const result = check(prefix + '.');
        if (result !== undefined) return result.then(() => tooLong(path));
        tooLong(path);
      }
    }
    return fn(...args);
  }) as F;
}

export function limitFilesystem<T extends object>(ops: T, check: Check): T {
  return Object.fromEntries(
    Object.entries(ops).map(([name, fn]) => [name, limitOperation(name, fn as Operation, check)])
  ) as T;
}
