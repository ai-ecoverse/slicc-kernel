import type { EnvDefault } from './commands.ts';

export class CatalogPathError extends Error {
  readonly code = 'EACCES';
  constructor() {
    super('invalid catalog environment path');
  }
}

export interface PackageDefault {
  pkg: string;
  value: string;
}

export type CatalogEnv = Record<string, EnvDefault | PackageDefault>;

type Env = Readonly<Record<string, string>>;

const REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const TEMP_DIR = /(?:^|_)(?:TMPDIR|TMP|TEMP)$/;
const SEARCH_PATH = /(?:PATH|_DIRS)$|^(?:PERL5LIB|PERLLIB|RUBYLIB)$/;
const OTHER_LIST = /^(?:ERL_LIBS|R_LIBS|KUBECONFIG|SSL_CERT_DIR|GIT_ALTERNATE_OBJECT_DIRECTORIES)$/;

export function pathDefault(key: string, value: string): boolean {
  return SEARCH_PATH.test(key) || value.includes('/');
}

function expanded(value: string, seen: Env): string | undefined {
  let missing = false;
  const out = value.replace(REFERENCE, (_, key: string) => {
    const part = Object.hasOwn(seen, key) ? seen[key] : undefined;
    if (part === undefined) missing = true;
    return part ?? '';
  });
  return missing ? undefined : out;
}

function partsOf(key: string, value: string, pkg: string): string[] {
  const list = SEARCH_PATH.test(key);
  const parts = list ? value.split(':') : [value];
  if (value.includes('\0') || parts.some((part) => part.split('/').includes('..')))
    throw new CatalogPathError();
  return parts.map((part) => {
    if (part.startsWith('/')) return part;
    if (list && pkg.includes(':')) throw new CatalogPathError();
    return part ? `${pkg}/${part.replace(/^\.\//, '')}` : pkg;
  });
}

export function expandDefaults(
  defaults: CatalogEnv | undefined,
  seen: Env
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, entry] of Object.entries(defaults ?? {})) {
    if (typeof entry !== 'string' && 'literal' in entry) {
      env[key] = entry.literal;
      continue;
    }
    const value = expanded(typeof entry === 'string' ? entry : entry.value, seen);
    if (value !== undefined)
      env[key] = typeof entry === 'string' ? value : partsOf(key, value, entry.pkg).join(':');
  }
  return env;
}

function pathProof(
  entry: PackageDefault,
  value: string,
  paths: string[],
  present: Map<string, boolean>
) {
  const [first] = paths;
  if (paths.length === 1 && first !== undefined && value === entry.value)
    return present.get(first) ? first : entry;
  return [value, paths.map((path) => [path, present.get(path)])];
}

export async function planDefaults(
  defaults: CatalogEnv,
  seen: Env,
  inherited: Env | undefined,
  exists: (path: string) => Promise<boolean>,
  unset: readonly string[] = []
) {
  const env: Record<string, string> = {};
  const proof: Record<string, unknown> = {};
  const present = new Map<string, boolean>();
  const tempOnly = new Map<string, boolean>();
  let uncertain = false;
  for (const [key, entry] of Object.entries(defaults)) {
    if (unset.includes(key) || (inherited && Object.hasOwn(inherited, key))) continue;
    if (typeof entry !== 'string' && 'literal' in entry) {
      env[key] = entry.literal;
      proof[key] = entry;
      uncertain ||= SEARCH_PATH.test(key) || OTHER_LIST.test(key);
      continue;
    }
    if (typeof entry === 'string') {
      const value = expanded(entry, seen);
      if (value !== undefined) env[key] = value;
      proof[key] = entry;
      continue;
    }
    if (!inherited && entry.value.includes('${')) {
      uncertain = true;
      continue;
    }
    const value = expanded(entry.value, seen);
    if (value === undefined) continue;
    const paths = partsOf(key, value, entry.pkg);
    env[key] = paths.join(':');
    for (const path of paths) {
      if (!present.has(path)) present.set(path, await exists(path));
      tempOnly.set(path, TEMP_DIR.test(key) && tempOnly.get(path) !== false);
    }
    proof[key] = pathProof(entry, value, paths, present);
  }
  return { env, proof, paths: tempOnly, uncertain };
}
