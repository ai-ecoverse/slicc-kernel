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

export type CatalogEnv = Record<string, string | PackageDefault>;

type Env = Readonly<Record<string, string>>;

const REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const SEARCH_PATH = /(?:PATH|_DIRS)$|^(?:PERL5LIB|PERLLIB|RUBYLIB)$/;

export function pathDefault(key: string, value: string): boolean {
  return (
    SEARCH_PATH.test(key) || value.includes(':') || value.includes('/') || value.includes('${')
  );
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
  if (value.split(/[:/]/).includes('..') || value.includes('\0')) throw new CatalogPathError();
  const list = SEARCH_PATH.test(key) || value.includes(':');
  if (!list && !value.includes('/')) return [];
  const parts = list ? value.split(':') : [value];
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
    const value = expanded(typeof entry === 'string' ? entry : entry.value, seen);
    if (value !== undefined)
      env[key] =
        typeof entry === 'string' ? value : partsOf(key, value, entry.pkg).join(':') || value;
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
  let uncertain = false;
  for (const [key, entry] of Object.entries(defaults)) {
    if (unset.includes(key) || (inherited && Object.hasOwn(inherited, key))) continue;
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
    env[key] = paths.length ? paths.join(':') : value;
    for (const path of paths) if (!present.has(path)) present.set(path, await exists(path));
    proof[key] = pathProof(entry, value, paths, present);
  }
  return { env, proof, paths: [...present.keys()], uncertain };
}
