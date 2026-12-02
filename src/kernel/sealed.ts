import type { UsersMode } from '../fs/types.ts';
import type { SudoStdin } from '../sudo.ts';
import type { Cred } from './cred.ts';
import { isStrings, stringRecord, TicketBook } from './exec-ticket.ts';
import { KernelError, type OpenAccess, OpenFile, type PollState } from './fd-table.ts';
import { type Anchors, anchorsOf } from './net/sealed-anchor.ts';
import { SessionScrubs } from './net/sealed-scrubs.ts';
import {
  SEALED_OAUTH_OPS,
  SEALED_OAUTH_TIMEOUT_MS,
  sealedOAuthError,
  sealedOAuthOperation,
  sealedOAuthReply,
  validateSealedOAuth,
} from './sealed-oauth.ts';
import {
  anchorsAskable,
  anchorsRequest,
  type SessionAnchorFields,
  type SessionFields,
  sessionAskable,
  sessionRequest,
  sessionValues,
} from './sealed-session.ts';

export const SEALED_PATH = '/dev/sealed';
export const SEALED_MAX_BYTES = 64 * 1024;
export const SEALED_TIMEOUT_MS = 10_000;
export const SEALED_ASK_TIMEOUT_MS = 305_000;
export const SEALED_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const SEALED_NAME_MAX = 128;
export const SEALED_PROMPT_MAX = 200;
const ASK_LIMIT = 4;
export const SEALED_PROMPT_CONTROL =
  /[\p{Cc}\p{Cs}\u2028\u2029\u115f\u1160\u3164\uffa0\ufff9-\ufffb\u{e0000}-\u{e007f}]|(?![\u200c\u200d])\p{Cf}/u;
export const SEALED_OPS: ReadonlySet<string> = new Set([
  'ask',
  'seal',
  'placeholder',
  'list',
  'test',
  'request',
  'status',
  'cancel',
  'materialize',
  'capabilities',
  ...SEALED_OAUTH_OPS,
]);

export interface SealedCaller {
  pid: number;
  ppid: number;
  uid: number;
  gid: number;
  user?: string;
  groups: number[];
  users: UsersMode;
  tag?: string;
  tags?: string[];
}

export function tagFields(tags: readonly string[] | undefined): { tag?: string; tags?: string[] } {
  const [tag] = tags ?? [];
  if (tag === undefined) return {};
  return (tags as readonly string[]).length > 1 ? { tag, tags: [...(tags as string[])] } : { tag };
}

export type SealedRequest = { v: 1; op: string; caller: SealedCaller } & Record<string, unknown>;

export type SealedHook = (req: SealedRequest, options: { signal: AbortSignal }) => Promise<object>;

export type SealedAbortReason = 'expired' | 'replaced' | 'timeout' | 'withdrawn';

export interface SealedProcessFacts {
  exe: string;
  argv: string[];
  cwd: string;
  tty: string | null;
}

export interface SealedRequester extends SealedProcessFacts {
  stdin: SudoStdin;
}

export type SealedRequesterOf = () => Promise<SealedRequester | undefined>;

const ASK_FIELDS: ReadonlySet<string> = new Set([
  'v',
  'op',
  'name',
  'prompt',
  'reveal',
  'replace',
  'caller',
  'requester',
]);

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export function parseSealed(bytes: Uint8Array): Record<string, unknown> {
  try {
    if (bytes.length > SEALED_MAX_BYTES) throw new KernelError('EMSGSIZE');
    let parsed: unknown;
    try {
      parsed = JSON.parse(decoder.decode(bytes));
    } catch {
      throw new KernelError('EINVAL');
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
      throw new KernelError('EINVAL');
    const req = parsed as Record<string, unknown>;
    if (req.v !== 1 || typeof req.op !== 'string' || !SEALED_OPS.has(req.op))
      throw new KernelError('EINVAL');
    if (req.op === 'materialize' && !materializable(req)) throw new KernelError('EINVAL');
    if (req.op === 'ask' && !askable(req)) throw new KernelError('EINVAL');
    if (sealedOAuthOperation(req.op)) validateSealedOAuth(req);
    return req;
  } finally {
    bytes.fill(0);
  }
}

function materializable(req: Record<string, unknown>): boolean {
  if (req.shellGrants !== true && !isStrings(req.names)) return false;
  return isStrings(req.argv) && typeof req.path === 'string' && typeof req.cwd === 'string';
}

function askable(req: Record<string, unknown>): boolean {
  if (Object.keys(req).some((key) => !ASK_FIELDS.has(key))) return false;
  const { name, prompt, reveal, replace } = req;
  if (typeof name !== 'string' || name.length > SEALED_NAME_MAX || !SEALED_NAME.test(name))
    return false;
  if (
    prompt !== undefined &&
    (typeof prompt !== 'string' ||
      SEALED_PROMPT_CONTROL.test(prompt) ||
      [...prompt].length > SEALED_PROMPT_MAX)
  )
    return false;
  return [reveal, replace].every((flag) => flag === undefined || typeof flag === 'boolean');
}

function askRequest(
  fields: Record<string, unknown>,
  caller: SealedCaller,
  requester: SealedRequester
): SealedRequest {
  return {
    v: 1,
    op: 'ask',
    name: fields.name,
    ...(fields.prompt !== undefined ? { prompt: fields.prompt } : {}),
    reveal: fields.reveal === true,
    replace: fields.replace === true,
    caller,
    requester,
  };
}

function errorReply(code: string, message: string): object {
  return { v: 1, error: { code, message } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function serialized(reply: object): string {
  let plain: unknown;
  try {
    const text = JSON.stringify(reply);
    plain = text === undefined ? undefined : JSON.parse(text);
  } catch (err) {
    return JSON.stringify(errorReply('EIO', lineOf(err)));
  }
  if (!isRecord(plain)) return JSON.stringify(errorReply('EIO', 'the vault gave no reply'));
  const { v: _, ...rest } = plain;
  return JSON.stringify({ v: 1, ...rest });
}

function lineOf(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return (text.split('\n')[0] ?? '').slice(0, 200);
}

interface Inflight {
  control: AbortController;
  done: Promise<void>;
}

class SealedChannel {
  private reply: Uint8Array | undefined;
  private offset = 0;
  private inflight: Inflight | undefined;
  private readonly broker: SealedBroker;
  readonly access: OpenAccess;

  constructor(broker: SealedBroker, access: OpenAccess) {
    this.broker = broker;
    this.access = access;
  }

  send(
    bytes: Uint8Array,
    caller: SealedCaller,
    gone: AbortSignal,
    requester: SealedRequesterOf = async () => undefined
  ): number {
    if (this.access === 'read') {
      bytes.fill(0);
      throw new KernelError('EBADF');
    }
    const length = bytes.length;
    const fields = parseSealed(bytes);
    this.drop();
    this.inflight?.control.abort('replaced');
    const control = new AbortController();
    const withdraw = () => control.abort('withdrawn');
    if (gone.aborted) withdraw();
    else gone.addEventListener('abort', withdraw, { once: true });
    const ask = fields.op === 'ask';
    const timer = setTimeout(
      () => control.abort(ask ? 'expired' : 'timeout'),
      ask
        ? this.broker.askTimeoutMs
        : SEALED_OAUTH_OPS.has(fields.op as string)
          ? this.broker.oauthTimeoutMs
          : this.broker.timeoutMs
    );
    const req = { ...fields, v: 1, op: fields.op as string, caller } as SealedRequest;
    const work = ask
      ? this.asking(fields, caller, requester, control.signal)
      : this.invoke(req, control.signal);
    const flight: Inflight = { control, done: Promise.resolve() };
    flight.done = this.untilReply(work, control.signal, sealedOAuthOperation(req.op)).then(
      async (reply) => {
        clearTimeout(timer);
        gone.removeEventListener('abort', withdraw);
        if (reply && req.op === 'materialize')
          await this.broker.tickets.record(req, reply, caller.pid);
        if (this.inflight !== flight) return;
        this.inflight = undefined;
        if (reply) this.reply = encoder.encode(serialized(reply));
      }
    );
    this.inflight = flight;
    return length;
  }

  private async asking(
    fields: Record<string, unknown>,
    caller: SealedCaller,
    requester: SealedRequesterOf,
    signal: AbortSignal
  ): Promise<object | undefined> {
    if (signal.aborted) return this.stopped(signal);
    const release = this.broker.reserveAsk(caller.pid);
    if (!release) return errorReply('EAGAIN', 'too many pending asks from this process');
    signal.addEventListener('abort', release, { once: true });
    try {
      const facts = await requester().catch(() => undefined);
      if (signal.aborted) return this.stopped(signal);
      if (!facts) return errorReply('EIO', 'the kernel has no record of this process');
      signal.removeEventListener('abort', release);
      return await this.invoke(askRequest(fields, caller, facts), signal);
    } finally {
      signal.removeEventListener('abort', release);
      release();
    }
  }

  private stopped(signal: AbortSignal, oauth = false): object | undefined {
    if (signal.reason === 'timeout')
      return oauth
        ? sealedOAuthError('ETIMEDOUT')
        : errorReply('ETIMEDOUT', 'the vault did not answer within 10 s');
    return signal.reason === 'expired' ? { v: 1, state: 'expired' } : undefined;
  }

  private async invoke(req: SealedRequest, signal: AbortSignal): Promise<object | undefined> {
    const hook = this.broker.hook;
    const oauth = sealedOAuthOperation(req.op);
    if (!hook)
      return oauth ? sealedOAuthError('ENOTCONN') : errorReply('ENOTCONN', 'no vault is connected');
    await Promise.resolve();
    if (signal.aborted) return undefined;
    try {
      const reply = await hook(req, { signal });
      return oauth
        ? sealedOAuthReply(req.op, reply)
        : isRecord(reply)
          ? reply
          : errorReply('EIO', 'the vault gave no reply');
    } catch (err) {
      return oauth ? sealedOAuthError() : errorReply('EIO', lineOf(err));
    }
  }

  private async untilReply(
    work: Promise<object | undefined>,
    signal: AbortSignal,
    oauth: boolean
  ): Promise<object | undefined> {
    if (signal.aborted) return this.stopped(signal, oauth);
    const stopped = Promise.withResolvers<undefined>();
    const stop = () => stopped.resolve(undefined);
    signal.addEventListener('abort', stop, { once: true });
    try {
      const reply = await Promise.race([work, stopped.promise]);
      return signal.aborted ? this.stopped(signal, oauth) : reply;
    } finally {
      signal.removeEventListener('abort', stop);
    }
  }

  private drop(): void {
    this.reply?.fill(0);
    this.reply = undefined;
    this.offset = 0;
  }

  async read(max: number, signal?: AbortSignal): Promise<Uint8Array> {
    if (this.access === 'write') throw new KernelError('EBADF');
    for (;;) {
      if (this.reply) {
        const out = this.reply.slice(this.offset, this.offset + max);
        this.offset += out.length;
        if (this.offset >= this.reply.length) this.drop();
        return out;
      }
      const flight = this.inflight;
      if (!flight) return new Uint8Array(0);
      await this.until(flight, signal);
    }
  }

  private async until(flight: Inflight, signal: AbortSignal | undefined): Promise<void> {
    if (!signal) return flight.done;
    if (signal.aborted) throw new KernelError('EINTR');
    let stop = (): void => {};
    const interrupted = new Promise<never>((_, reject) => {
      stop = () => reject(new KernelError('EINTR'));
      signal.addEventListener('abort', stop, { once: true });
    });
    try {
      await Promise.race([flight.done, interrupted]);
    } finally {
      signal.removeEventListener('abort', stop);
    }
  }

  poll(): PollState {
    return { readable: this.reply !== undefined || !this.inflight, writable: true, hangup: false };
  }

  async changed(signal?: AbortSignal): Promise<void> {
    const flight = this.inflight;
    if (flight) await this.until(flight, signal);
  }

  close(): void {
    this.inflight?.control.abort('withdrawn');
    this.inflight = undefined;
    this.drop();
  }
}

export interface ConsumeFields {
  ticket: string;
  stamp: SealedCaller;
  path: string;
  resolved: string;
  argv: string[];
  cwd: string;
  interpreters: string[];
  trusted: boolean;
}

export interface Swap {
  values: Record<string, string>;
  placeholders: Record<string, string>;
}

function swapOf(reply: unknown): Swap | undefined {
  if (!isRecord(reply) || reply.error !== undefined) return undefined;
  const values = stringRecord(reply.values);
  const placeholders = stringRecord(reply.placeholders);
  return values && placeholders ? { values, placeholders } : undefined;
}

export class SealedBroker {
  readonly hook: SealedHook | undefined;
  readonly users: UsersMode;
  readonly timeoutMs: number;
  readonly tagOf: (pid: number) => readonly string[] | undefined;
  readonly tickets = new TicketBook();
  readonly sessions = new SessionScrubs();
  private readonly pendingAsks = new Map<number, Set<symbol>>();
  askTimeoutMs = SEALED_ASK_TIMEOUT_MS;
  oauthTimeoutMs = SEALED_OAUTH_TIMEOUT_MS;
  userOf: (uid: number) => Promise<string | undefined> = async () => undefined;
  factsOf: (pid: number) => Promise<SealedProcessFacts | undefined> = async () => undefined;

  constructor(
    hook: SealedHook | undefined,
    users: UsersMode,
    timeoutMs = SEALED_TIMEOUT_MS,
    tagOf: (pid: number) => readonly string[] | undefined = () => undefined
  ) {
    this.hook = hook;
    this.users = users;
    this.timeoutMs = timeoutMs;
    this.tagOf = tagOf;
  }

  reserveAsk(pid: number): (() => void) | undefined {
    const pending = this.pendingAsks.get(pid) ?? new Set<symbol>();
    if (pending.size >= ASK_LIMIT) return undefined;
    const slot = Symbol();
    pending.add(slot);
    this.pendingAsks.set(pid, pending);
    const release = () => {
      clearTimeout(deadline);
      if (pending.delete(slot) && pending.size === 0) this.pendingAsks.delete(pid);
    };
    const deadline = setTimeout(release, this.askTimeoutMs);
    (deadline as { unref?: () => void }).unref?.();
    return release;
  }

  async stamp(
    ids: { pid: number; ppid: number },
    cred: Readonly<Cred>,
    tags: readonly string[] | undefined
  ): Promise<SealedCaller> {
    const user = await this.userOf(cred.euid).catch(() => undefined);
    return {
      pid: ids.pid,
      ppid: ids.ppid,
      uid: cred.euid,
      gid: cred.egid,
      ...(user !== undefined ? { user } : {}),
      groups: [...cred.groups],
      users: this.users,
      ...tagFields(tags),
    };
  }

  async consume(fields: ConsumeFields): Promise<Swap | undefined> {
    const req = { ...fields, v: 1, op: 'materializeConsume', caller: fields.stamp };
    return this.ask(req as SealedRequest, swapOf);
  }

  async sessionMaterialize(
    fields: SessionFields,
    now = Date.now()
  ): Promise<Record<string, string> | undefined> {
    if (!sessionAskable(fields, now)) return undefined;
    const req = sessionRequest(fields);
    return this.ask(req, (reply) => sessionValues(reply, req.placeholders));
  }

  async sessionAnchors(fields: SessionAnchorFields): Promise<Anchors | undefined> {
    if (!anchorsAskable(fields)) return undefined;
    return this.ask(anchorsRequest(fields), anchorsOf);
  }

  private async ask<T>(req: SealedRequest, parse: (reply: unknown) => T | undefined) {
    const { hook } = this;
    if (!hook) return undefined;
    const control = new AbortController();
    const timer = setTimeout(() => control.abort('timeout'), this.timeoutMs);
    const stopped = new Promise<undefined>((resolve) => {
      control.signal.addEventListener('abort', () => resolve(undefined), { once: true });
    });
    try {
      const asked = Promise.resolve()
        .then(() => hook(req, { signal: control.signal }))
        .then(parse, () => undefined);
      return await Promise.race([asked, stopped]);
    } finally {
      clearTimeout(timer);
      control.abort('done');
    }
  }

  open(access: OpenAccess = 'both'): OpenFile {
    const channel = new SealedChannel(this, access);
    return new OpenFile({
      ...(access === 'write' ? {} : { read: (max, signal) => channel.read(max, signal) }),
      ...(access === 'read'
        ? {}
        : {
            write: async () => {
              throw new KernelError('EINVAL');
            },
          }),
      poll: () => channel.poll(),
      changed: (signal) => channel.changed(signal),
      close: () => channel.close(),
      sealed: channel,
    });
  }
}

export type { SealedChannel };
