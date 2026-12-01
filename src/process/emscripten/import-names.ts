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

const NON_CREATING = new Set(
  'access chdir chmod chown chown32 dup dup2 dup3 faccessat fadvise64 fchdir fchmod fchmodat fchmodat2 fchown fchown32 fchownat fcntl fcntl64 fdatasync flock fstat fstat64 fstatfs64 fsync ftruncate ftruncate64 getcwd getdents64 getpid getppid ioctl lchown32 lstat lstat64 newfstatat pipe pipe2 poll pread64 pselect6 pwrite64 readlink readlinkat rmdir select stat stat64 statfs64 truncate truncate64 umask uname unlink unlinkat utime utimensat'.split(
    ' '
  )
);

function syscall(name: string): string | undefined {
  const match = /^_{1,3}syscall_(\w+)$/.exec(name);
  return match?.[1];
}

const RUNTIME =
  /^(?:_*(?:emscripten_|slicc_|invoke_|__cxa_|__assert_|__call_|__pthread_)\w+|_?(?:exit|getaddrinfo|strptime)|_(?:abort|gmtime|localtime|mktime|mmap|poll|setitimer|timegm|tzset)_js)$/;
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
    const name = syscall(imp.name) ?? syscall(fn.name);
    if (name && CREATIONS.has(name)) {
      const key = name as keyof KernelImports;
      if (result[key] && result[key] !== fn)
        throw new Error(`slicc-kernel cannot verify the glue's __syscall_${name} binding`);
      result[key] = fn;
      continue;
    }
    if (name && NON_CREATING.has(name)) continue;
    if (known.has(fn) || RUNTIME.test(imp.name) || RUNTIME.test(fn.name)) continue;
    if (imp.module === 'wasi_snapshot_preview1' && WASI.test(imp.name)) continue;
    throw new Error(`slicc-kernel cannot verify the mounted glue import ${imp.module}.${imp.name}`);
  }
  return result;
}
