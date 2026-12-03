import { type KernelImports, LITERALS } from '../process-fds.ts';

const CREATIONS: ReadonlySet<string> = new Set([
  'open',
  'mkdir',
  'mknod',
  'rename',
  'link',
  'symlink',
  'openat',
  'mkdirat',
  'mknodat',
  'renameat',
  'renameat2',
  'linkat',
  'symlinkat',
  'fchmodat',
  'fchmodat2',
  'fchownat',
]);

function syscall(name: string): string | undefined {
  const match = /^_{1,3}syscall_(\w+)$/.exec(name);
  return match?.[1];
}

function descriptive(name: string): boolean {
  const id = name.replace(/^bound /, '').replace(/^[_$]+/, '');
  return id.length > 2 && /[A-Za-z]/.test(id) && !/^sys(?:call\d|_)/.test(id);
}

export function identifyPathImports(
  module: WebAssembly.Module,
  imports: WebAssembly.Imports,
  handlers: KernelImports = {},
  pathImports?: readonly boolean[]
): KernelImports {
  const known = new Set(
    Object.entries(handlers)
      .filter(([name, v]) => Object.hasOwn(LITERALS, name) && typeof v === 'function')
      .map(([, v]) => v)
  );
  const result = { ...handlers };
  let index = 0;
  for (const imp of WebAssembly.Module.imports(module)) {
    if (imp.kind !== 'function') continue;
    const candidate = pathImports?.[index++] !== false;
    const fn = imports[imp.module]?.[imp.name];
    if (typeof fn !== 'function') continue;
    const field = syscall(imp.name);
    const handler = syscall(fn.name);
    if (field && handler && field !== handler && (CREATIONS.has(field) || CREATIONS.has(handler)))
      throw new Error(`slicc-kernel cannot verify the glue's __syscall_${field} binding`);
    const name = field ?? handler;
    if (name && CREATIONS.has(name)) {
      const key = name as keyof KernelImports;
      if (!field && result[key] && result[key] !== fn)
        throw new Error(`slicc-kernel cannot verify the glue's __syscall_${name} binding`);
      result[key] ??= fn;
      continue;
    }
    if (name) continue;
    if (!candidate || known.has(fn) || descriptive(imp.name) || descriptive(fn.name)) continue;
    throw new Error(`slicc-kernel cannot verify the mounted glue import ${imp.module}.${imp.name}`);
  }
  return result;
}
