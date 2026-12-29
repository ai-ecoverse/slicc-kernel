const TEXTS: Readonly<Record<string, string>> = {
  EACCES: 'Permission denied',
  EDQUOT: 'Quota exceeded',
  EFBIG: 'File too large',
  EILSEQ: 'Illegal byte sequence',
  EINTR: 'Interrupted system call',
  EIO: 'I/O error',
  ENOENT: 'No such file or directory',
  ENOSPC: 'No space left on device',
  ENOTSUP: 'Not supported',
  EOPNOTSUPP: 'Not supported',
  EROFS: 'Read-only file system',
  ESTALE: 'Stale file handle',
};

export const errnoText = (code: string): string => TEXTS[code] ?? code;
