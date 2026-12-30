import type { SyncFsResult } from '../realm/sync-fs-wire.ts';

const KEPT = 200;
const LONGEST = 600;
const TOLD: ReadonlySet<unknown> = new Set(['EIO', 'ENOSPC']);

interface Message {
  first: number;
  last: number;
  times: number;
  who?: string;
  text: string;
}

interface Asked {
  op: string;
  path?: unknown;
}

type Failed = Extract<SyncFsResult, { ok: false }>;

const reasons = new WeakMap<SyncFsResult, string>();

export function because(result: SyncFsResult, err: unknown): SyncFsResult {
  const reason = (err as { message?: unknown } | null)?.message;
  if (!result.ok && TOLD.has(result.errno) && typeof reason === 'string')
    reasons.set(result, reason);
  return result;
}

const stamp = (at: number): string => new Date(at).toISOString();

function plain(text: string): string {
  const line = text.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, (c) => JSON.stringify(c).slice(1, -1));
  return line.length > LONGEST ? `${line.slice(0, LONGEST)}…` : line;
}

function shown({ first, last, times, who, text }: Message): string {
  const again = times > 1 ? ` (${times} times, first ${stamp(first)})` : '';
  return `[${stamp(last)}] ${who ?? 'kernel'}: ${text}${again}\n`;
}

export class KernelMessages {
  private kept: Message[] = [];
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  text(): string {
    return this.kept.map(shown).join('');
  }

  answered(name: string, pid: number, asked: Asked, result: SyncFsResult): void {
    if (!result.ok) this.refused(name, pid, asked, result);
    else if (asked.op === 'async-settle' && result.kind === 'json')
      for (const one of result.json as Array<SyncFsResult | null>)
        if (one?.ok === false) this.refused(name, pid, asked, one);
  }

  readonly unheard = (err: unknown): void => {
    const { code, message } = (err ?? {}) as { code?: unknown; message?: unknown };
    if (TOLD.has(code)) this.keep(String(message));
  };

  told(line: string): void {
    this.keep(line);
  }

  private refused(name: string, pid: number, { op, path }: Asked, failed: Failed): void {
    const { errno } = failed;
    const message = reasons.get(failed) ?? failed.message;
    if (!TOLD.has(errno) || !message || message === errno) return;
    const at = this.kept.findIndex((m) => m.who === undefined && m.text === plain(message));
    if (at >= 0) this.kept.splice(at, 1);
    const where = typeof path === 'string' && !message.includes(path) ? ` ${path}` : '';
    this.keep(`${op}${where}: ${message}`, `${name}[${pid}]`);
  }

  private keep(line: string, name?: string): void {
    const text = plain(line);
    const who = name && plain(name);
    const last = this.now();
    const at = this.kept.findIndex((m) => m.who === who && m.text === text);
    const before = at < 0 ? undefined : this.kept.splice(at, 1)[0];
    this.kept.push({
      first: before?.first ?? last,
      last,
      times: (before?.times ?? 0) + 1,
      ...(who ? { who } : {}),
      text,
    });
    if (this.kept.length > KEPT) this.kept.shift();
  }
}
