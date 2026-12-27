import { encodeName } from './fs/name-bytes.ts';
import { normalizePath } from './fs/types.ts';
import { argvDigest } from './kernel/exec-ticket.ts';

export const SUDOERS = '/etc/sudoers';
export const SUDOERS_D = '/etc/sudoers.d';

export const NAME = /^[a-z_][a-z0-9_.-]*$/;
const WORD = String.raw`(?:'[^']*'|"(?:[^"\\]|\\[\s\S])*"|\\[\s\S]|[^\s'"\\])+`;
const KERNEL_FORM = new RegExp(
  String.raw`^(NOPASSWD\s+)?(\S+)\s+(?:\(([^()]*)\)\s+)?(?:Cwd\s+(${WORD})\s+)?(?:Stdin\s+(\S+)\s+)?(?:ChainSha256\s+([a-f0-9]{64})\s+)?(?:RouteSha256\s+([a-f0-9]{64})\s+)?((?:Sha256\s+${WORD}\s+)*)Cmnd(?:\s+(.*))?$`
);
const SHA256_CLAUSE = new RegExp(String.raw`Sha256\s+(${WORD})`, 'g');
const HEX = /^[0-9a-f]{64}$/;
const SUDOERS_FORM = /^(\S+)\s+([^\s=]+)\s*=\s*(.*)$/;
const RUNAS = /^\(([^()]*)\)\s*/;
const TAG = /^([A-Z_]+)\s*:\s*/;
const OPTION = /^([A-Z_]+)=/;
const PLAIN = /^[A-Za-z0-9_@%+=:,./-]+$/;
const CONTROL = /[\p{Cc}\u2028\u2029\u{10F780}-\u{10F7FF}]/u;
const CONTROLS = /[\p{Cc}\u2028\u2029\u{10F780}-\u{10F7FF}]/gu;
const SHOWN_MAX = 60;
const DISPLAY_BYTES = 4096;
const encoder = new TextEncoder();

export const KERNEL_SYNTAX =
  '[NOPASSWD] <user|%group|ALL> [(<target>)] [Cwd <dir>] [Stdin none] [ChainSha256 <sha256>] [RouteSha256 <sha256>] [Sha256 none|<file>=<sha256>…] Cmnd <command…|*>';
export const SUDOERS_SYNTAX =
  '<user|%group|ALL> ALL=[(<target>[,<target>…])] [NOPASSWD:] <command…|ALL>';
const EXPECTED = `expected '${KERNEL_SYNTAX}' or '${SUDOERS_SYNTAX}'`;

export type Pattern = (string | null)[];

export interface Command {
  path: string;
  args?: Pattern[];
}

export interface Rule {
  nopasswd: boolean;
  who: string;
  target: string;
  cwd?: string;
  stdin?: 'none';
  sha256?: Record<string, string>;
  routeSha256?: string;
  chainSha256?: string;
  cmnd: Command | '*';
}

export type TimestampType = 'tty' | 'ppid' | 'global';

export interface Settings {
  timestampTimeout?: number;
  timestampType?: TimestampType;
}

export interface KeepOp {
  op: '=' | '+=' | '-=' | '!';
  names: string[];
}

export interface DefaultsEntry {
  who: string[] | null;
  settings: Settings;
  keep?: KeepOp[];
  params: string[];
}

export interface Resolved {
  timestampTimeout: number;
  timestampType: TimestampType;
  envKeep: string[];
  matching: DefaultsEntry[];
}

export const TIMESTAMP_TIMEOUT = 5;
export const TIMESTAMP_TYPE: TimestampType = 'tty';

export type PolicyLine = { rules: Rule[] } | { defaults: DefaultsEntry } | { error: string } | null;

export function hasControl(text: string): boolean {
  return CONTROL.test(text);
}

function withoutControl(text: string): string {
  return text.replace(CONTROLS, (ch) => {
    const n = ch.charCodeAt(0);
    if (n === 9) return '\\t';
    if (n === 10) return '\\n';
    if (n === 13) return '\\r';
    if (ch.length > 1) return `\\x${(encodeName(ch)[0] as number).toString(16)}`;
    if (n > 0xff) return `\\u${n.toString(16)}`;
    return `\\x${n.toString(16).padStart(2, '0')}`;
  });
}

function shown(text: string): string {
  const safe = withoutControl(text);
  const chars = [...safe];
  return `'${chars.length > SHOWN_MAX ? `${chars.slice(0, SHOWN_MAX - 1).join('')}…` : safe}'`;
}

function unescaped(double: string): string {
  return double.replace(/\\(["\\$`])/g, '$1');
}

export function splitWords(text: string): string[] | undefined {
  const piece = /'([^']*)'|"((?:[^"\\]|\\[\s\S])*)"|\\([\s\S])|([^\s'"\\]+)|(\s+)/y;
  const words: string[] = [];
  let word: string | undefined;
  while (piece.lastIndex < text.length) {
    const m = piece.exec(text);
    if (!m) return undefined;
    const [, single, double, escaped, plain, space] = m;
    if (space !== undefined) {
      if (word !== undefined) words.push(word);
      word = undefined;
      continue;
    }
    word =
      (word ?? '') + (single ?? (double !== undefined ? unescaped(double) : (escaped ?? plain)));
  }
  if (word !== undefined) words.push(word);
  return words;
}

function shellQuote(word: string): string {
  return PLAIN.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
}

export function quoteWord(word: string): string {
  return shellQuote(hasControl(word) ? withoutControl(word) : word);
}

function clip(text: string, bytes: number, marker = '…'): string {
  const { read } = encoder.encodeInto(text, new Uint8Array(bytes - encoder.encode(marker).length));
  return text.slice(0, read) + marker;
}

function limitText(text: string, bytes: number): string {
  return encoder.encode(text.slice(0, bytes + 1)).length > bytes ? clip(text, bytes) : text;
}

export function auditField(value: string, bytes = 256): string {
  return limitText(quoteWord(value.slice(0, bytes + 1)), bytes);
}

export async function commandDisplay(
  prefix: string,
  argv: readonly string[],
  suffix = '',
  fullArgv = argv
): Promise<string> {
  const before = limitText(prefix, 2048);
  const after = limitText(suffix, 512);
  const limit = DISPLAY_BYTES - encoder.encode(before + after).length;
  let room = limit;
  let text = '';
  for (const [i, arg] of argv.entries()) {
    const part = (i ? ' ' : '') + quoteWord(arg.slice(0, room + 1));
    room -= encoder.encode(part).length;
    if (room < 0) {
      const marker = `… [sha256=${await argvDigest(fullArgv)}]`;
      return before + clip(text + part, limit, marker) + after;
    }
    text += part;
  }
  return before + text + after;
}

export function wordDisplay(argv: readonly string[], suffix: string): Promise<string> {
  return commandDisplay('sudo: ', argv.slice(0, 1), suffix, argv);
}

function addPart(word: Pattern, part: string | null): void {
  const last = word.length - 1;
  if (part === null) {
    if (word[last] !== null) word.push(null);
  } else if (typeof word[last] === 'string') word[last] += part;
  else word.push(part);
}

function addPlain(word: Pattern, plain: string): void {
  for (const [i, part] of plain.split('*').entries()) {
    if (i > 0) addPart(word, null);
    if (part !== '') addPart(word, part);
  }
}

function splitPatterns(text: string): Pattern[] | undefined {
  const piece = /'([^']*)'|"((?:[^"\\]|\\[\s\S])*)"|\\([\s\S])|([^\s'"\\]+)|(\s+)/y;
  const words: Pattern[] = [];
  let word: Pattern | undefined;
  while (piece.lastIndex < text.length) {
    const m = piece.exec(text);
    if (!m) return undefined;
    const [, single, double, escaped, plain, space] = m;
    if (space !== undefined) {
      if (word !== undefined) words.push(word);
      word = undefined;
      continue;
    }
    word ??= [];
    if (plain !== undefined) addPlain(word, plain);
    else addPart(word, single ?? (double !== undefined ? unescaped(double) : (escaped as string)));
  }
  if (word !== undefined) words.push(word);
  return words;
}

const literal = (pattern: Pattern): string => pattern.map((p) => p ?? '*').join('');
const isAny = (pattern: Pattern | undefined): boolean =>
  pattern?.length === 1 && pattern[0] === null;

function literalWord(word: string, quote: typeof quoteWord): string {
  if (!word.includes('*')) return quote(word);
  const bare = word.replaceAll('*', '');
  return bare === '' || PLAIN.test(bare) ? word.replaceAll('*', '\\*') : quote(word);
}

function patternWord(pattern: Pattern, quote: typeof quoteWord): string {
  if (pattern.length === 1 && typeof pattern[0] === 'string') return literalWord(pattern[0], quote);
  return pattern.map((p) => (p === null ? '*' : literalWord(p, quote))).join('');
}

function globMatch(
  items: number,
  subjects: number,
  star: (i: number) => boolean,
  one: (i: number, j: number) => boolean
): boolean {
  let i = 0;
  let j = 0;
  let back = -1;
  let from = 0;
  while (j < subjects) {
    if (i < items && star(i)) {
      back = i++;
      from = j;
    } else if (i < items && one(i, j)) {
      i++;
      j++;
    } else if (back >= 0) {
      i = back + 1;
      j = ++from;
    } else return false;
  }
  while (i < items && star(i)) i++;
  return i === items;
}

function wordMatch(pattern: Pattern, arg: string): boolean {
  if (pattern.every((p) => p !== null)) return literal(pattern) === arg;
  const chars = pattern.flatMap((p) => (p === null ? [null] : [...p]));
  const subject = [...arg];
  return globMatch(
    chars.length,
    subject.length,
    (i) => chars[i] === null,
    (i, j) => chars[i] === subject[j]
  );
}

export function commandMatches(cmnd: Command | '*', argv: readonly string[]): boolean {
  if (cmnd === '*') return true;
  const [path, ...args] = argv;
  if (path !== cmnd.path) return false;
  const want = cmnd.args;
  if (want === undefined) return true;
  return globMatch(
    want.length,
    args.length,
    (i) => isAny(want[i]),
    (i, j) => wordMatch(want[i] as Pattern, args[j] as string)
  );
}

function formatCommand(cmnd: Command, quote: typeof quoteWord): string {
  const path = quote(cmnd.path);
  if (cmnd.args === undefined) return path;
  if (cmnd.args.length === 0) return `${path} ""`;
  return [path, ...cmnd.args.map((arg) => patternWord(arg, quote))].join(' ');
}

export function commandText(cmnd: Command): string {
  return formatCommand(cmnd, quoteWord);
}

function validWho(who: string): boolean {
  if (who === 'ALL') return true;
  return NAME.test(who.startsWith('%') ? who.slice(1) : who);
}

function whoError(who: string): string | undefined {
  if (validWho(who)) return undefined;
  if (who.includes(',')) return `expected one user, %group or ALL per line, not ${shown(who)}`;
  return `expected a user name, %group or ALL first, not ${shown(who)}`;
}

function cwdOf(word: string): string {
  const words = splitWords(word);
  const path = words?.length === 1 ? (words[0] as string) : '';
  return path.startsWith('/') ? normalizePath(path) : '';
}

function commandOf(text: string, after: string): Command | string {
  const words = splitPatterns(text);
  if (words === undefined) return 'a quote in the command is not closed, or it ends in a \\';
  const [first, ...args] = words;
  const path = first ? literal(first) : '';
  if (path === '') return `expected a command after ${after}`;
  if (!path.startsWith('/')) return `expected an absolute command path, not ${shown(path)}`;
  const only = args.length === 1 && args[0]?.length === 1 && args[0][0] === '';
  if (only && /\s""$/.test(text)) return { path, args: [] };
  return args.length === 0 ? { path } : { path, args };
}

function sha256Of(clauses: string): Record<string, string> | string {
  if (/^Sha256\s+none\s*$/.test(clauses)) return {};
  const files: Record<string, string> = {};
  for (const [, word = ''] of clauses.matchAll(SHA256_CLAUSE)) {
    const [text = ''] = splitWords(word) ?? [];
    const at = text.lastIndexOf('=');
    const path = text.slice(0, at);
    const hex = text.slice(at + 1).toLowerCase();
    if (!path.startsWith('/') || !HEX.test(hex)) {
      return `Sha256 expects <absolute file>=<sha256 in hex>, not ${shown(word)}`;
    }
    files[normalizePath(path)] = hex;
  }
  return files;
}

export function sha256Text(
  files: Readonly<Record<string, string>>,
  routeSha256?: string,
  chainSha256?: string
): string {
  const chain = chainSha256 ? `ChainSha256 ${chainSha256} ` : '';
  if (!Object.keys(files).length) return `${chain}Sha256 none `;
  const route = routeSha256 ? `RouteSha256 ${routeSha256} ` : '';
  return (
    chain +
    route +
    Object.entries(files)
      .map(([path, hex]) => `Sha256 ${quoteWord(`${path}=${hex}`)} `)
      .join('')
  );
}

function targetError(list: string): string {
  if (list.includes(',')) {
    return `(${list}) names one user in this form: write one line per user, or use '${SUDOERS_SYNTAX}'`;
  }
  return `expected one user name or ALL in (…), not ${shown(`(${list})`)}`;
}

function kernelRules(m: RegExpExecArray): Rule[] | string {
  const [
    ,
    nopasswd,
    who = '',
    target = 'root',
    dir,
    stdin,
    chainSha256,
    routeSha256,
    sums = '',
    rest = '',
  ] = m;
  const bad = whoError(who);
  if (bad !== undefined) return bad;
  if (target !== 'ALL' && !NAME.test(target)) return targetError(target);
  const cwd = dir === undefined ? undefined : cwdOf(dir);
  if (cwd === '') return `Cwd expects one absolute directory, not ${shown(dir as string)}`;
  if (stdin !== undefined && stdin !== 'none') return `Stdin takes none, not ${shown(stdin)}`;
  const sha256 = sha256Of(sums);
  if (typeof sha256 === 'string') return sha256;
  if (routeSha256 && !Object.keys(sha256).length) return 'RouteSha256 requires Sha256';
  if (chainSha256 && !sums) return 'ChainSha256 requires Sha256';
  const rule = {
    nopasswd: !!nopasswd,
    who,
    target,
    ...(cwd !== undefined ? { cwd } : {}),
    ...(stdin === 'none' ? { stdin: 'none' as const } : {}),
    ...(sums === '' ? {} : { sha256 }),
    ...(routeSha256 ? { routeSha256 } : {}),
    ...(chainSha256 ? { chainSha256 } : {}),
  };
  const text = rest.trim();
  if (text === '*') return [{ ...rule, cmnd: '*' }];
  const cmnd = commandOf(text, 'Cmnd: an absolute path, or *');
  return typeof cmnd === 'string' ? cmnd : [{ ...rule, cmnd }];
}

function runasOf(list: string): string[] | string {
  const colon = list.indexOf(':');
  const names = (colon < 0 ? list : list.slice(0, colon)).split(',').map((s) => s.trim());
  const groups =
    colon < 0
      ? []
      : list
          .slice(colon + 1)
          .split(',')
          .map((s) => s.trim());
  if (names.length === 1 && names[0] === '') {
    return colon < 0
      ? '() names no user to run as: name one, or leave the (…) out for root'
      : `(${list}) runs as the caller with another group, which the kernel's sudo can't do`;
  }
  for (const name of names) {
    if (name === 'ALL' || NAME.test(name)) continue;
    return `expected user names or ALL to run as, not ${shown(name)} (no %group, #uid or !user)`;
  }
  for (const group of groups) {
    if (group === '' || group === 'ALL' || NAME.test(group)) continue;
    return `expected group names or ALL after ':' in (…), not ${shown(group)}`;
  }
  return names.includes('ALL') ? ['ALL'] : [...new Set(names)];
}

function tagsOf(spec: string): { nopasswd: boolean; rest: string } | string {
  let rest = spec;
  let nopasswd = false;
  for (;;) {
    const option = OPTION.exec(rest);
    if (option) {
      const hint =
        option[1] === 'CWD' ? ": the kernel form's Cwd <dir> limits where it may run" : '';
      return `the ${option[1]}= option isn't supported${hint}`;
    }
    const tag = TAG.exec(rest);
    if (!tag) return { nopasswd, rest };
    if (tag[1] === 'NOPASSWD') nopasswd = true;
    else if (tag[1] === 'PASSWD') nopasswd = false;
    else return `the ${tag[1]}: tag isn't supported: only NOPASSWD: and PASSWD: are`;
    rest = rest.slice(tag[0].length);
  }
}

function separatorError(text: string): string | undefined {
  const body = /\s""$/.test(text) ? text.slice(0, -2) : text;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === '\\') i++;
    else if (ch === '#' && /\s/.test(body[i - 1] ?? '')) {
      return "a # comment after a rule isn't supported: put it on a line of its own";
    } else if (ch === ',' || ch === ':') {
      return `an unescaped '${ch}' separates entries in sudoers: write one command per line, or escape it as '\\${ch}'`;
    } else if (ch === '"' || ch === "'") {
      return `quotes aren't sudoers syntax: escape with \\, or quote in the form '${KERNEL_SYNTAX}'`;
    }
  }
  return undefined;
}

function sudoersCommand(text: string): Command | string {
  if (text === '') return "expected a command after '=': an absolute path, or ALL";
  if (text.startsWith('!'))
    return "a negated command (!) isn't supported: allow what may run instead";
  const bad = separatorError(text);
  if (bad !== undefined) return bad;
  const cmnd = commandOf(text, "'=': an absolute path, or ALL");
  if (typeof cmnd === 'string') return cmnd;
  if (/[*?[]/.test(cmnd.path))
    return `a wildcard in the command path isn't supported: name the command`;
  if (cmnd.path.endsWith('/')) return "a directory isn't supported as a command: name each command";
  return cmnd;
}

function sudoersRules(m: RegExpExecArray): Rule[] | string {
  const [, who = '', host = '', spec = ''] = m;
  const bad = whoError(who);
  if (bad !== undefined) return bad;
  if (host !== 'ALL') return `the host must be ALL (the kernel is one host), not ${shown(host)}`;
  let rest = spec;
  let targets = ['root'];
  const runas = RUNAS.exec(rest);
  if (runas) {
    const found = runasOf(runas[1] as string);
    if (typeof found === 'string') return found;
    targets = found;
    rest = rest.slice(runas[0].length);
  } else if (rest.startsWith('(')) return 'the ( of the run-as list is not closed';
  const tags = tagsOf(rest);
  if (typeof tags === 'string') return tags;
  const text = tags.rest.trim();
  const cmnd = text === 'ALL' ? '*' : sudoersCommand(text);
  if (cmnd !== '*' && typeof cmnd === 'string') return cmnd;
  return targets.map((target) => ({ nopasswd: tags.nopasswd, who, target, cmnd }));
}

function directiveError(text: string): string | null | undefined {
  const include = /^[#@](include(?:dir)?)\s+(.*)$/.exec(text);
  if (include) {
    const dir = include[1] === 'includedir' && normalizePath(include[2]?.trim() ?? '');
    if (dir === SUDOERS_D) return null;
    return `${include[1]} isn't supported: the kernel reads ${SUDOERS} and every file in ${SUDOERS_D}`;
  }
  if (text.startsWith('#')) {
    return /^#-?\d+\s+\S+\s*=/.test(text)
      ? "a #uid isn't supported: name the user, %group or ALL"
      : null;
  }
  const first = /^\S+/.exec(text)?.[0] ?? '';
  if (/^[A-Z][A-Za-z]*_Alias$/.test(first)) {
    return "aliases aren't supported: name the users, targets and commands in each line";
  }
  return undefined;
}

function legacyApproval(line: string, file: string | undefined, rule: Rule): Rule {
  const { cmnd } = rule;
  if (cmnd === '*' || !rule.nopasswd || rule.sha256 !== undefined) return rule;
  if (file !== `${SUDOERS_D}/${rule.who}` || !NAME.test(rule.who) || !NAME.test(rule.target)) {
    return rule;
  }
  const quote = rule.stdin === undefined ? shellQuote : quoteWord;
  const cwd = rule.cwd === undefined ? '' : `Cwd ${quote(rule.cwd)} `;
  const stdin = rule.stdin === undefined ? '' : 'Stdin none ';
  const prefix = `NOPASSWD ${rule.who} (${rule.target}) ${cwd}${stdin}Cmnd `;
  if (!line.startsWith(prefix)) return rule;
  const words = line.slice(prefix.length).trimEnd();
  if (cmnd.args === undefined) {
    if (words !== quote(cmnd.path)) return rule;
    return { ...rule, cmnd: { ...cmnd, args: [] }, ...(stdin ? {} : { sha256: {} }) };
  }
  if (cmnd.args.some((arg) => arg.includes(null))) return rule;
  const current = rule.cwd !== undefined && words === formatCommand(cmnd, quote);
  const earliest = !stdin && words === [cmnd.path, ...cmnd.args.map(literal)].map(quote).join(' ');
  return current || earliest ? { ...rule, sha256: {} } : rule;
}

function kernelLine(m: RegExpExecArray, line: string, file: string | undefined): PolicyLine {
  const rules = kernelRules(m);
  if (typeof rules === 'string') return { error: rules };
  return { rules: rules.map((rule) => legacyApproval(line, file, rule)) };
}

const DEFAULTS = /^Defaults(?=[:@>!\s]|$)/;
const DEFAULTS_ONLY = `Defaults aren't supported, except timestamp_timeout, timestamp_type and env_keep for everyone, a user or a %group: this line changes nothing`;
const DEFAULTS_EXPECTED =
  'expected timestamp_timeout=<minutes>, timestamp_type=<type> or env_keep+="<names>" after Defaults';
const PARAM = /^(!*)([A-Za-z_]+)(?:\s*([-+]?=)\s*(.*))?$/s;
const MINUTES = /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)$/;
const TYPES: readonly string[] = ['tty', 'ppid', 'global'];
const KEEP_OPS: readonly string[] = ['=', '+=', '-='];

function defaultsValue(raw: string): string {
  const quoted = /^"(.*)"$/s.exec(raw);
  return quoted ? (quoted[1] as string) : raw;
}

interface Param {
  text: string;
  negated: boolean;
  op: string | undefined;
  value: string;
}

function timeoutParam({ text, negated, op, value }: Param): Settings | string {
  if (negated && op === undefined) return { timestampTimeout: 0 };
  if (negated || op !== '=' || !MINUTES.test(value) || !Number.isFinite(Number(value))) {
    return `timestamp_timeout takes minutes, such as =5 or =2.5 (0 always asks, below 0 never expires), not ${shown(text)}`;
  }
  return { timestampTimeout: Number(value) };
}

function typeParam({ text, negated, op, value }: Param): Settings | string {
  if (!negated && op === '=' && TYPES.includes(value)) {
    return { timestampType: value as TimestampType };
  }
  if (value === 'kernel') return "timestamp_type=kernel isn't supported: use tty, ppid or global";
  return `timestamp_type takes =tty, =ppid or =global, not ${shown(text)}`;
}

interface Read {
  settings: Settings;
  keep?: KeepOp;
  text: string;
}

function keepValue(names: readonly string[]): string {
  const text = names.join(' ');
  return names.length === 1 ? text : `"${text}"`;
}

function keepParam(
  param: string,
  bangs: string,
  op: string | undefined,
  raw: string
): Read | string {
  if (bangs === '!' && op === undefined) {
    return { settings: {}, keep: { op: '!', names: [] }, text: '!env_keep' };
  }
  const quoted = /^"(.*)"$/s.exec(raw);
  const value = (quoted ? (quoted[1] as string) : raw).trim();
  const names = value === '' ? [] : value.split(/[ \t]+/);
  const named = names.every((name) => !/["\\]/.test(name) && !hasControl(name));
  const listed = quoted ? named : named && names.length === 1;
  if (bangs !== '' || op === undefined || !KEEP_OPS.includes(op) || !listed) {
    return `env_keep takes a double-quoted, space-separated list of names, or one name without quotes, after =, += or -= (!env_keep empties the list), not ${shown(param)}`;
  }
  return {
    settings: {},
    keep: { op: op as KeepOp['op'], names },
    text: `env_keep${op}${keepValue(names)}`,
  };
}

function defaultsParam(param: string): Read | string {
  const m = PARAM.exec(param);
  if (!m) return DEFAULTS_ONLY;
  const [, bangs = '', name, op, raw = ''] = m;
  if (name === 'env_keep') return keepParam(param, bangs, op, raw.trim());
  const read: Param = { text: param, negated: bangs !== '', op, value: defaultsValue(raw.trim()) };
  const settings =
    name === 'timestamp_timeout'
      ? timeoutParam(read)
      : name === 'timestamp_type'
        ? typeParam(read)
        : DEFAULTS_ONLY;
  if (typeof settings === 'string') return settings;
  const value = settings.timestampTimeout ?? settings.timestampType;
  return { settings, text: `${name}=${value}` };
}

function defaultsWho(binding: string): string[] | null | string {
  if (binding === '') return null;
  if (!binding.startsWith(':')) return DEFAULTS_ONLY;
  const who = binding.slice(1).split(',');
  for (const name of who) {
    if (!validWho(name))
      return `expected users, %groups or ALL after Defaults:, not ${shown(name)}`;
  }
  return who;
}

function splitParams(list: string): string[] {
  const params: string[] = [];
  let from = 0;
  let quoted = false;
  for (let i = 0; i < list.length; i++) {
    if (list[i] === '"') quoted = !quoted;
    else if (list[i] === ',' && !quoted) {
      params.push(list.slice(from, i));
      from = i + 1;
    }
  }
  params.push(list.slice(from));
  return params;
}

function defaultsLine(text: string): PolicyLine {
  const m = /^Defaults(\S*)(?:\s+(.*))?$/s.exec(text);
  const who = defaultsWho(m?.[1] ?? '');
  if (typeof who === 'string') return { error: who };
  const list = (m?.[2] ?? '').trim();
  if (list === '') return { error: DEFAULTS_EXPECTED };
  const settings: Settings = {};
  const keep: KeepOp[] = [];
  const params: string[] = [];
  for (const param of splitParams(list)) {
    const read = defaultsParam(param.trim());
    if (typeof read === 'string') return { error: read };
    Object.assign(settings, read.settings);
    if (read.keep) keep.push(read.keep);
    params.push(read.text);
  }
  return { defaults: { who, settings, ...(keep.length > 0 ? { keep } : {}), params } };
}

function keepList(entries: readonly DefaultsEntry[]): string[] {
  let list: string[] = [];
  for (const { op, names } of entries.flatMap((e) => e.keep ?? [])) {
    if (op === '=' || op === '!') list = [];
    for (const name of names) {
      const at = list.indexOf(name);
      if (op !== '-=' && at < 0) list.push(name);
      else if (op === '-=' && at >= 0) list.splice(at, 1);
    }
  }
  return list;
}

function seek(entry: string, from: number, ch: string | undefined, stop: number): number {
  let at = from;
  while (at !== stop && at < entry.length && entry[at] !== ch) at++;
  return at;
}

function wildEnd(pattern: string, entry: string, star: number, sep: number): number | undefined {
  let len = star;
  let sawSep = false;
  for (let at = star; at < pattern.length; at++, len++) {
    if (pattern[at] === '*') {
      while (pattern[at] === '*') at++;
      if (at === pattern.length) return len;
      sawSep ||= pattern[at] === '=';
      len = seek(entry, len, pattern[at], sawSep ? -1 : sep);
    }
    if (entry[len] !== pattern[at]) return undefined;
  }
  return len === sep || len === entry.length ? len : undefined;
}

function envPatternMatch(pattern: string, entry: string): boolean | undefined {
  const eq = entry.indexOf('=');
  const sep = eq < 0 ? entry.length : eq;
  const star = pattern.indexOf('*');
  const prefix = star < 0 ? pattern.length : star;
  if (!entry.startsWith(pattern.slice(0, prefix))) return undefined;
  const whole = prefix === sep || prefix === entry.length ? prefix : undefined;
  const len = star < 0 ? whole : wildEnd(pattern, entry, star, sep);
  return len === undefined ? undefined : len > sep + 1;
}

export function keptEnv(
  env: Readonly<Record<string, string>>,
  keep: readonly string[]
): Record<string, string> {
  const kept: Record<string, string> = {};
  const patterns = [...keep].reverse();
  for (const [name, value] of Object.entries(env)) {
    const entries =
      name === 'LOGNAME' || name === 'USER' ? ['LOGNAME', 'USER'] : [`${name}=${value}`];
    let full: boolean | undefined;
    for (const pattern of patterns) {
      for (const entry of entries) full ??= envPatternMatch(pattern, entry);
      if (full !== undefined) break;
    }
    if (full === undefined || (!full && value.startsWith('() '))) continue;
    kept[name] = value;
  }
  const user = kept.LOGNAME ?? kept.USER;
  if (user !== undefined) {
    kept.LOGNAME ??= user;
    kept.USER ??= user;
  }
  return kept;
}

export function resolveDefaults(
  entries: readonly DefaultsEntry[],
  applies: (who: string) => boolean
): Resolved {
  const everyone = entries.filter((e) => e.who === null);
  const mine = entries.filter((e) => e.who?.some(applies));
  const matching = [...everyone, ...mine];
  const settings: Settings = Object.assign({}, ...matching.map((e) => e.settings));
  return {
    timestampTimeout: settings.timestampTimeout ?? TIMESTAMP_TIMEOUT,
    timestampType: settings.timestampType ?? TIMESTAMP_TYPE,
    envKeep: keepList(matching),
    matching,
  };
}

export function defaultsText(entries: readonly DefaultsEntry[]): string[] {
  const all = resolveDefaults(entries, () => false);
  const keep = all.envKeep.length === 0 ? '' : `, env_keep="${all.envKeep.join(' ')}"`;
  return [
    `Defaults timestamp_timeout=${all.timestampTimeout}, timestamp_type=${all.timestampType}${keep}`,
    ...entries
      .filter((e) => e.who !== null)
      .map((e) => `Defaults:${(e.who as string[]).join(',')} ${e.params.join(', ')}`),
  ];
}

export function parseLine(line: string, file?: string): PolicyLine {
  const text = line.trim();
  if (text === '') return null;
  if (DEFAULTS.test(text)) return defaultsLine(text);
  const directive = directiveError(text);
  if (directive !== undefined) return directive === null ? null : { error: directive };
  const kernel = KERNEL_FORM.exec(text);
  if (kernel) return kernelLine(kernel, line, file);
  const sudoers = SUDOERS_FORM.exec(text);
  if (!sudoers) return { error: EXPECTED };
  const rules = sudoersRules(sudoers);
  return typeof rules === 'string' ? { error: rules } : { rules };
}

export interface PolicyError {
  line: number;
  message: string;
}

export interface Policy {
  rules: Rule[];
  defaults: DefaultsEntry[];
  errors: PolicyError[];
}

export function parsePolicy(text: string, file?: string): Policy {
  const rules: Rule[] = [];
  const defaults: DefaultsEntry[] = [];
  const errors: PolicyError[] = [];
  for (const [n, line] of text.split('\n').entries()) {
    const parsed = parseLine(line, file);
    if (parsed === null) continue;
    if ('error' in parsed) errors.push({ line: n + 1, message: parsed.error });
    else if ('defaults' in parsed) defaults.push(parsed.defaults);
    else rules.push(...parsed.rules);
  }
  return { rules, defaults, errors };
}
