import {
  type EnvDefault,
  type LiteralDefault,
  type PackageDefault,
  pathDefault,
} from './catalog-env.ts';

export type { EnvDefault, LiteralDefault } from './catalog-env.ts';

import { parseVersion, satisfies } from './fs/engines.ts';
import { type KernelFs, resolvePath } from './fs/types.ts';
import { KERNEL_VERSION } from './version.ts';

export type Abi = 'emscripten' | 'wasi' | 'js';

export interface Command {
  manifests?: readonly string[];
  packageEnv?: Record<string, PackageDefault>;
  name: string;
  abi: Abi;
  glue: string;
  wasm: string;
  argv0: string;
  argv0Path?: boolean;
  argv0Fixed?: true;
  preopenRoot?: boolean;
  loopSignals?: boolean;
  args?: string[];
  env?: Record<string, EnvDefault>;
  unset?: string[];
  script?: string;
  bin?: true;
  dependency?: true;
  imports?: string;
  refused?: string;
  refusedManifest?: string;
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
  loopSignals?: unknown;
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

const INVALID_ENV = Symbol('invalid catalog environment default');
const INVALID_LIST = Symbol('invalid list');
type ManifestEnv = Record<string, EnvDefault | null | typeof INVALID_ENV | typeof INVALID_LIST>;

function listDefault(pkg: string, value: object): PackageDefault | typeof INVALID_LIST {
  const { list, separator } = value as { list?: unknown; separator?: unknown };
  if (
    Object.keys(value).length !== 2 ||
    !Object.hasOwn(value, 'list') ||
    !Object.hasOwn(value, 'separator') ||
    typeof list !== 'string' ||
    (separator !== ':' && separator !== ';' && separator !== ' ')
  )
    return INVALID_LIST;
  return { pkg, value: list.replace(PACKAGE, pkg), separator };
}

function isLiteral(value: unknown): value is LiteralDefault {
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.keys(value).length === 1 &&
    Object.hasOwn(value, 'literal') &&
    typeof (value as LiteralDefault).literal === 'string'
  );
}

function keyLabel(key: string): string {
  const prefix = key.slice(0, 80);
  const label = ENV_KEY.test(prefix)
    ? prefix
    : JSON.stringify(prefix).replace(
        /[^ -~]/g,
        (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`
      );
  return key.length > prefix.length ? `${label}…` : label;
}

function envOf(pkg: string, raw: unknown): ManifestEnv | string {
  const env: ManifestEnv = Object.create(null);
  if (raw === undefined) return env;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'env must be an object';
  for (const [key, value] of Object.entries(raw)) {
    if (!ENV_KEY.test(key)) return `invalid environment key ${keyLabel(key)}`;
    if (typeof value === 'string') env[key] = value.replace(PACKAGE, pkg);
    else if (value === null) env[key] = null;
    else if (isLiteral(value)) env[key] = { literal: value.literal };
    else if (typeof value === 'object' && ('list' in value || 'separator' in value))
      env[key] = listDefault(pkg, value);
    else env[key] = INVALID_ENV;
  }
  return env;
}

type CommandEnv = Pick<Command, 'env' | 'unset' | 'refused' | 'refusedManifest'>;

function envFields(
  pkg: string,
  shared: ManifestEnv | string,
  local: ManifestEnv | string
): CommandEnv {
  const refusal = (why: string) => ({ refused: `${pkg}: ${why}`, refusedManifest: pkg });
  if (typeof shared === 'string') return refusal(shared);
  if (typeof local === 'string') return refusal(local);
  const env: Record<string, EnvDefault> = Object.create(null);
  const unset: string[] = [];
  for (const [key, value] of Object.entries({ ...shared, ...local })) {
    if (value === INVALID_ENV) return refusal(`malformed environment default for ${keyLabel(key)}`);
    if (value === INVALID_LIST) return refusal(`malformed catalog path list for ${keyLabel(key)}`);
    if (value === null) unset.push(key);
    else env[key] = value;
  }
  return {
    ...(Object.keys(env).length > 0 ? { env: { ...env } } : {}),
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
  withEnv: CommandEnv
): Command | undefined {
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
    ...(abi === 'wasi' && raw.loopSignals === true ? { loopSignals: true } : {}),
    ...(args ? { args } : {}),
    ...withEnv,
    ...(imports ? { imports } : {}),
    ...(variants ? { variants } : {}),
  };
}

export function commandsOf(pkg: string, manifest: Manifest, engine?: string): Command[] {
  const slicc = manifest.slicc;
  if (!slicc || typeof slicc !== 'object') return [];
  const packageAbi = abiOf(slicc.abi, 'emscripten');
  const entries = slicc.commands;
  if (!packageAbi || !entries || typeof entries !== 'object') return [];
  const shared = envOf(pkg, engine ? undefined : slicc.env);
  const out: Command[] = [];
  for (const [name, raw] of Object.entries(entries as Record<string, CommandEntry>)) {
    if (!commandName(name) || !raw || typeof raw !== 'object') {
      continue;
    }
    const env = engine ? { refused: engine } : envFields(pkg, shared, envOf(pkg, raw.env));
    const command = commandOf(pkg, name, raw, packageAbi, env);
    if (command) out.push(command);
  }
  return out;
}

async function withPackagePaths(
  fs: KernelFs,
  pkg: string,
  command: Command,
  provenance: boolean
): Promise<Command> {
  if (!command.env) return command;
  const env: Record<string, EnvDefault> = {};
  if (provenance) {
    const packageEnv: Record<string, PackageDefault> = {};
    for (const [key, value] of Object.entries(command.env)) {
      if (typeof value !== 'string') continue;
      if (pathDefault(key, value)) packageEnv[key] = { pkg, value };
      else if (value.includes('${')) packageEnv[key] = { pkg, value, dotOnly: true };
    }
    return { ...command, packageEnv };
  }
  for (const [key, value] of Object.entries(command.env)) {
    if (typeof value !== 'string') {
      env[key] = value;
      continue;
    }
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
      const refused = engineRefusal(manifest, kernel);
      const own = commandsOf(pkg, manifest, refused);
      const named = new Set(own.map((command) => command.name));
      const extra = bins ? await binCommandsOf(physical, pkg, manifest, named) : [];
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

function providerInputs(
  inputs: Map<string, Set<string>>,
  tier: Provided[],
  global: ReadonlySet<string>
): void {
  for (const { pkg, name, commands } of tier) {
    const root = pkg.slice(0, -(name.length + 1));
    for (const command of commands) {
      const paths = inputs.get(command.name) ?? new Set<string>();
      paths.add(`${pkg}/package.json`);
      if (global.has(root)) paths.add(`${root.slice(0, root.lastIndexOf('/'))}/package.json`);
      inputs.set(command.name, paths);
    }
  }
}

export async function scanCommands(
  fs: KernelFs,
  modules: string | (string | string[])[],
  binsFrom = Number.POSITIVE_INFINITY,
  kernel = KERNEL_VERSION,
  refused?: Command[],
  global: ReadonlySet<string> = new Set(),
  provenance = false
): Promise<Map<string, Command>> {
  const found = new Map<string, Command>();
  const inputs = new Map<string, Set<string>>();
  const physical = physicalResolver(fs);
  const tiers = (typeof modules === 'string' ? [modules] : modules).map((tier) =>
    typeof tier === 'string' ? [tier] : tier
  );
  const take = async (tier: Provided[]) => {
    for (const [name, { pkg, command }] of winners(tier)) {
      if (!found.has(name)) found.set(name, await withPackagePaths(fs, pkg, command, provenance));
    }
  };
  const dependencies: Provided[][] = [];
  for (const [index, roots] of tiers.entries()) {
    const tier = await tierPackages(fs, physical, roots, index >= binsFrom, kernel, global);
    if (provenance) providerInputs(inputs, tier, global);
    if (refused) refused.push(...tier.flatMap((entry) => entry.commands.filter((c) => c.refused)));
    await take(tier.filter((entry) => !entry.dependency));
    dependencies.push(tier.filter((entry) => entry.dependency));
  }
  for (const tier of dependencies) await take(tier);
  if (provenance) {
    const shared = new Map<string, string[]>();
    for (const command of [...found.values(), ...(refused ?? [])]) {
      const paths = shared.get(command.name) ?? [...(inputs.get(command.name) as Set<string>)];
      shared.set(command.name, paths);
      command.manifests = paths;
    }
  }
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
const RESERVED = new Set(['status', 'register']);
export const BINFMT_MAGIC_MAX = 256;

export interface BinfmtRule {
  name: string;
  pkg: string;
  command: string;
  preserveArgv0: boolean;
  offset?: number;
  magic?: Uint8Array;
  mask?: Uint8Array;
}

function hexBytes(text: unknown): Uint8Array | undefined {
  if (typeof text !== 'string' || text.length > 2 * BINFMT_MAGIC_MAX || !HEX.test(text))
    return undefined;
  return Uint8Array.from(text.match(/../g) as string[], (pair) => Number.parseInt(pair, 16));
}

export function binfmtHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function magicRule(name: string, pkg: string, declared: unknown): BinfmtRule | undefined {
  if (!RULE.test(name) || RESERVED.has(name) || !declared || typeof declared !== 'object')
    return undefined;
  const rule = declared as Record<string, unknown>;
  const magic = hexBytes(rule.magic);
  const offset = rule.offset ?? 0;
  if (!magic || typeof rule.command !== 'string' || !NAME.test(rule.command)) return undefined;
  if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) return undefined;
  if (offset + magic.length > BINFMT_MAGIC_MAX) return undefined;
  const mask =
    rule.mask === undefined ? new Uint8Array(magic.length).fill(0xff) : hexBytes(rule.mask);
  if (mask?.length !== magic.length) return undefined;
  const preserveArgv0 = rule.preserveArgv0 === true;
  return { name, pkg, command: rule.command, preserveArgv0, offset, magic, mask };
}

export function magicMatches(rule: BinfmtRule, head: Uint8Array): boolean {
  const { magic, mask, offset = 0 } = rule;
  if (!magic || !mask || head.length < offset + magic.length) return false;
  return magic.every(
    (byte, i) => (((head[offset + i] as number) ^ byte) & (mask[i] as number)) === 0
  );
}

function binfmtEntry(pkg: string, key: string, value: unknown): BinfmtRule | undefined {
  if (!SUFFIX.test(key)) return magicRule(key, pkg, value);
  if (typeof value !== 'string' || !NAME.test(value)) return undefined;
  return { name: key, pkg, command: value, preserveArgv0: false };
}

export async function scanBinfmts(
  fs: KernelFs,
  modules: string | string[],
  warn: (message: string) => void = () => {},
  declarations?: BinfmtRule[]
): Promise<BinfmtRule[]> {
  const found = new Map<string, BinfmtRule>();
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
      const rule = binfmtEntry(pkg, key, value);
      if (!rule) continue;
      declarations?.push(rule);
      const had = found.get(key);
      if (had === undefined) found.set(key, rule);
      else if (had.command !== rule.command)
        warn(
          `binfmt ${key}: ${had.pkg} maps it to ${had.command}, so ${pkg}'s ${rule.command} is ignored`
        );
    }
  }
  return [...found.values()];
}

export function binfmtInputs(
  declarations: readonly BinfmtRule[],
  path: string,
  head?: Uint8Array
): string[] {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const keys = new Set(
    declarations
      .filter((rule) =>
        rule.magic
          ? head && magicMatches(rule, head)
          : name.length > rule.name.length && name.endsWith(rule.name)
      )
      .map((rule) => rule.name)
  );
  return [
    ...new Set(
      declarations.filter((rule) => keys.has(rule.name)).map((rule) => `${rule.pkg}/package.json`)
    ),
  ];
}

export function binfmtFor(
  rules: readonly BinfmtRule[],
  path: string,
  head?: Uint8Array
): BinfmtRule | undefined {
  const magic = head && rules.find((rule) => magicMatches(rule, head));
  if (magic) return magic;
  const name = path.slice(path.lastIndexOf('/') + 1);
  let best: BinfmtRule | undefined;
  for (const rule of rules) {
    if (rule.magic || name.length <= rule.name.length || !name.endsWith(rule.name)) continue;
    if (best === undefined || rule.name.length > best.name.length) best = rule;
  }
  return best;
}
