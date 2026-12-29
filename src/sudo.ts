import { CatalogPathError } from './catalog-env.ts';
import { access, permits, permOf, X_OK } from './fs/access.ts';
import { type Folders, folderList, foldersOption, shownFs } from './fs/folders.ts';
import { sha256 } from './fs/integrity.ts';
import { MAX_LINKS, storedSize } from './fs/limits.ts';
import { encodeName, sameBytesArgs } from './fs/name-bytes.ts';
import { writeNames } from './fs/name-files.ts';
import { physicalPathAsync } from './fs/physical-path.ts';
import type { FsStat, KernelFs, MakeStep, UsersMode } from './fs/types.ts';
import { fsError, makeStep, normalizePath, writeNew } from './fs/types.ts';
import { askedPath, joinName, parentOf } from './fs/walk.ts';
import type { Cred } from './kernel/cred.ts';
import { TICKET_ENV } from './kernel/exec-ticket.ts';
import { tagFields } from './kernel/sealed.ts';
import { budgetAfterArgs, SUDO_VECTOR_MAX } from './sudo-argv.ts';
import { SudoAudit, type SudoDecision } from './sudo-audit.ts';
import {
  EnvFileBudgetError,
  type FileMap,
  type SudoEnvPathFact,
  type SudoFiles,
  SudoReads,
} from './sudo-files.ts';

export type { SudoEnvPathFact } from './sudo-files.ts';

import { type TimestampOwner, type TimestampPolicy, Timestamps } from './sudo-timestamp.ts';
import {
  auditField,
  commandDisplay,
  commandMatches,
  commandText,
  type DefaultsEntry,
  defaultsText,
  hasControl,
  keptEnv,
  NAME,
  parsePolicy,
  quoteWord,
  type Resolved,
  type Rule,
  resolveDefaults,
  SUDOERS,
  SUDOERS_D,
  sha256Text,
  wordDisplay,
} from './sudoers.ts';
import { type Account, credOf, type UserDb, userEnv } from './users.ts';

export { SUDOERS, SUDOERS_D } from './sudoers.ts';
export const SECURE_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
export const DEFAULT_SUDOERS = '%sudo Cmnd *\n';
export const SUDO_TIMEOUT_MS = 300_000;

const TERM = /^[A-Za-z0-9._+-]+$/;
const USAGE = [
  'usage: sudo -K | -k',
  '       sudo -v [-kn] [-u user]',
  '       sudo -l [-kn]',
  '       sudo [-kn] [-u user] [--] command [args...]',
].join('\n');
const SCRIPT_HELP =
  'A user-writable interpreted script runs from /dev/fd/N under sudo. Its $0 is /dev/fd/N, so dirname "$0" does not locate the script directory. A bash script cannot run exec "$0" directly; use bash "$0" to read the snapshot again. Root-only scripts keep their paths.';
const DONE = { done: true } as const;
const NOT_STAMPED =
  "sudo: approved, but the approver didn't say a person decided, so no timestamp was recorded";
const DENIED = 'sudo: approval denied';
const DENIAL_MAX = 500;
const ABORTED = Symbol('aborted');
const WITHHELD = 'sudo is turned off for this connection';
const RAN_ONCE = "sudo: ran once; this command line can't be recorded as always";
const ROOT_ONLY_MAX = 64;
const OPERANDS_MAX = 256;
const PATH_MAX = 4096;

function heldBy(st: FsStat | undefined, uid: number): boolean {
  return !!st && (st.uid === 0 || st.uid === uid) && (st.isSymbolicLink || (st.mode & 0o022) === 0);
}

function envEntrySize(st: FsStat): number | 'directory' | 'special' {
  if (st.isDirectory) return 'directory';
  const type = st.mode & 0o170000;
  return st.isFile && !st.isFifo && !st.isSocket && (type === 0 || type === 0o100000)
    ? st.size
    : 'special';
}

function stickyTempLeaf(st: FsStat, rest: readonly string[], tempDir: boolean): boolean {
  return (
    tempDir &&
    st.uid === 0 &&
    st.isDirectory &&
    (st.mode & 0o1000) !== 0 &&
    rest.every((part) => part === '.')
  );
}

function userWritable(bound: Record<string, string>): { userWritable?: SudoFile[] } {
  const files = Object.entries(bound).map(([path, hex]) => ({ path, sha256: hex }));
  return files.length > 0 ? { userWritable: files } : {};
}

function stdinMatches(rule: Rule, stdin: SudoStdin): boolean {
  return rule.stdin === undefined || stdin === 'tty' || stdin === 'none';
}

function recordable(cwd: string, argv: readonly string[]): boolean {
  return !hasControl(cwd) && !argv.some(hasControl);
}

export function changedText(argv: readonly string[]): Promise<string> {
  return wordDisplay(argv, ' changed since it was approved');
}

export function requestedText(argv: readonly string[], hint = ''): Promise<string> {
  return wordDisplay(argv, ' changed since it was requested' + hint);
}

export function changedFile(
  approved: Readonly<Record<string, string>>,
  now: Readonly<Record<string, string>>
): string | undefined {
  const files = new Set([...Object.keys(approved), ...Object.keys(now)]);
  return [...files].find((file) => approved[file] !== now[file]);
}

function pinned(
  rule: Rule,
  hashes: Readonly<Record<string, string>>,
  proof: Pick<
    SudoFiles,
    'routeSha256' | 'chainSha256' | 'writableEnvPath' | 'needsEnvChain' | 'onceOnlyEnv'
  >
): boolean {
  if (proof.onceOnlyEnv && rule.nopasswd) return false;
  if (
    proof.needsEnvChain &&
    rule.nopasswd &&
    (!rule.chainSha256 || rule.chainSha256 !== proof.chainSha256)
  )
    return false;
  if (!rule.sha256) return true;
  if (proof.writableEnvPath && !rule.chainSha256 && !Object.keys(rule.sha256).length) return false;
  return (
    rule.routeSha256 === proof.routeSha256 &&
    (rule.chainSha256 === undefined || rule.chainSha256 === proof.chainSha256) &&
    changedFile(rule.sha256, hashes) === undefined
  );
}

function missingEnvPin(rules: Rule[], bound: SudoFiles): string | undefined {
  const { chainSha256 } = bound;
  if (!bound.needsEnvChain || !chainSha256 || bound.onceOnlyEnv) return undefined;
  const otherwiseMatches = rules.some(
    (rule) =>
      rule.nopasswd && !rule.chainSha256 && pinned({ ...rule, chainSha256 }, bound.hashes, bound)
  );
  return otherwiseMatches
    ? 'NOPASSWD rule requires ChainSha256 for a writable environment file or missing path'
    : undefined;
}

function changedManifests(rules: Rule[], bound: SudoFiles): { changedManifests?: string[] } {
  const changed = new Set<string>();
  for (const { sha256: hashes } of rules) {
    if (!hashes) continue;
    for (const [asked, real] of Object.entries(bound.routes)) {
      if (asked.endsWith('/package.json') && hashes[real] !== bound.hashes[real]) changed.add(real);
    }
    for (const path of Object.keys(hashes)) {
      if (path.endsWith('/package.json') && !Object.hasOwn(bound.hashes, path)) changed.add(path);
    }
  }
  return changed.size ? { changedManifests: [...changed].sort() } : {};
}

function proofOf({ routeSha256, chainSha256 }: Pick<SudoFiles, 'routeSha256' | 'chainSha256'>) {
  return { ...(routeSha256 ? { routeSha256 } : {}), ...(chainSha256 ? { chainSha256 } : {}) };
}

function changedDecision(
  hashes: Record<string, string>,
  proof: Pick<SudoFiles, 'routeSha256' | 'chainSha256'>,
  now: SudoFiles,
  path: string
): string | undefined {
  return (
    changedFile(hashes, now.hashes) ??
    (proof.routeSha256 !== now.routeSha256 || proof.chainSha256 !== now.chainSha256
      ? path
      : undefined)
  );
}

function durableProof(files: SudoFiles) {
  return files.writableEnvPath || Object.keys(files.hashes).length ? proofOf(files) : {};
}

function stampOf(files: SudoFiles): Record<string, string> {
  return { ...files.hashes, ...durableProof(files) };
}

export interface SudoRequest {
  id: string;
  kind: 'sudo';
  user: string;
  uid: number;
  target: string;
  argv: string[];
  path: string;
  cwd: string;
  pid: number;
  tag?: string;
  tags?: string[];
  tty?: string;
  createdAt: number;
  expiresAt: number;
  always: boolean;
  stdin?: SudoStdin;
  rootOnly?: Record<string, boolean>;
  userWritable?: SudoFile[];
  writableSearchPaths?: string[];
  writableEnvFacts?: SudoEnvPathFact[];
  changedManifests?: string[];
  routeSha256?: string;
  chainSha256?: string;
  validate?: true;
  timestamp?: true;
  network?: false;
  folders?: readonly string[];
}

export interface SudoFile {
  path: string;
  sha256: string;
}

export type SudoReplay = Pick<
  SudoRequest,
  | 'id'
  | 'user'
  | 'uid'
  | 'target'
  | 'argv'
  | 'path'
  | 'cwd'
  | 'stdin'
  | 'rootOnly'
  | 'userWritable'
  | 'routeSha256'
  | 'chainSha256'
  | 'tag'
  | 'tags'
  | 'validate'
  | 'network'
  | 'folders'
>;

export interface SudoReplayed {
  grant: SudoGrant;
  caller: Account;
  target: Account;
  tags: readonly string[];
  offline: boolean;
  folders: Folders | undefined;
}

const REPLAY_ID = /^[!-~]{1,256}$/;
const REPLAY_TAGS_MAX = 64;
const REPLAY_BYTES_MAX = 1024 * 1024;
const NOT_A_REQUEST = "sudo: that isn't a sudo request this kernel can run";

function strings(value: unknown, max: number): value is string[] {
  return Array.isArray(value) && value.length <= max && value.every((s) => typeof s === 'string');
}

function words(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > SUDO_VECTOR_MAX) return false;
  const remaining = budgetAfterArgs(value);
  return typeof remaining === 'number' && remaining >= 0;
}

const FACT_OVERHEAD = 66;

function promptPath(path: string): string {
  return path.replace(/[\\\p{Cc}\p{Cf}\p{Cs}\u2028\u2029\u{10F780}-\u{10F7FF}]/gu, (ch) => {
    if (ch === '\\') return '\\\\';
    if (ch === '\n') return '\\n';
    if (ch === '\r') return '\\r';
    if (ch === '\t') return '\\t';
    const bytes = encodeName(ch);
    if (bytes.length === 1 && ch.length > 1) return `\\x${(bytes[0] as number).toString(16)}`;
    const n = ch.codePointAt(0) as number;
    return n > 0xffff ? `\\u{${n.toString(16)}}` : `\\u${n.toString(16).padStart(4, '0')}`;
  });
}

function promptPaths(
  files: Record<string, string>,
  facts: readonly SudoEnvPathFact[] = []
): SudoEnvPathFact[] | undefined {
  let budget = REPLAY_BYTES_MAX;
  const out: SudoEnvPathFact[] = [];
  for (const path of Object.keys(files))
    if ((budget -= storedSize(path) + FACT_OVERHEAD) < 0) return undefined;
  for (const { path, kind, sha256 } of facts) {
    if (path.length >= budget / 2) return undefined;
    const shown = promptPath(path);
    budget -= 2 * (storedSize(shown) + 1) + kind.length + (sha256?.length ?? 4) + FACT_OVERHEAD;
    if (budget < 0) return undefined;
    out.push({ path: shown, kind, sha256 });
  }
  return out;
}

function filesOf(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return {};
  if (!Array.isArray(value) || value.length * FACT_OVERHEAD > REPLAY_BYTES_MAX) return undefined;
  const files: Record<string, string> = {};
  let budget = REPLAY_BYTES_MAX;
  for (const file of value as unknown[]) {
    const { path, sha256: hex } = (file ?? {}) as { path?: unknown; sha256?: unknown };
    if (
      typeof path !== 'string' ||
      !path.startsWith('/') ||
      typeof hex !== 'string' ||
      !/^[0-9a-f]{64}$/.test(hex)
    )
      return undefined;
    if (path.length > budget || (budget -= storedSize(path) + FACT_OVERHEAD) < 0) return undefined;
    files[path] = hex;
  }
  return files;
}

function flagsOf(value: unknown): Record<string, boolean> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const entries = Object.entries(value);
  if (entries.length > ROOT_ONLY_MAX || entries.some(([, v]) => typeof v !== 'boolean')) {
    return undefined;
  }
  return Object.fromEntries(entries) as Record<string, boolean>;
}

interface Replay {
  id: string;
  user: string;
  uid: number;
  target: string;
  argv: string[];
  path: string;
  cwd: string;
  stdin: 'tty' | 'none';
  rootOnly: Record<string, boolean>;
  bound: Record<string, string>;
  routeSha256?: string;
  chainSha256?: string;
  tags: string[];
  offline: boolean;
  folders: Folders | undefined;
}

function replayOf(value: unknown): Replay | Failure {
  if (typeof value !== 'object' || value === null) return failed('EINVAL', NOT_A_REQUEST);
  const r = value as Record<string, unknown>;
  if (r.validate === true) return failed('EINVAL', 'sudo: a sudo -v request runs no command');
  if (r.stdin === 'pipe' || r.stdin === 'file') {
    return failed('EINVAL', `sudo: the request read a ${r.stdin}, and that input is gone`);
  }
  const { id, user, uid, target, argv, path, cwd, stdin, tag, tags, network, folders } = r;
  const rootOnly = flagsOf(r.rootOnly);
  const bound = filesOf(r.userWritable);
  const { routeSha256, chainSha256 } = r;
  const digest = (v: unknown): v is string | undefined =>
    v === undefined || (typeof v === 'string' && /^[0-9a-f]{64}$/.test(v));
  if (!digest(routeSha256) || !digest(chainSha256)) return failed('EINVAL', NOT_A_REQUEST);
  const named = (s: unknown): s is string => typeof s === 'string' && s !== '';
  const absolute = (s: unknown): s is string =>
    typeof s === 'string' && s.startsWith('/') && s.length <= PATH_MAX && !s.includes('\0');
  const valid =
    typeof id === 'string' &&
    REPLAY_ID.test(id) &&
    named(user) &&
    named(target) &&
    Number.isInteger(uid) &&
    (uid as number) >= 0 &&
    words(argv) &&
    absolute(path) &&
    absolute(cwd) &&
    (stdin === 'tty' || stdin === 'none') &&
    (tag === undefined || typeof tag === 'string') &&
    (tags === undefined || strings(tags, REPLAY_TAGS_MAX)) &&
    (network === undefined || network === false) &&
    (folders === undefined || folderList(folders)) &&
    rootOnly !== undefined &&
    bound !== undefined;
  if (!valid) return failed('EINVAL', NOT_A_REQUEST);
  const all = tags ?? (tag === undefined ? [] : [tag]);
  return {
    id,
    user,
    uid: uid as number,
    target,
    argv: sameBytesArgs(argv),
    path,
    cwd,
    stdin,
    rootOnly,
    bound,
    ...(routeSha256 === undefined ? {} : { routeSha256 }),
    ...(chainSha256 === undefined ? {} : { chainSha256 }),
    tags: [...new Set(all)],
    offline: network === false,
    folders: foldersOption(folders),
  };
}

export type SudoStdin = 'tty' | 'none' | 'pipe' | 'file';

export type SudoAnswer = 'once' | 'always' | 'deny';

export interface SudoDenial {
  answer: 'deny';
  message: string;
}

export interface SudoApproval {
  answer: 'once' | 'always';
  timestamp: true;
}

export type SudoReply = SudoAnswer | SudoDenial | SudoApproval;

export type ApproveHook = (
  req: SudoRequest,
  options: { signal: AbortSignal }
) => SudoReply | Promise<SudoReply>;

export interface SudoCall {
  op: 'proc-sudo';
  args: string[];
  cwd: string;
  term?: string;
  env?: Record<string, string>;
}

export interface SudoGrant {
  file: string;
  asked: string;
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  cred: Cred;
  caller: Cred;
  files: SudoFiles;
}

export type SudoResult =
  | { error: string; errno: string }
  | { list: string }
  | { run: string[] }
  | { done: true }
  | { grant: SudoGrant; notice?: string };

export interface SudoCaller {
  cred: Cred;
  pid: number;
  tags?: readonly string[] | undefined;
  tty?: string | null | undefined;
  terminal?: TimestampOwner['terminal'];
  parent?: TimestampOwner['parent'];
  stdin: SudoStdin;
  withheld?: boolean;
  offline?: boolean;
  folders?: Folders | undefined;
  report?: ((line: string) => Promise<void>) | undefined;
}

export interface VisudoCall {
  op: 'proc-visudo';
  files?: { name: string; text: string }[];
}

export interface VisudoResult {
  lines: [1 | 2, string][];
  ok: boolean;
}

interface PolicyFile {
  path: string;
  rules: Rule[];
  defaults?: DefaultsEntry[];
  problems: { line?: number; message: string }[];
  ok: boolean;
}

const VISUDO_FILES_MAX = 64;
const VISUDO_TEXT_MAX = 1024 * 1024;

export function visudoCall(req: Partial<VisudoCall>): VisudoCall | undefined {
  const { files } = req;
  if (files === undefined) return { op: 'proc-visudo' };
  if (!Array.isArray(files) || files.length === 0 || files.length > VISUDO_FILES_MAX) {
    return undefined;
  }
  const valid = files.every(
    (f) =>
      typeof f === 'object' &&
      f !== null &&
      typeof f.name === 'string' &&
      typeof f.text === 'string' &&
      f.text.length <= VISUDO_TEXT_MAX
  );
  return valid
    ? { op: 'proc-visudo', files: files.map(({ name, text }) => ({ name, text })) }
    : undefined;
}

function skippedNotice(n: number): string {
  const what = n === 1 ? 'policy line or file was' : 'policy lines or files were';
  return `sudo: ${n} ${what} skipped and grant nothing; ask an administrator to run sudo visudo -c`;
}

interface Parsed {
  list: boolean;
  nonInteractive: boolean;
  validate: boolean;
  reset: boolean;
  removeAll: boolean;
  user: string;
  command: string[];
}

interface Approved {
  answer: 'once' | 'always';
  person: boolean;
}

type Failure = { error: string; errno: string };

interface Session {
  caller: SudoCaller;
  self: Account;
  target: Account;
  owner: TimestampOwner;
  policy: TimestampPolicy;
  kept: Record<string, string>;
  parsed: Parsed;
  signal: AbortSignal;
}

interface RecordedRule {
  cwd: string;
  argv: string[];
  bound: FileMap;
  routeSha256?: string;
  chainSha256?: string;
}

interface Asked {
  changedManifests?: string[];
  writableEnvFacts?: SudoEnvPathFact[];
  onceOnlyEnv?: true;
  argv: string[];
  path: string;
  cwd: string;
  bound: Record<string, string>;
  routeSha256?: string;
  chainSha256?: string;
  validate?: true;
}

export interface SudoOptions {
  fs: KernelFs;
  planFs?: (reads: SudoReads) => KernelFs;
  users: UserDb;
  mode: UsersMode;
  hostname: string;
  env: () => Record<string, string>;
  pnpmHome: string;
  backing?: (
    path: string,
    cwd: string,
    reads: SudoReads,
    pid?: number
  ) => Promise<string[] | undefined>;
  approve?: ApproveHook | undefined;
  timeoutMs?: number | undefined;
  warn?: (message: string) => void;
  now?: (() => number) | undefined;
}

function failed(errno: string, error: string): Failure {
  return { error, errno };
}

function denialText(answer: unknown): string {
  try {
    if (typeof answer !== 'object' || answer === null) return DENIED;
    const { answer: kind, message } = answer as { answer?: unknown; message?: unknown };
    if (kind !== 'deny' || typeof message !== 'string') return DENIED;
    const chars = [
      ...message
        .replace(/[\t\n\v\f\r\u0085\u2028\u2029]+/g, ' ')
        .replace(/\p{Cc}/gu, '')
        .trimEnd(),
    ];
    const text =
      chars.length > DENIAL_MAX
        ? `${chars.slice(0, DENIAL_MAX - 1).join('')}\u2026`
        : chars.join('');
    return text.startsWith('sudo: ') && text.slice(6).trim() !== '' ? text : DENIED;
  } catch {
    return DENIED;
  }
}

async function answerOf(
  approve: ApproveHook,
  req: SudoRequest,
  signal: AbortSignal
): Promise<unknown> {
  let reply: Promise<unknown> | undefined;
  let cut: Promise<unknown> | undefined;
  const snapshot = () =>
    reply === undefined
      ? Promise.resolve(ABORTED)
      : Promise.race([reply, Promise.resolve(ABORTED)]).catch(() => 'deny');
  const aborted = new Promise<void>((resolve) =>
    signal.addEventListener(
      'abort',
      () => {
        cut = snapshot();
        resolve();
      },
      { once: true }
    )
  );
  try {
    reply = Promise.resolve(approve(req, { signal }));
  } catch {
    reply = Promise.resolve('deny');
  }
  try {
    const answer = await Promise.race([reply, aborted]);
    return cut === undefined ? answer : await cut;
  } catch {
    return cut === undefined ? 'deny' : await cut;
  }
}

function approvalOf(answer: unknown): Approved | undefined {
  if (answer === 'once' || answer === 'always') return { answer, person: false };
  if (typeof answer !== 'object' || answer === null) return undefined;
  try {
    const { answer: kind, timestamp } = answer as { answer?: unknown; timestamp?: unknown };
    if ((kind !== 'once' && kind !== 'always') || timestamp !== true) return undefined;
    return { answer: kind, person: true };
  } catch {
    return undefined;
  }
}

function recordedCommand(argv: readonly string[]): string {
  const [path = '', ...args] = argv;
  return commandText({ path, args: args.map((a) => [a]) });
}

function flags(parsed: Parsed, arg: string, next: string | undefined): number | string {
  for (let j = 1; j < arg.length; j++) {
    const flag = arg[j];
    if (flag === 'n') parsed.nonInteractive = true;
    else if (flag === 'l') parsed.list = true;
    else if (flag === 'v') parsed.validate = true;
    else if (flag === 'k') parsed.reset = true;
    else if (flag === 'K') parsed.removeAll = true;
    else if (flag !== 'u') return `sudo: invalid option -- '${flag}'\n${USAGE}`;
    else {
      const user = arg.slice(j + 1) || next;
      if (!user) return `sudo: option requires an argument -- 'u'\n${USAGE}`;
      parsed.user = user;
      return arg.slice(j + 1) ? 0 : 1;
    }
  }
  return 0;
}

function parseArgs(args: readonly string[]): Parsed | string {
  const parsed: Parsed = {
    list: false,
    nonInteractive: false,
    validate: false,
    reset: false,
    removeAll: false,
    user: 'root',
    command: [],
  };
  let i = 0;
  for (; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === '--') {
      i++;
      break;
    }
    if (!arg.startsWith('-') || arg === '-') break;
    const used = flags(parsed, arg, args[i + 1]);
    if (typeof used === 'string') return used;
    i += used;
  }
  parsed.command = args.slice(i);
  return usable(parsed) ? parsed : USAGE;
}

function usable(parsed: Parsed): boolean {
  const command = parsed.command.length > 0;
  const modes = [parsed.list, parsed.validate, parsed.removeAll].filter(Boolean).length;
  if (modes > 1 || (parsed.removeAll && parsed.reset)) return false;
  if (modes === 1) return !command;
  return command || parsed.reset;
}

function policyOf(settings: Resolved): TimestampPolicy {
  return { type: settings.timestampType, minutes: settings.timestampTimeout };
}

function described(rule: Rule, writable: boolean): string {
  const cmnd = rule.cmnd === '*' ? 'ALL' : commandText(rule.cmnd);
  const cwd = rule.cwd === undefined ? '' : `CWD=${quoteWord(rule.cwd)} `;
  const stdin = rule.stdin === undefined ? '' : 'STDIN=none ';
  const chain = rule.chainSha256 ? `CHAIN_SHA256=${rule.chainSha256} ` : '';
  const empty = rule.sha256 && !Object.keys(rule.sha256).length ? 'SHA256=none ' : '';
  const sums = Object.entries(rule.sha256 ?? {})
    .map(([path, hex]) => `SHA256=${quoteWord(path)}:${hex} `)
    .join('');
  const route = rule.routeSha256 ? `ROUTE_SHA256=${rule.routeSha256} ` : '';
  const flag = writable ? '  # user-writable command' : '';
  return `    (${rule.target}) ${cwd}${stdin}${chain}${route}${empty}${sums}${rule.nopasswd ? 'NOPASSWD: ' : ''}${cmnd}${flag}`;
}

export class Sudo {
  readonly audit = new SudoAudit();
  private readonly o: SudoOptions;
  private readonly warned = new Set<string>();
  private readonly pending = new Set<number>();
  private readonly timestamps: Timestamps;
  private next = 0;

  constructor(options: SudoOptions) {
    this.o = options;
    this.timestamps = new Timestamps(options.now ?? (() => performance.now()));
  }

  private warn(message: string): void {
    if (this.warned.has(message)) return;
    this.warned.add(message);
    (this.o.warn ?? console.warn)(message);
  }

  async provision(make: MakeStep = makeStep): Promise<void> {
    const { fs } = this.o;
    await make(SUDOERS, () => writeNew(fs, SUDOERS, DEFAULT_SUDOERS));
    if (!(await fs.exists(SUDOERS_D)))
      await make(SUDOERS_D, () => fs.mkdir(SUDOERS_D, { recursive: true }));
  }

  async trusted(path: string, allowMissing = false, fs = this.o.fs): Promise<boolean> {
    const parts = path.split('/').filter(Boolean);
    let at = '/';
    for (let i = 0; ; i++) {
      let st: FsStat;
      try {
        st = await fs.lstat(at);
      } catch (err) {
        return (
          allowMissing &&
          i > 0 &&
          (err as { code?: string }).code === 'ENOENT' &&
          !parts.slice(i).includes('..')
        );
      }
      if (st.isSymbolicLink || st.uid !== 0 || (st.mode & 0o022) !== 0) return false;
      const part = parts[i];
      if (part === undefined) return true;
      if (!st.isDirectory) return false;
      if (part === '..') at = parentOf(at);
      else if (part !== '.') at = joinName(at, part);
    }
  }

  trustedThrough(path: string, destination?: string, fs = this.o.fs, uid = 0): Promise<boolean> {
    return this.heldRoute(path, fs, { uid, destination });
  }

  private async heldRoute(
    path: string,
    fs: KernelFs,
    {
      uid = 0,
      destination,
      allowMissing = false,
      tempDir = false,
    }: { uid?: number; destination?: string | undefined; allowMissing?: boolean; tempDir?: boolean }
  ): Promise<boolean> {
    const root = await fs.lstat('/').catch(() => undefined);
    if (!root?.isDirectory || !heldBy(root, uid)) return false;
    const queue = path.split('/').filter(Boolean);
    const done: string[] = [];
    for (let hops = 0; queue.length > 0; ) {
      const part = queue.shift() as string;
      if (part === '.') continue;
      if (part === '..') {
        done.pop();
        continue;
      }
      const at = `/${[...done, part].join('/')}`;
      let st: FsStat;
      try {
        st = await fs.lstat(at);
      } catch (err) {
        return (
          allowMissing && (err as { code?: string })?.code === 'ENOENT' && !queue.includes('..')
        );
      }
      if (!heldBy(st, uid)) return stickyTempLeaf(st, queue, tempDir);
      if (!st.isSymbolicLink) {
        if (queue.length && !st.isDirectory) return false;
        done.push(part);
        continue;
      }
      if (++hops > MAX_LINKS) return false;
      const target = await fs.readlink(at).catch(() => undefined);
      if (!target) return false;
      if (target.startsWith('/')) done.length = 0;
      queue.unshift(...target.split('/').filter(Boolean));
    }
    return destination === undefined || destination === `/${done.join('/')}`;
  }

  private async rootOnly(cwd: string, args: readonly string[]): Promise<Record<string, boolean>> {
    const { fs } = this.o;
    const found: Record<string, boolean> = {};
    const paths = [cwd];
    for (const arg of args.slice(0, OPERANDS_MAX)) {
      const value = /^--[^=]+=(.+)$/s.exec(arg)?.[1];
      for (const word of value === undefined ? [arg] : [arg, value]) {
        if (word === '' || word.length > PATH_MAX) continue;
        const raw = word.startsWith('/') ? word : `${cwd}/${word}`;
        if (word.startsWith('/') || (await this.operandExists(fs, raw))) {
          paths.push(raw);
        }
      }
    }
    for (const raw of paths) {
      const key = normalizePath(raw);
      const known = Object.hasOwn(found, key);
      if (!known && Object.keys(found).length >= ROOT_ONLY_MAX) break;
      if (known && !found[key]) continue;
      found[key] = await this.trusted(raw, true);
    }
    return found;
  }

  private async operandExists(fs: KernelFs, raw: string): Promise<boolean> {
    try {
      const leaf = raw.slice(raw.lastIndexOf('/') + 1);
      const path =
        leaf === '..' || leaf === '.'
          ? await physicalPathAsync(fs, raw, true)
          : joinName(await physicalPathAsync(fs, parentOf(raw), true), leaf);
      await fs.lstat(path);
      return true;
    } catch {
      return false;
    }
  }

  private async policyFile(path: string, fs: KernelFs): Promise<PolicyFile> {
    const skipped = (message: string) => ({ path, rules: [], problems: [{ message }], ok: false });
    if (!(await fs.lstat(path).catch(() => undefined))) {
      return { path, rules: [], problems: [], ok: false };
    }
    if (!(await this.trusted(path, false, fs))) {
      return skipped("it must be root's, no symlink, and writable by root only");
    }
    let text: string;
    try {
      text = await fs.readFile(path, true);
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      return skipped(`it can't be read (${typeof code === 'string' ? code : 'error'})`);
    }
    const { rules, defaults, errors } = parsePolicy(text, path);
    return { path, rules, defaults, problems: errors, ok: true };
  }

  private async policy(fs = this.o.fs): Promise<PolicyFile[]> {
    const files = [await this.policyFile(SUDOERS, fs)];
    const names = await fs.readdir(SUDOERS_D).catch(() => [] as string[]);
    if (names.length > 0 && !(await this.trusted(SUDOERS_D, false, fs))) {
      const message = "it must be root's and writable by root only";
      files.push({ path: SUDOERS_D, rules: [], problems: [{ message }], ok: false });
      return files;
    }
    for (const name of [...names].sort()) {
      if (name.startsWith('.') || name.endsWith('~')) continue;
      files.push(await this.policyFile(`${SUDOERS_D}/${name}`, fs));
    }
    return files;
  }

  private async policyRules(
    caller: SudoCaller
  ): Promise<{ rules: Rule[]; defaults: DefaultsEntry[] }> {
    const files = await this.policy();
    let hidden = 0;
    for (const { path, problems } of files) {
      const detailed = caller.cred.euid === 0 && (caller.folders?.has(path) ?? true);
      for (const problem of problems) {
        const text =
          problem.line === undefined
            ? `sudo: ${path} skipped: ${problem.message}`
            : `sudo: ${path}:${problem.line}: line skipped: ${problem.message}`;
        this.warn(text);
        if (detailed) await caller.report?.(text);
        else hidden++;
      }
    }
    if (hidden > 0) await caller.report?.(skippedNotice(hidden));
    return {
      rules: files.flatMap((f) => f.rules),
      defaults: files.flatMap((f) => f.defaults ?? []),
    };
  }

  async check(cred: Cred, call: VisudoCall, fs = this.o.fs): Promise<VisudoResult> {
    const lines: VisudoResult['lines'] = [];
    let ok = true;
    const report = ({ path, problems, ok: read }: PolicyFile) => {
      for (const problem of problems) {
        const where =
          problem.line === undefined ? `${path}: sudo skips it:` : `${path}:${problem.line}:`;
        lines.push([2, `visudo: ${where} ${problem.message}`]);
      }
      if (read && problems.length === 0) lines.push([1, `${path}: parsed OK`]);
      if (problems.length > 0) ok = false;
    };
    const values = (defaults: DefaultsEntry[]) => {
      for (const line of defaultsText(defaults)) lines.push([1, line]);
    };
    if (call.files !== undefined) {
      const defaults: DefaultsEntry[] = [];
      for (const { name, text } of call.files) {
        const parsed = parsePolicy(text);
        defaults.push(...parsed.defaults);
        report({ path: name, rules: [], problems: parsed.errors, ok: true });
      }
      if (defaults.length > 0) values(defaults);
      return { lines, ok };
    }
    if (this.o.mode === 'enforce' && cred.euid !== 0) {
      const hint = 'check the policy as root (sudo visudo -c), or a file with visudo -c -f <file>';
      return { lines: [[2, `visudo: ${SUDOERS}: Permission denied: ${hint}`]], ok: false };
    }
    const files = await this.policy(fs);
    for (const file of files) report(file);
    values(files.flatMap((f) => f.defaults ?? []));
    return { lines, ok };
  }

  private async groupIds(): Promise<Map<string, number>> {
    return new Map((await this.o.users.groups()).map((g) => [g.name, g.gid]));
  }

  private async applies(caller: Account, cred: Cred): Promise<(who: string) => boolean> {
    const gids = await this.groupIds();
    const mine = new Set([cred.rgid, cred.egid, ...cred.groups]);
    return (who) => {
      if (who === 'ALL' || who === caller.name) return true;
      const gid = who.startsWith('%') ? gids.get(who.slice(1)) : undefined;
      return gid !== undefined && mine.has(gid);
    };
  }

  private async lookup(user: string): Promise<Account | undefined> {
    const key = /^#\d+$/.test(user) ? Number(user.slice(1)) : user;
    return this.o.users.lookup(key);
  }

  private async canonical(
    cwd: string,
    cred?: Readonly<Cred>,
    folders?: Folders
  ): Promise<string | undefined> {
    const fs = shownFs(this.o.fs, folders);
    try {
      const path = cred
        ? await this.searched(fs, cred, cwd)
        : await physicalPathAsync(fs, cwd, true);
      return (await fs.stat(path)).isDirectory ? path : undefined;
    } catch {
      return undefined;
    }
  }

  async reachable(cred: Cred, cwd: string, folders?: Folders): Promise<boolean> {
    const fs = shownFs(this.o.fs, folders);
    const walked = await access(fs, cred, cwd, X_OK, { directory: true });
    if (walked.denied !== undefined || walked.missing) return false;
    return (await fs.stat(cwd).catch(() => undefined))?.isDirectory === true;
  }

  async real(file: string): Promise<string> {
    const { fs } = this.o;
    if (file.split('/').includes('..')) return physicalPathAsync(fs, file, true);
    return (await fs.realpath?.(file, true).catch(() => this.generatedAt(file))) ?? file;
  }

  private async generatedAt(file: string): Promise<string | undefined> {
    const { fs } = this.o;
    const real = await physicalPathAsync(fs, file, true).catch(() => file);
    const st = real === file ? undefined : await fs.lstat(real).catch(() => undefined);
    return st?.isFile ? real : undefined;
  }

  async moved({ routes }: SudoFiles): Promise<boolean> {
    for (const [asked, approved] of Object.entries(routes)) {
      const real = await this.real(asked).catch(() => undefined);
      if (real !== approved) return true;
    }
    return false;
  }

  async missingBacking(
    hashes: Readonly<Record<string, string>>,
    except?: string
  ): Promise<string | undefined> {
    for (const path of Object.keys(hashes)) {
      if (path !== except && !(await this.o.fs.stat(path).catch(() => undefined))?.isFile)
        return path;
    }
    return undefined;
  }

  reads(snapshots?: ReadonlyMap<string, Uint8Array>): SudoReads {
    const reads: SudoReads = new SudoReads(
      {
        real: (at) => this.real(at),
        trusted: (at) => this.trustedThrough(at, undefined, fs),
        trustedEnvPath: (at, tempDir) => this.heldRoute(at, fs, { allowMissing: true, tempDir }),
        envSize: (at) =>
          fs
            .stat(at)
            .then(envEntrySize, (err: unknown) =>
              ['ENOENT', 'ENOTDIR'].includes((err as { code: string }).code)
                ? ('missing' as const)
                : ('unknown' as const)
            ),
        envDigest: (at, size) =>
          (fs.pread ? fs.pread(at, 0, size + 1) : fs.readFileBuffer(at))
            .then((bytes) => (bytes.byteLength === size ? sha256(bytes) : undefined))
            .catch(() => undefined),
        read: (at) => fs.readFileBuffer(at),
      },
      snapshots
    );
    const fs = this.o.planFs?.(reads) ?? this.o.fs;
    return reads;
  }

  private async bound(
    path: string,
    cwd: string,
    asked = path,
    pid?: number,
    reads = this.reads(),
    rootEnvUnhashed = false
  ): Promise<SudoFiles | undefined> {
    const files = this.o.backing ? await this.o.backing(path, cwd, reads, pid) : [];
    const bound = files && (await reads.bind([path, asked, ...files], rootEnvUnhashed));
    return bound &&
      !Object.values(bound.hashes).includes('') &&
      (bound.routes[asked] ?? path) === path
      ? bound
      : undefined;
  }

  private async writable(rule: Rule, pid: number, reads: SudoReads): Promise<boolean> {
    if (rule.cmnd === '*') return false;
    const { path } = rule.cmnd;
    reads.resetSelection();
    try {
      const bound = await this.bound(path, '/', path, pid, reads);
      if (bound) return bound.writableEnvPath === true || Object.keys(bound.hashes).length > 0;
      return !(await this.trusted(path, true));
    } catch (err) {
      if (err instanceof CatalogPathError || err instanceof EnvFileBudgetError) return true;
      throw err;
    }
  }

  private async searched(fs: KernelFs, cred: Readonly<Cred>, path: string): Promise<string> {
    const lstat = async (at: string) => {
      const st = await fs.lstat(at);
      if (st.isDirectory && !permits(cred, permOf(st), X_OK)) throw fsError('EACCES', at);
      return st;
    };
    await lstat('/');
    return physicalPathAsync({ lstat, readlink: (at) => fs.readlink(at) }, path, true);
  }

  async executablePath(
    fs: KernelFs,
    cred: Readonly<Cred>,
    asked: string
  ): Promise<string | undefined> {
    const path = await this.searched(fs, cred, asked);
    const st = await fs.stat(path);
    return st.isFile && (st.mode & 0o111) !== 0 ? path : undefined;
  }

  private async locate(
    argv: readonly string[],
    cwd: string,
    reads: SudoReads,
    target: Account,
    folders?: Folders
  ): Promise<{ path: string; asked: string } | Failure | undefined> {
    const fs = shownFs(this.o.planFs?.(reads) ?? this.o.fs, folders);
    const [word = ''] = argv;
    const candidates = word.includes('/')
      ? [askedPath(cwd, word)]
      : SECURE_PATH.split(':').map((dir) => `${dir}/${word}`);
    const cred = credOf(target);
    let denial: Failure | undefined;
    for (const asked of candidates) {
      try {
        const path = await this.executablePath(fs, cred, asked);
        if (path !== undefined) return { path, asked };
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code === 'EACCES')
          denial = failed(code, await wordDisplay(argv, ': Permission denied'));
        else if (code === 'ELOOP')
          return failed(code, await wordDisplay(argv, ': Too many levels of symbolic links'));
      }
    }
    return denial;
  }

  async request(caller: SudoCaller, call: SudoCall, signal: AbortSignal): Promise<SudoResult> {
    if (call.args.length === 1 && (call.args[0] === '--help' || call.args[0] === '-h'))
      return { list: this.o.mode === 'enforce' ? `${USAGE}\n\n${SCRIPT_HELP}\n` : `${USAGE}\n` };
    if (caller.withheld) return this.refuseWithheld(caller, call);
    const parsed = parseArgs(call.args);
    if (typeof parsed === 'string') return failed('EINVAL', parsed);
    if (this.o.mode !== 'enforce') {
      const mode = this.o.mode;
      if (parsed.list) return { list: `sudo: users are '${mode}': commands run as the caller\n` };
      return parsed.command.length > 0 ? { run: parsed.command } : DONE;
    }
    const decision: SudoDecision = {
      user: String(caller.cred.ruid),
      target: parsed.user,
      tty: caller.terminal?.tty ?? caller.tty ?? 'unknown',
      cwd: call.cwd,
      argv: parsed.command,
      allowed: 'ALLOWED=root',
    };
    const result = this.authorize(caller, call, signal, parsed, decision);
    return parsed.command.length ? this.audited(decision, result) : result;
  }

  private async refuseWithheld(caller: SudoCaller, call: SudoCall): Promise<Failure> {
    const parsed = parseArgs(call.args);
    const { user, command } = typeof parsed === 'string' ? { user: 'root', command: [] } : parsed;
    const self = await this.o.users.lookup(caller.cred.ruid).catch(() => undefined);
    const decision: SudoDecision = {
      user: self?.name ?? String(caller.cred.ruid),
      target: user,
      tty: caller.terminal?.tty ?? caller.tty ?? 'unknown',
      cwd: call.cwd,
      argv: command.length > 0 ? command : ['sudo', ...call.args],
      allowed: '',
    };
    await this.audit.record(decision, WITHHELD);
    return failed('EPERM', `sudo: not allowed: ${WITHHELD}`);
  }

  private async audited<T extends SudoResult | SudoReplayed>(
    decision: SudoDecision,
    work: Promise<T>
  ): Promise<T> {
    let result: T;
    try {
      result = await work;
    } catch (err) {
      await this.audit.record(decision, decision.reason ?? 'authorization check failed');
      throw err;
    }
    if ('error' in result) await this.audit.record(decision, decision.reason ?? result.errno);
    else if ('grant' in result) await this.audit.record(decision);
    return result;
  }

  private async authorize(
    caller: SudoCaller,
    call: SudoCall,
    signal: AbortSignal,
    parsed: Parsed,
    decision: SudoDecision
  ): Promise<SudoResult> {
    const { cred } = caller;
    const policy = await this.policyRules(caller);
    const self = await this.o.users.lookup(cred.ruid);
    if (!self) {
      decision.reason = 'unknown caller';
      return failed('EPERM', `sudo: uid ${cred.ruid} is not in the passwd database`);
    }
    decision.user = self.name;
    const owner: TimestampOwner = {
      uid: cred.ruid,
      terminal: caller.terminal,
      parent: caller.parent,
    };
    const applies = await this.applies(self, cred);
    const settings = resolveDefaults(policy.defaults, applies);
    if (parsed.removeAll) {
      this.timestamps.remove(owner.uid);
      return DONE;
    }
    if (parsed.reset && !parsed.validate && !parsed.list && parsed.command.length === 0) {
      this.timestamps.invalidate(owner, settings.timestampType);
      return DONE;
    }
    const target = await this.lookup(parsed.user);
    if (!target) {
      decision.reason = 'unknown target';
      return failed('ENOENT', `sudo: unknown user ${parsed.user}`);
    }
    decision.target = target.name;
    const root = cred.euid === 0;
    const rules = root ? [] : policy.rules;
    const mine = rules.filter((rule) => applies(rule.who));
    if (parsed.list) return await this.listed(self, root, mine, settings.matching, caller.pid);
    const kept = keptEnv(call.env ?? {}, settings.envKeep);
    const session = {
      caller,
      self,
      target,
      owner,
      policy: policyOf(settings),
      kept,
      parsed,
      signal,
    };
    if (parsed.validate) return this.validate(session, root, mine, call.cwd);
    return this.command(session, root, mine, call, decision).catch((err: unknown) => {
      if (err instanceof EnvFileBudgetError) return failed(err.code, err.message);
      throw err;
    });
  }

  async replay(
    value: unknown,
    withheld = false,
    folders?: Folders
  ): Promise<SudoReplayed | Failure> {
    const given = replayOf(value);
    if ('error' in given) return given;
    const r = { ...given, folders: given.folders?.and(folders) ?? folders };
    if (!withheld && this.o.mode !== 'enforce') {
      return failed('EINVAL', `sudo: users are '${this.o.mode}', so no request needed approval`);
    }
    const decision: SudoDecision = {
      user: r.user,
      target: r.target,
      tty: 'unknown',
      cwd: r.cwd,
      argv: [r.path, ...r.argv.slice(1)],
      allowed: `REPLAY=${auditField(r.id)}`,
      reason: withheld ? WITHHELD : 'saved request no longer authorized',
    };
    if (withheld) {
      const refused = failed('EPERM', `sudo: not allowed: ${WITHHELD}`);
      return this.audited(decision, Promise.resolve(refused));
    }
    return this.audited(decision, this.replayCommand(r));
  }

  private async replayCommand(r: Replay): Promise<SudoReplayed | Failure> {
    const self = await this.o.users.lookup(r.user);
    if (!self) return failed('ENOENT', `sudo: unknown user ${r.user}`);
    if (self.uid !== r.uid) return failed('EPERM', `sudo: ${self.name} is no longer uid ${r.uid}`);
    const target = await this.lookup(r.target);
    if (!target) return failed('ENOENT', `sudo: unknown user ${r.target}`);
    const cred = credOf(self);
    const args = r.argv.slice(1);
    const argv = [r.path, ...args];
    const rules = await this.replayRules(self, target, r, argv);
    const denied = async () =>
      failed(
        'EACCES',
        await commandDisplay(
          `sudo: ${self.name} may no longer ask to run `,
          r.argv,
          ` as ${target.name}`
        )
      );
    if (rules?.length === 0) return denied();
    if ((await this.canonical(r.cwd, undefined, r.folders)) !== r.cwd) {
      return failed('EACCES', `sudo: ${r.cwd} changed since it was requested`);
    }
    if (!(await this.reachable(cred, r.cwd, r.folders))) {
      return failed(
        'EACCES',
        `sudo: cannot run in ${r.cwd}: it isn't a directory ${self.name} can enter`
      );
    }
    const reads = this.reads();
    const located = await this.locate(r.argv, r.cwd, reads, target, r.folders);
    if (located && 'error' in located) return located;
    if (!located) {
      const gone = !r.folders && (await this.missingBacking(r.bound, r.path));
      return gone
        ? failed('EPERM', await requestedText(r.argv))
        : failed('ENOENT', await wordDisplay(r.argv, ': command not found'));
    }
    const { path, asked } = located;
    if (path !== r.path) return failed('EPERM', await requestedText(r.argv));
    const env = this.grantEnv(self, target, cred, r.argv, path, r.cwd, undefined, {});
    reads.env = env;
    const bound = await this.bound(path, r.cwd, asked, undefined, reads);
    if (!bound) return failed('EPERM', await requestedText(r.argv));
    if (bound.onceOnlyEnv)
      return failed('EPERM', 'sudo: a special environment path requires a fresh approval');
    const changed = changedDecision(r.bound, r, bound, path);
    if (changed !== undefined) {
      const missing = (['chainSha256', 'routeSha256'] as const).filter(
        (key) => bound[key] !== undefined && r[key] === undefined
      );
      const hint =
        missing.length && changedFile(r.bound, bound.hashes) === undefined
          ? `; the saved request lacks ${missing.join(' and ')}; pass back the whole request from approve unchanged`
          : '';
      return failed('EPERM', await requestedText(r.argv, hint));
    }
    if (bound.writableEnvPath && rules && !rules.some((rule) => pinned(rule, bound.hashes, bound)))
      return denied();
    const now = await this.rootOnly(r.cwd, args);
    const flipped = Object.keys(r.rootOnly).find((at) => r.rootOnly[at] && now[at] !== true);
    if (flipped !== undefined) return failed('EPERM', `sudo: ${flipped} is no longer root-only`);
    const grant = {
      file: path,
      asked,
      argv: [...r.argv],
      env,
      cwd: r.cwd,
      cred: credOf(target),
      caller: cred,
      files: bound,
    };
    return { grant, caller: self, target, tags: r.tags, offline: r.offline, folders: r.folders };
  }

  private async replayRules(
    self: Account,
    target: Account,
    r: Replay,
    argv: readonly string[]
  ): Promise<Rule[] | undefined> {
    if (self.uid === 0) return undefined;
    const cred = credOf(self);
    const { rules } = await this.policyRules({ cred, pid: 0, stdin: r.stdin });
    const applies = await this.applies(self, cred);
    return rules.filter(
      (rule) =>
        applies(rule.who) &&
        (rule.target === 'ALL' || rule.target === target.name) &&
        (rule.cwd === undefined || rule.cwd === r.cwd) &&
        stdinMatches(rule, r.stdin) &&
        commandMatches(rule.cmnd, argv) &&
        pinned(rule, r.bound, r)
    );
  }

  private async command(
    s: Session,
    root: boolean,
    mine: Rule[],
    call: SudoCall,
    decision: SudoDecision
  ): Promise<SudoResult> {
    const { caller, self, target, parsed } = s;
    const { cred } = caller;
    const args = parsed.command.slice(1);
    const notAllowed = async (reason = 'policy does not permit this command') => {
      decision.reason = reason;
      return failed(
        'EPERM',
        await commandDisplay(
          `sudo: ${self.name} is not allowed to run `,
          parsed.command,
          ` as ${target.name}`
        )
      );
    };
    if (!root && mine.length === 0) return notAllowed();
    const { folders } = caller;
    const cwd = await this.canonical(call.cwd, cred, folders);
    if (cwd === undefined || !(await this.reachable(cred, cwd, folders))) {
      decision.reason = 'working directory inaccessible';
      return failed(
        'EACCES',
        `sudo: cannot run in ${call.cwd}: it isn't a directory you can enter`
      );
    }
    const reads = this.reads();
    const located = await this.locate(parsed.command, cwd, reads, target, folders);
    if (located && 'error' in located) return located;
    if (!located) return failed('ENOENT', await wordDisplay(parsed.command, ': command not found'));
    const env = this.grantEnv(
      self,
      target,
      cred,
      parsed.command,
      located.path,
      cwd,
      call.term,
      s.kept
    );
    reads.env = env;
    const bound = await this.bound(located.path, cwd, located.asked, caller.pid, reads, root);
    if (!bound) return failed('ENOENT', await wordDisplay(parsed.command, ': command not found'));
    const { path, asked } = located;
    const argv = [path, ...args];
    decision.argv = argv;
    decision.cwd = cwd;
    const applicable = mine.filter(
      (rule) =>
        (rule.target === 'ALL' || rule.target === target.name) &&
        (rule.cwd === undefined || rule.cwd === cwd) &&
        stdinMatches(rule, caller.stdin) &&
        commandMatches(rule.cmnd, argv)
    );
    const matching = applicable.filter((rule) => pinned(rule, bound.hashes, bound));
    const grant = () => ({
      grant: {
        file: path,
        asked,
        argv: [...parsed.command],
        env,
        cwd,
        cred: credOf(target),
        caller: cred,
        files: bound,
      },
    });
    if (root) return grant();
    if (matching.some((rule) => rule.nopasswd)) {
      decision.allowed = 'ALLOWED=NOPASSWD';
      return grant();
    }
    if (matching.length === 0) return notAllowed(missingEnvPin(applicable, bound));
    if (
      !bound.writableEnvFacts &&
      !parsed.reset &&
      this.timestamps.current(s.owner, s.policy, stampOf(bound))
    ) {
      this.timestamps.stamp(s.owner, s.policy, stampOf(bound));
      decision.allowed = `TIMESTAMP=${s.policy.type === 'tty' && !s.owner.terminal ? 'ppid' : s.policy.type}`;
      return grant();
    }
    if (parsed.nonInteractive) {
      decision.reason = missingEnvPin(applicable, bound) ?? 'authentication required';
      return failed('EPERM', 'sudo: a password is required');
    }
    return this.pendingFor(cred.ruid, async () => {
      const proof = proofOf(bound);
      const answer = await this.ask(s, {
        argv: parsed.command,
        path,
        cwd,
        bound: bound.hashes,
        ...(bound.writableEnvFacts && { writableEnvFacts: bound.writableEnvFacts }),
        ...(bound.onceOnlyEnv && { onceOnlyEnv: true }),
        ...changedManifests(
          applicable.filter((rule) => !matching.includes(rule)),
          bound
        ),
        ...proof,
      });
      if ('error' in answer) {
        decision.reason = answer.errno === 'EACCES' ? 'approval denied' : answer.errno;
        return answer;
      }
      decision.allowed = `ALLOWED=${answer.answer}`;
      const still = await this.canonical(call.cwd, cred, folders);
      if (still !== cwd || !(await this.reachable(cred, cwd, folders))) {
        return failed('EACCES', `sudo: ${call.cwd} changed while the request waited`);
      }
      decision.reason = 'command changed after approval';
      if (await this.moved(bound)) return failed('EPERM', await changedText(parsed.command));
      if (answer.answer === 'once' && !answer.person) return grant();
      const fresh = this.reads();
      fresh.env = env;
      const now = await this.bound(path, cwd, asked, caller.pid, fresh);
      if (!now || changedDecision(bound.hashes, bound, now, path) !== undefined)
        return failed('EPERM', await changedText(parsed.command));
      const shown =
        !now.onceOnlyEnv && recordable(cwd, [...parsed.command, ...Object.keys(bound.hashes)]);
      decision.reason = 'could not record rule';
      const result =
        answer.answer === 'once'
          ? grant()
          : await this.always(
              self,
              target,
              { cwd, argv, bound: bound.hashes, ...durableProof(now) },
              shown,
              grant
            );
      if (!('error' in result) && !now.writableEnvFacts) this.stamped(s, answer, stampOf(bound));
      return result;
    });
  }

  private async validate(
    s: Session,
    root: boolean,
    mine: Rule[],
    dir: string
  ): Promise<SudoResult> {
    const { self, parsed } = s;
    if (root) return DONE;
    if (mine.length === 0) {
      return failed('EPERM', `Sorry, user ${self.name} may not run sudo on ${this.o.hostname}.`);
    }
    if (mine.every((rule) => rule.nopasswd)) return DONE;
    if (!parsed.reset && this.timestamps.current(s.owner, s.policy)) {
      this.timestamps.stamp(s.owner, s.policy);
      return DONE;
    }
    if (parsed.nonInteractive) return failed('EPERM', 'sudo: a password is required');
    const cwd = (await this.canonical(dir, s.caller.cred)) ?? '';
    return this.pendingFor(s.caller.cred.ruid, async () => {
      const answer = await this.ask(s, { argv: [], path: '', cwd, bound: {}, validate: true });
      if ('error' in answer) return answer;
      if (!answer.person) await s.caller.report?.(NOT_STAMPED);
      this.stamped(s, answer);
      return DONE;
    });
  }

  private async pendingFor(uid: number, work: () => Promise<SudoResult>): Promise<SudoResult> {
    if (this.pending.has(uid)) return failed('EBUSY', 'sudo: another request is pending');
    this.pending.add(uid);
    try {
      return await work();
    } finally {
      this.pending.delete(uid);
    }
  }

  private stamped(s: Session, answer: Approved, bound: Record<string, string> = {}): void {
    if (answer.person && !s.parsed.reset) this.timestamps.stamp(s.owner, s.policy, bound);
  }

  private async always(
    self: Account,
    target: Account,
    line: RecordedRule,
    shown: boolean,
    grant: () => { grant: SudoGrant }
  ): Promise<SudoResult> {
    if (!shown || !recordable(line.cwd, line.argv)) return { ...grant(), notice: RAN_ONCE };
    if (!(await this.remember(self, target, line))) {
      return failed('EIO', 'sudo: the rule could not be recorded');
    }
    return grant();
  }

  private async listed(
    self: Account,
    root: boolean,
    rules: Rule[],
    defaults: DefaultsEntry[],
    pid: number
  ): Promise<SudoResult> {
    const host = this.o.hostname;
    if (root) {
      return {
        list: `User ${self.name} may run the following commands on ${host}:\n    (ALL) NOPASSWD: ALL\n`,
      };
    }
    if (rules.length === 0) {
      return failed('EPERM', `User ${self.name} is not allowed to run sudo on ${host}.`);
    }
    const shown: string[] = [];
    const reads = this.reads();
    for (const rule of rules) shown.push(described(rule, await this.writable(rule, pid, reads)));
    const lines = shown.join('\n');
    const params = defaults.flatMap((d) => d.params).join(', ');
    const matching =
      params === ''
        ? ''
        : `Matching Defaults entries for ${self.name} on ${host}:\n    ${params}\n\n`;
    return {
      list: `${matching}User ${self.name} may run the following commands on ${host}:\n${lines}\n`,
    };
  }

  private async ask(s: Session, asked: Asked): Promise<Approved | Failure> {
    const { caller, self, target, signal: requester } = s;
    const { argv, path, cwd } = asked;
    const shownPaths = promptPaths(asked.bound, asked.writableEnvFacts);
    if (!shownPaths)
      return failed(
        'E2BIG',
        asked.writableEnvFacts?.length
          ? 'sudo: too many user-writable path facts for an approval request'
          : 'sudo: too many user-writable file facts for an approval request'
      );
    const { approve } = this.o;
    if (!approve || requester.aborted) return failed('EACCES', DENIED);
    const createdAt = Date.now();
    const timeout = this.o.timeoutMs ?? SUDO_TIMEOUT_MS;
    const req: SudoRequest = {
      id: `sudo-${++this.next}-${crypto.randomUUID()}`,
      kind: 'sudo',
      user: self.name,
      uid: self.uid,
      target: target.name,
      argv: [...argv],
      path,
      cwd,
      pid: caller.pid,
      ...tagFields(caller.tags),
      ...(caller.tty ? { tty: caller.tty } : {}),
      createdAt,
      expiresAt: createdAt + timeout,
      always:
        asked.validate || asked.onceOnlyEnv
          ? false
          : recordable(cwd, [path, ...argv, ...Object.keys(asked.bound)]),
      stdin: caller.stdin,
      rootOnly: asked.validate ? {} : await this.rootOnly(cwd, argv.slice(1)),
      ...userWritable(asked.bound),
      ...(asked.changedManifests ? { changedManifests: asked.changedManifests } : {}),
      ...proofOf(asked),
      ...(asked.validate ? { validate: true as const } : {}),
      ...(caller.offline ? { network: false as const } : {}),
      ...(caller.folders ? { folders: caller.folders.entries } : {}),
      ...(asked.writableEnvFacts
        ? { writableSearchPaths: shownPaths.map((f) => f.path), writableEnvFacts: shownPaths }
        : { timestamp: true as const }),
    };
    const control = new AbortController();
    const timer = setTimeout(() => control.abort('expired'), timeout);
    const withdraw = () => control.abort('withdrawn');
    requester.addEventListener('abort', withdraw, { once: true });
    const ended = () =>
      control.signal.reason === 'expired'
        ? failed('ETIMEDOUT', 'sudo: the request expired')
        : failed('EINTR', 'sudo: the request was withdrawn');
    try {
      const answer = await answerOf(approve, req, control.signal);
      if (answer === ABORTED) return ended();
      const approved = approvalOf(answer);
      if (approved) return control.signal.aborted ? ended() : approved;
      return failed('EACCES', denialText(answer));
    } finally {
      clearTimeout(timer);
      requester.removeEventListener('abort', withdraw);
    }
  }

  private async remember(
    self: Account,
    target: Account,
    { cwd, argv, bound, routeSha256, chainSha256 }: RecordedRule
  ): Promise<boolean> {
    const { fs } = this.o;
    const path = `${SUDOERS_D}/${self.name}`;
    if (!NAME.test(self.name)) return false;
    try {
      await this.provision();
      if (!(await this.trusted(SUDOERS_D))) return false;
      const st = await fs.lstat(path).catch(() => undefined);
      if (st && !(await this.trusted(path))) return false;
      const old = st ? await fs.readFile(path, true) : '';
      const words = recordedCommand(argv);
      const line = `NOPASSWD ${self.name} (${target.name}) Cwd ${quoteWord(cwd)} Stdin none ${sha256Text(bound, routeSha256, chainSha256)}Cmnd ${words}\n`;
      const text = old === '' || old.endsWith('\n') ? `${old}${line}` : `${old}\n${line}`;
      await writeNames(fs, path, text);
      await fs.chown?.(path, { uid: 0, gid: 0, mode: 0o440, follow: false });
      return true;
    } catch {
      return false;
    }
  }

  private grantEnv(
    self: Account,
    target: Account,
    cred: Cred,
    argv: string[],
    file: string,
    cwd: string,
    term: string | undefined,
    kept: Readonly<Record<string, string>>
  ): Record<string, string> {
    const { TERM: _term, [TICKET_ENV]: _ticket, ...caller } = kept;
    return {
      ...this.o.env(),
      ...userEnv(target, this.o.pnpmHome),
      ...caller,
      PATH: SECURE_PATH,
      PWD: cwd,
      ...(term !== undefined && TERM.test(term) ? { TERM: term } : {}),
      SUDO_USER: self.name,
      SUDO_UID: String(cred.ruid),
      SUDO_GID: String(cred.rgid),
      SUDO_COMMAND: [file, ...argv.slice(1)].join(' '),
    };
  }
}
