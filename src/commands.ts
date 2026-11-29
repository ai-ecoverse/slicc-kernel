import { parseVersion, satisfies } from './fs/engines.ts';
import { type KernelFs, resolvePath } from './fs/types.ts';
import { KERNEL_VERSION } from './version.ts';

export type Abi = 'emscripten' | 'wasi' | 'js';

export interface Command {
  name: string;
  abi: Abi;
  glue: string;
  wasm: string;
  argv0: string;
  argv0Path?: boolean;
  argv0Fixed?: true;
  preopenRoot?: boolean;
  args?: string[];
  env?: Record<string, string>;
  unset?: string[];
  script?: string;
  bin?: true;
  dependency?: true;
  imports?: string;
  refused?: string;
  shows?: string;
  origin?: { abi: string; glue: string; wasm: string; variants?: string[]; script?: true };
  variants?: CommandVariant[];
}

export interface CommandVariant {
  env: Record<string, string>;
  wasm: string;
}

interface CommandEntry {
  abi?: unknown;
  glue?: unknown;
  wasm?: unknown;
  argv0?: unknown;
  argv0Path?: unknown;
  preopenRoot?: unknown;
  args?: unknown;
  env?: unknown;
  script?: unknown;
  imports?: unknown;
  module?: unknown;
  variants?: unknown;
}

interface Manifest {
  name?: unknown;
  version?: unknown;
  engines?: unknown;
  bin?: unknown;
  slicc?: {
    abi?: unknown;
    commands?: unknown;
    env?: unknown;
    filesystems?: unknown;
    binfmt?: unknown;
    replaces?: unknown;
  };
}

const NAME = /^[A-Za-z0-9._+-]+$/;
const COMMAND_NAME = /^[^/\s\p{Cc}]+$/u;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PACKAGE = /\$\{package\}/g;

function commandName(name: string): boolean {
  return COMMAND_NAME.test(name) && name.isWellFormed() && name !== '.' && name !== '..';
}

function inside(pkg: string, rel: unknown): string | undefined {
  if (typeof rel !== 'string' || rel === '') return undefined;
  const clean = rel.replace(/^\.\//, '');
  if (clean.startsWith('/') || clean.split('/').includes('..')) return undefined;
  return `${pkg}/${clean}`;
}

type ManifestEnv = Record<string, string | null>;

function envOf(pkg: string, raw: unknown): ManifestEnv {
  const env: ManifestEnv = {};
  if (!raw || typeof raw !== 'object') return env;
  for (const [key, value] of Object.entries(raw)) {
    if (!ENV_KEY.test(key)) continue;
    if (typeof value === 'string') env[key] = value.replace(PACKAGE, pkg);
    else if (value === null) env[key] = null;
  }
  return env;
}

function envFields(merged: ManifestEnv): { env?: Record<string, string>; unset?: string[] } {
  const env: Record<string, string> = {};
  const unset: string[] = [];
  for (const [key, value] of Object.entries(merged)) {
    if (value === null) unset.push(key);
    else env[key] = value;
  }
  return {
    ...(Object.keys(env).length > 0 ? { env } : {}),
    ...(unset.length > 0 ? { unset } : {}),
  };
}

function argsOf(pkg: string, raw: unknown): string[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  if (!raw.every((arg) => typeof arg === 'string')) return undefined;
  return raw.map((arg) => arg.replace(PACKAGE, pkg));
}

const warnedVariants = new Set<string>();

function variantOf(pkg: string, raw: unknown): CommandVariant | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const { env, wasm } = raw as { env?: unknown; wasm?: unknown };
  const path = inside(pkg, wasm);
  if (!path || !env || typeof env !== 'object' || Array.isArray(env)) return undefined;
  const pairs = Object.entries(env);
  if (pairs.length === 0) return undefined;
  if (!pairs.every(([key, value]) => ENV_KEY.test(key) && typeof value === 'string')) {
    return undefined;
  }
  return { env: Object.fromEntries(pairs) as Record<string, string>, wasm: path };
}

function variantsOf(pkg: string, name: string, raw: unknown): CommandVariant[] | undefined {
  if (raw === undefined) return undefined;
  const variants = Array.isArray(raw) ? raw.map((one) => variantOf(pkg, one)) : [undefined];
  if (variants.every((one) => one !== undefined)) {
    return variants.length > 0 ? (variants as CommandVariant[]) : undefined;
  }
  const key = `${pkg}:${name}:${JSON.stringify(raw)}`;
  if (!warnedVariants.has(key)) {
    warnedVariants.add(key);
    console.warn(`slicc-kernel: ${pkg}: ${name}: ignoring malformed "variants", running its wasm`);
  }
  return undefined;
}

export function variantFor(
  variants: readonly CommandVariant[] | undefined,
  env: Record<string, string>
): string | undefined {
  return variants?.find((one) =>
    Object.entries(one.env).every(([key, value]) => env[key] === value)
  )?.wasm;
}

function abiOf(raw: unknown, fallback: Abi): Abi | undefined {
  const abi = raw ?? fallback;
  return abi === 'emscripten' || abi === 'wasi' || abi === 'js' ? abi : undefined;
}

function commandOf(
  pkg: string,
  name: string,
  raw: CommandEntry,
  packageAbi: Abi,
  shared: ManifestEnv
): Command | undefined {
  const withEnv = envFields({ ...shared, ...envOf(pkg, raw.env) });
  const script = inside(pkg, raw.script);
  if (script) {
    return { name, abi: packageAbi, glue: script, wasm: script, argv0: name, script, ...withEnv };
  }
  const abi = abiOf(raw.abi, packageAbi);
  const fixed = typeof raw.argv0 === 'string' && raw.argv0 !== '';
  const argv0 = fixed ? (raw.argv0 as string) : name;
  const args = argsOf(pkg, raw.args);
  if (abi === 'js') {
    const module = inside(pkg, raw.module);
    if (!module) return undefined;
    return {
      name,
      abi,
      glue: module,
      wasm: module,
      argv0,
      ...(fixed ? { argv0Fixed: true as const } : {}),
      ...(raw.argv0Path === true ? { argv0Path: true } : {}),
      ...(args ? { args } : {}),
      ...withEnv,
    };
  }
  const wasm = inside(pkg, raw.wasm);
  const glue = abi === 'wasi' ? wasm : inside(pkg, raw.glue);
  if (!abi || !glue || !wasm) return undefined;
  const imports = abi === 'wasi' ? inside(pkg, raw.imports) : undefined;
  const variants = variantsOf(pkg, name, raw.variants);
  return {
    name,
    abi,
    glue,
    wasm,
    argv0,
    ...(fixed ? { argv0Fixed: true as const } : {}),
    ...(raw.argv0Path === true ? { argv0Path: true } : {}),
    ...(abi === 'wasi' && raw.preopenRoot === true ? { preopenRoot: true } : {}),
    ...(args ? { args } : {}),
    ...withEnv,
    ...(imports ? { imports } : {}),
    ...(variants ? { variants } : {}),
  };
}

export function commandsOf(pkg: string, manifest: Manifest): Command[] {
  const slicc = manifest.slicc;
  if (!slicc || typeof slicc !== 'object') return [];
  const packageAbi = abiOf(slicc.abi, 'emscripten');
  const entries = slicc.commands;
  if (!packageAbi || !entries || typeof entries !== 'object') return [];
  const shared = envOf(pkg, slicc.env);
  const out: Command[] = [];
  for (const [name, raw] of Object.entries(entries as Record<string, CommandEntry>)) {
    if (!commandName(name) || !raw || typeof raw !== 'object') {
      continue;
    }
    const command = commandOf(pkg, name, raw, packageAbi, shared);
    if (command) out.push(command);
  }
  return out;
}

async function withPackagePaths(fs: KernelFs, pkg: string, command: Command): Promise<Command> {
  if (!command.env) return command;
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(command.env)) {
    const path = !value.startsWith('/') && value.includes('/') && inside(pkg, value);
    env[key] = path && (await fs.exists(path)) ? path : value;
  }
  return { ...command, env };
}

async function packages(fs: KernelFs, modules: string): Promise<string[]> {
  const names = await fs.readdir(modules).catch(() => []);
  const packageNames: string[] = [];
  for (const name of names) {
    if (name.startsWith('.')) continue;
    if (!name.startsWith('@')) {
      packageNames.push(name);
      continue;
    }
    for (const inner of await fs.readdir(`${modules}/${name}`).catch(() => [])) {
      packageNames.push(`${name}/${inner}`);
    }
  }
  packageNames.sort();
  return packageNames.map((name) => `${modules}/${name}`);
}

export async function pnpmGlobalRoots(fs: KernelFs, home: string): Promise<string[]> {
  const roots: string[] = [];
  const global = `${home}/global`;
  for (const version of (await fs.readdir(global).catch(() => [])).sort()) {
    for (const group of (await fs.readdir(`${global}/${version}`).catch(() => [])).sort()) {
      const dir = `${global}/${version}/${group}`;
      const st = await fs.lstat(dir).catch(() => undefined);
      if (st?.isDirectory && (await fs.exists(`${dir}/node_modules`)))
        roots.push(`${dir}/node_modules`);
    }
  }
  return roots;
}

async function packagesIn(fs: KernelFs, roots: string | string[]): Promise<string[]> {
  const dirs: string[] = [];
  for (const root of typeof roots === 'string' ? [roots] : roots)
    dirs.push(...(await packages(fs, root)));
  return dirs;
}

function binEntries(manifest: Manifest): [string, unknown][] {
  const { bin, name } = manifest;
  if (typeof bin === 'string') {
    return typeof name === 'string' ? [[name.slice(name.lastIndexOf('/') + 1), bin]] : [];
  }
  return bin && typeof bin === 'object' ? Object.entries(bin) : [];
}

interface Found {
  path: string;
  file: boolean;
}

type Physical = (path: string) => Promise<Found | undefined>;

const MAX_HOPS = 40;

function physicalResolver(fs: KernelFs): Physical {
  const known = new Map<string, Promise<Found | undefined>>();
  const pending = new Set<string>();
  let hops = 0;
  const step = async (path: string): Promise<Found | undefined> => {
    if (path === '/') return { path, file: false };
    const slash = path.lastIndexOf('/');
    const parent = await resolve(path.slice(0, slash) || '/');
    if (parent === undefined) return undefined;
    const at = resolvePath(parent.path, path.slice(slash + 1));
    const st = await fs.lstat(at).catch(() => undefined);
    if (!st?.isSymbolicLink) return st ? { path: at, file: st.isFile === true } : undefined;
    const target = await fs.readlink(at).catch(() => undefined);
    if (target === undefined || ++hops > MAX_HOPS) return undefined;
    return resolve(resolvePath(parent.path, target));
  };
  const resolve = (path: string): Promise<Found | undefined> => {
    if (pending.has(path)) return Promise.resolve(undefined);
    let found = known.get(path);
    if (!found) {
      pending.add(path);
      found = step(path).finally(() => pending.delete(path));
      known.set(path, found);
    }
    return found;
  };
  return (path) => {
    hops = 0;
    return resolve(path);
  };
}

async function binCommandsOf(
  physical: Physical,
  pkg: string,
  manifest: Manifest,
  taken: ReadonlySet<string>
): Promise<Command[]> {
  const entries = binEntries(manifest);
  if (entries.length === 0) return [];
  const home = (await physical(pkg))?.path;
  const out: Command[] = [];
  for (const [name, rel] of entries) {
    if (taken.has(name) || !commandName(name)) continue;
    const script = inside(pkg, rel);
    if (!script) continue;
    const real = await physical(script);
    if (!real?.file || !real.path.startsWith(`${home}/`)) continue;
    out.push({
      name,
      abi: 'emscripten',
      glue: script,
      wasm: script,
      argv0: name,
      script,
      bin: true,
    });
  }
  return out;
}

export function engineRefusal(manifest: Manifest, kernel: string): string | undefined {
  const engines = manifest.engines as Record<string, unknown> | null | undefined;
  const range = engines && typeof engines === 'object' ? engines['slicc-kernel'] : undefined;
  const running = parseVersion(kernel);
  if (typeof range !== 'string' || !running || running.slice(0, 3).every((n) => n === 0)) {
    return undefined;
  }
  const fits = satisfies(kernel, range);
  if (fits) return undefined;
  const who = `${String(manifest.name ?? '?')}@${String(manifest.version ?? '?')}`;
  return fits === false
    ? `${who} needs slicc-kernel ${range}; this kernel is ${kernel}`
    : `${who} has an engines.slicc-kernel range this kernel can't read: ${JSON.stringify(range)}`;
}

const PACKAGE_NAME = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;

function replacesOf(manifest: Manifest): string[] {
  const replaces = manifest.slicc?.replaces;
  if (!Array.isArray(replaces)) return [];
  return replaces.every((name) => typeof name === 'string' && PACKAGE_NAME.test(name))
    ? replaces
    : [];
}

interface Provided {
  name: string;
  pkg: string;
  replaces: string[];
  commands: Command[];
  dependency: boolean;
}

async function directInstalls(fs: KernelFs, root: string): Promise<Set<string> | undefined> {
  try {
    const project = root.slice(0, root.lastIndexOf('/'));
    const { dependencies } = JSON.parse(await fs.readFile(`${project}/package.json`));
    return new Set(Object.keys(dependencies ?? {}));
  } catch {
    return undefined;
  }
}

async function tierPackages(
  fs: KernelFs,
  physical: Physical,
  roots: string[],
  bins: boolean,
  kernel: string,
  global: ReadonlySet<string>
): Promise<Provided[]> {
  const out: Provided[] = [];
  for (const root of roots) {
    const direct = global.has(root) ? await directInstalls(fs, root) : undefined;
    for (const pkg of await packages(fs, root)) {
      let manifest: Manifest;
      try {
        manifest = JSON.parse(await fs.readFile(`${pkg}/package.json`));
      } catch {
        continue;
      }
      const own = commandsOf(pkg, manifest);
      const named = new Set(own.map((command) => command.name));
      const extra = bins ? await binCommandsOf(physical, pkg, manifest, named) : [];
      const refused = engineRefusal(manifest, kernel);
      const name = pkg.slice(root.length + 1);
      const dependency = direct?.has(name) === false;
      const marks = { ...(refused ? { refused } : {}), ...(dependency ? { dependency } : {}) };
      out.push({
        name,
        pkg,
        replaces: replacesOf(manifest),
        commands: [...own, ...extra].map((command) => ({ ...command, ...marks })),
        dependency,
      });
    }
  }
  return out;
}

function winners(tier: Provided[]): Map<string, { pkg: string; command: Command }> {
  const providers = new Map<string, Provided[]>();
  for (const entry of tier) {
    for (const command of entry.commands) {
      const list = providers.get(command.name) ?? [];
      if (!list.includes(entry)) list.push(entry);
      providers.set(command.name, list);
    }
  }
  const out = new Map<string, { pkg: string; command: Command }>();
  for (const [name, list] of providers) {
    const kept = list.filter(
      (entry) => !list.some((other) => other !== entry && other.replaces.includes(entry.name))
    );
    const entry = kept[0] ?? (list[0] as Provided);
    const command = entry.commands.find((c) => c.name === name) as Command;
    out.set(name, { pkg: entry.pkg, command });
  }
  return out;
}

export async function scanCommands(
  fs: KernelFs,
  modules: string | (string | string[])[],
  binsFrom = Number.POSITIVE_INFINITY,
  kernel = KERNEL_VERSION,
  refused?: Command[],
  global: ReadonlySet<string> = new Set()
): Promise<Map<string, Command>> {
  const found = new Map<string, Command>();
  const physical = physicalResolver(fs);
  const tiers = (typeof modules === 'string' ? [modules] : modules).map((tier) =>
    typeof tier === 'string' ? [tier] : tier
  );
  const take = async (tier: Provided[]) => {
    for (const [name, { pkg, command }] of winners(tier)) {
      if (!found.has(name)) found.set(name, await withPackagePaths(fs, pkg, command));
    }
  };
  const dependencies: Provided[][] = [];
  for (const [index, roots] of tiers.entries()) {
    const tier = await tierPackages(fs, physical, roots, index >= binsFrom, kernel, global);
    if (refused) refused.push(...tier.flatMap((entry) => entry.commands.filter((c) => c.refused)));
    await take(tier.filter((entry) => !entry.dependency));
    dependencies.push(tier.filter((entry) => entry.dependency));
  }
  for (const tier of dependencies) await take(tier);
  if (!found.has('sh') && found.has('bash')) {
    found.set('sh', { ...(found.get('bash') as Command), name: 'sh', argv0: 'sh' });
  }
  return found;
}

export async function scanFilesystems(
  fs: KernelFs,
  modules: string | string[]
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for (const pkg of await packagesIn(fs, modules)) {
    let manifest: Manifest;
    try {
      manifest = JSON.parse(await fs.readFile(`${pkg}/package.json`));
    } catch {
      continue;
    }
    const declared = manifest.slicc?.filesystems;
    if (!declared || typeof declared !== 'object') continue;
    for (const [type, entry] of Object.entries(declared)) {
      const module = inside(pkg, (entry as { module?: unknown } | null)?.module);
      if (NAME.test(type) && module && !found.has(type)) found.set(type, module);
    }
  }
  return found;
}

const SUFFIX = /^\.[A-Za-z0-9_+-][A-Za-z0-9._+-]*$/;
const RULE = /^[a-z][a-z0-9-]*$/;
const HEX = /^(?:[0-9a-fA-F]{2})+$/;
export const MAGIC_MAX = 128;

export interface MagicRule {
  name: string;
  offset: number;
  magic: Uint8Array;
  mask: Uint8Array;
  command: string;
  preserveArgv0: boolean;
}

export type Binfmts = Map<string, string> & { magic?: MagicRule[] };

export interface BinfmtMatch {
  key: string;
  command: string;
  preserveArgv0: boolean;
}

function hexBytes(text: unknown): Uint8Array | undefined {
  if (typeof text !== 'string' || !HEX.test(text)) return undefined;
  return Uint8Array.from(text.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
}

export function magicRule(name: string, declared: unknown): MagicRule | undefined {
  if (!RULE.test(name) || !declared || typeof declared !== 'object') return undefined;
  const rule = declared as Record<string, unknown>;
  const magic = hexBytes(rule.magic);
  const offset = rule.offset ?? 0;
  if (!magic || typeof rule.command !== 'string' || !NAME.test(rule.command)) return undefined;
  if (!Number.isInteger(offset) || (offset as number) < 0) return undefined;
  if ((offset as number) + magic.length > MAGIC_MAX) return undefined;
  const mask =
    rule.mask === undefined ? new Uint8Array(magic.length).fill(0xff) : hexBytes(rule.mask);
  if (!mask || mask.length !== magic.length) return undefined;
  return {
    name,
    offset: offset as number,
    magic,
    mask,
    command: rule.command,
    preserveArgv0: rule.preserveArgv0 === true,
  };
}

export function magicMatches(rule: MagicRule, head: Uint8Array): boolean {
  if (head.length < rule.offset + rule.magic.length) return false;
  return rule.magic.every(
    (byte, i) =>
      ((head[rule.offset + i] as number) & (rule.mask[i] as number)) ===
      (byte & (rule.mask[i] as number))
  );
}

function binfmtEntry(key: string, value: unknown): string | MagicRule | undefined {
  if (SUFFIX.test(key)) return typeof value === 'string' && NAME.test(value) ? value : undefined;
  return magicRule(key, value);
}

function addBinfmt(
  into: { found: Binfmts; magic: MagicRule[]; owners: Map<string, string> },
  pkg: string,
  key: string,
  entry: string | MagicRule,
  warn: (message: string) => void
): void {
  const target = typeof entry === 'string' ? entry : entry.command;
  const owner = into.owners.get(key);
  if (owner === undefined) {
    if (typeof entry === 'string') into.found.set(key, entry);
    else into.magic.push(entry);
    into.owners.set(key, pkg);
    return;
  }
  const had = into.found.get(key) ?? into.magic.find((rule) => rule.name === key)?.command;
  if (had !== target)
    warn(`binfmt ${key}: ${owner} maps it to ${had}, so ${pkg}'s ${target} is ignored`);
}

export async function scanBinfmts(
  fs: KernelFs,
  modules: string | string[],
  warn: (message: string) => void = () => {},
  owners = new Map<string, string>()
): Promise<Binfmts> {
  const into = { found: new Map<string, string>() as Binfmts, magic: [] as MagicRule[], owners };
  for (const pkg of await packagesIn(fs, modules)) {
    let manifest: Manifest;
    try {
      manifest = JSON.parse(await fs.readFile(`${pkg}/package.json`));
    } catch {
      continue;
    }
    const declared = manifest.slicc?.binfmt;
    if (!declared || typeof declared !== 'object') continue;
    for (const [key, value] of Object.entries(declared)) {
      const entry = binfmtEntry(key, value);
      if (entry !== undefined) addBinfmt(into, pkg, key, entry, warn);
    }
  }
  if (into.magic.length > 0) into.found.magic = into.magic;
  return into.found;
}

export function binfmtFor(
  binfmts: Binfmts,
  path: string,
  head?: Uint8Array
): BinfmtMatch | undefined {
  const rule = head && binfmts.magic?.find((r) => magicMatches(r, head));
  if (rule) return { key: rule.name, command: rule.command, preserveArgv0: rule.preserveArgv0 };
  const suffix = binfmtSuffix(binfmts, path);
  const command = suffix === undefined ? undefined : binfmts.get(suffix);
  return command === undefined || suffix === undefined
    ? undefined
    : { key: suffix, command, preserveArgv0: false };
}

export function binfmtSuffix(
  binfmts: ReadonlyMap<string, string>,
  path: string
): string | undefined {
  const name = path.slice(path.lastIndexOf('/') + 1);
  let best: string | undefined;
  for (const suffix of binfmts.keys()) {
    if (name.length > suffix.length && name.endsWith(suffix)) {
      if (best === undefined || suffix.length > best.length) best = suffix;
    }
  }
  return best;
}

export function binfmtOf(binfmts: Binfmts, path: string): string | undefined {
  return binfmtFor(binfmts, path)?.command;
}
