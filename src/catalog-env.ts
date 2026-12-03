export class CatalogPathError extends Error {
  readonly code = 'EACCES';
  constructor() {
    super('invalid catalog environment path');
  }
}

export type Separator = ':' | ';' | ' ';

export interface PackageDefault {
  pkg: string;
  value: string;
  separator?: Separator;
  dotOnly?: true;
}

export interface LiteralDefault {
  literal: string;
}

export type EnvDefault = string | LiteralDefault | PackageDefault;
export type CatalogEnv = Record<string, EnvDefault>;

type Env = Readonly<Record<string, string>>;

const REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const TEMP_DIR = /(?:^|_)(?:TMPDIR|TMP|TEMP)$/;
const SEARCH_PATH = /(?:PATH|_DIRS)$|^(?:PERL5LIB|PERLLIB|RUBYLIB)$/;
const LUA_LIST = /^LUA_C?PATH(?:_[0-9]+_[0-9]+)?$/;
const OTHER_LIST =
  /^(?:ERL_LIBS|R_LIBS(?:_USER|_SITE)?|KUBECONFIG|SSL_CERT_DIR|GIT_ALTERNATE_OBJECT_DIRECTORIES)$/;

function explicitList(key: string): Separator | undefined {
  if (LUA_LIST.test(key)) return ';';
  if (key === 'TCLLIBPATH') return ' ';
  return OTHER_LIST.test(key) ? ':' : undefined;
}

function dot(value: string): boolean {
  return value === '.' || value === '..';
}

export function pathDefault(key: string, value: string): boolean {
  return (
    SEARCH_PATH.test(key) || explicitList(key) !== undefined || value.includes('/') || dot(value)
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

function separatorFor(key: string, value: string, declared?: Separator): Separator | undefined {
  const explicit = explicitList(key);
  const known = explicit ?? (SEARCH_PATH.test(key) ? ':' : undefined);
  if (declared && known && declared !== known) throw new CatalogPathError();
  if (!declared && explicit && value.includes(explicit)) throw new CatalogPathError();
  return declared ?? known;
}

function partsOf(key: string, value: string, entry: PackageDefault) {
  const { pkg } = entry;
  const separator = separatorFor(key, value, entry.separator);
  if (value.includes('\0') || (separator && pkg.includes(separator))) throw new CatalogPathError();
  if (key === 'TCLLIBPATH' && /[^\S ]|[{}"\\]/.test(value + pkg)) throw new CatalogPathError();
  const parts = separator ? value.split(separator) : [value];
  const paths = parts.map((part) => {
    if (part.split('/').includes('..')) throw new CatalogPathError();
    if (part.startsWith('/')) return part;
    return !part || part === '.' ? pkg : `${pkg}/${part.replace(/^\.\//, '')}`;
  });
  return { text: paths.join(separator ?? ''), paths, separator };
}

function display(key: string, entry: EnvDefault, seen: Env): string | undefined {
  if (typeof entry === 'string') return expanded(entry, seen);
  if ('literal' in entry) return entry.literal;
  const value = expanded(entry.value, seen);
  if (value === undefined || (entry.dotOnly && !dot(value))) return value;
  return partsOf(key, value, entry).text;
}

export function expandDefaults(
  defaults: CatalogEnv | undefined,
  seen: Env,
  inherited?: Env,
  unset: readonly string[] = []
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, entry] of Object.entries(defaults ?? {})) {
    if (unset.includes(key) || (inherited && Object.hasOwn(inherited, key))) continue;
    const value = display(key, entry, seen);
    if (value !== undefined) env[key] = value;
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
  if (!entry.separator && paths.length === 1 && first !== undefined && value === entry.value)
    return present.get(first) ? first : entry;
  const evidence = paths.map((path) => [path, present.get(path)]);
  return entry.separator ? [entry.separator, value, evidence] : [value, evidence];
}

class PathPlan {
  readonly env: Record<string, string> = {};
  readonly proof: Record<string, unknown> = {};
  readonly paths = new Map<string, boolean>();
  readonly search = new Set<string>();
  uncertain = false;
  private readonly present = new Map<string, boolean>();

  async add(
    key: string,
    entry: EnvDefault,
    seen: Env,
    listing: boolean,
    exists: (path: string) => Promise<boolean>
  ) {
    if (typeof entry === 'string' || 'literal' in entry) {
      const value = display(key, entry, seen);
      if (value !== undefined) this.env[key] = value;
      this.proof[key] = entry;
      this.uncertain ||= typeof entry !== 'string' && pathDefault(key, '');
      return;
    }
    if (listing && entry.value.includes('${')) {
      this.uncertain ||= !entry.dotOnly;
      return;
    }
    const value = expanded(entry.value, seen);
    if (entry.dotOnly) this.proof[key] = entry.value;
    if (value === undefined) return;
    if (entry.dotOnly && !dot(value)) {
      this.env[key] = value;
      return;
    }
    const { text, paths, separator } = partsOf(key, value, entry);
    this.env[key] = text;
    for (const path of paths) {
      if (!this.present.has(path)) this.present.set(path, await exists(path));
      this.paths.set(path, !separator && TEMP_DIR.test(key) && this.paths.get(path) !== false);
      if (separator) this.search.add(path);
    }
    this.proof[key] = pathProof(entry, value, paths, this.present);
  }
}

export async function planDefaults(
  defaults: CatalogEnv,
  seen: Env,
  inherited: Env | undefined,
  exists: (path: string) => Promise<boolean>,
  unset: readonly string[] = []
) {
  const plan = new PathPlan();
  for (const [key, entry] of Object.entries(defaults)) {
    if (unset.includes(key) || (inherited && Object.hasOwn(inherited, key))) continue;
    await plan.add(key, entry, seen, !inherited, exists);
  }
  return plan;
}
