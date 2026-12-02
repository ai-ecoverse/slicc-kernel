addToLibrary({
  __syscall_umask: (mask) => {
    const old = Module.sliccUmask ?? 0o022;
    Module.sliccUmask = mask & 0o777;
    return old;
  },
});
