const ALIAS =
  /^\/(?:\.\/)*(?:dev\/(?:\.\/)*(?:(stdin|stdout|stderr)|fd\/(?:\.\/)*(\d+))|proc\/(?:\.\/)*(self|[1-9]\d*)\/(?:\.\/)*fd\/(?:\.\/)*(\d+))(\/.*)?$/s;
const STDIO = ['stdin', 'stdout', 'stderr'];

export function descriptorPath(
  path: string,
  cwd: string,
  pid?: number
): { fd: number; tail: string } | undefined {
  const at = path.startsWith('/') ? path : `${cwd}/${path}`;
  const match = ALIAS.exec(at.replace(/\/{2,}/g, '/'));
  if (!match || (match[3] && match[3] !== 'self' && Number(match[3]) !== pid)) return undefined;
  const fd = match[1] ? STDIO.indexOf(match[1]) : Number(match[2] ?? match[4]);
  return { fd, tail: match[5] ?? '' };
}
