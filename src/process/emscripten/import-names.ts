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
]);

function syscall(name: string): string | undefined {
  const match = /^_{1,3}syscall_(\w+)$/.exec(name);
  return match?.[1];
}

const RUNTIME =
  /^(?:_*(?:emscripten_|slicc_|invoke_|llvm_|__cxa_|__assert_|__call_|__pthread_)\w+|_?\w+_js|__resumeException|__throw_exception_with_stack_trace|_?(?:exit|getaddrinfo|strptime))$/;
const WASI = /^(?:args_|clock_|environ_|fd_|path_|proc_|random_|sched_|sock_|poll_)\w+$/;

export function identifyPathImports(
  module: WebAssembly.Module,
  imports: WebAssembly.Imports,
  handlers: KernelImports = {}
): KernelImports {
  const known = new Set(
    Object.entries(handlers)
      .filter(([name, v]) => Object.hasOwn(LITERALS, name) && typeof v === 'function')
      .map(([, v]) => v)
  );
  const result = { ...handlers };
  for (const imp of WebAssembly.Module.imports(module)) {
    if (imp.kind !== 'function') continue;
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
    if (known.has(fn) || RUNTIME.test(imp.name) || RUNTIME.test(fn.name)) continue;
    if (imp.module === 'wasi_snapshot_preview1' && WASI.test(imp.name)) continue;
    throw new Error(`slicc-kernel cannot verify the mounted glue import ${imp.module}.${imp.name}`);
  }
  return result;
}
