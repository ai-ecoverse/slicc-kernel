export const CUTOVER_PROTOCOL = 'slicc7-cutover-v0' as const;
export type CutoverReason =
  | 'cutover-required'
  | 'close-other-tabs'
  | 'cutover-unavailable'
  | 'ambiguous-legacy-rename';
export type CutoverChoice = 'confirm' | 'retry' | 'cancel';
export interface CutoverScope {
  readonly key: string;
  readonly label?: string;
}
export interface CutoverNotice {
  readonly scope: CutoverScope;
  readonly reason: CutoverReason;
  readonly retryable: boolean;
}
export type ManagedWriterLease =
  | { readonly status: 'held'; release(): Promise<void> }
  | { readonly status: 'busy' | 'unknown' };
export interface CutoverV0 {
  protocol: typeof CUTOVER_PROTOCOL;
  signal?: AbortSignal;
  onBlocked(notice: CutoverNotice, signal: AbortSignal): Promise<CutoverChoice>;
  acquireManagedWriters(scope: CutoverScope, signal: AbortSignal): Promise<ManagedWriterLease>;
}
export type CutoverRequest = {
  op: 'cutover-init';
  id: number;
  protocol: typeof CUTOVER_PROTOCOL;
  root?: FileSystemDirectoryHandle;
  rootPath?: string[];
  metadata?: string | false;
};
type Ask =
  | { op: 'notice'; value: CutoverNotice }
  | { op: 'acquire'; value: CutoverScope }
  | { op: 'release' };
type Question = { attempt: number; seq: number; ask: Ask };
type Answer = { attempt: number; seq: number; value: string };
const denied = (message: string) =>
  Object.assign(new Error(message), { code: 'ECUTOVERUNAVAILABLE' });
const abort = () => new DOMException('Storage startup cancelled before commit', 'AbortError');
function check(signal: AbortSignal) {
  if (signal.aborted) throw abort();
}

export function cutoverHost(
  hooks: CutoverV0,
  attempt: number,
  send: (message: { cutoverReply: Answer }) => void
) {
  const controller = new AbortController(),
    signal = controller.signal;
  let last = 0,
    lease: Extract<ManagedWriterLease, { status: 'held' }> | undefined,
    releasing: Promise<void> | undefined;
  const cancelled = Promise.withResolvers<never>();
  const revoked = () => {
    controller.abort();
    cancelled.reject(abort());
  };
  hooks.signal?.addEventListener('abort', revoked, { once: true });
  if (hooks.signal?.aborted) revoked();
  const release = () => {
    if (lease) {
      const old = lease;
      lease = undefined;
      releasing = Promise.resolve().then(() => old.release());
    }
    return releasing ?? Promise.resolve();
  };
  async function acquire(scope: CutoverScope, seq: number): Promise<string> {
    if (lease) return 'unavailable';
    const got = await hooks.acquireManagedWriters(scope, signal);
    if (got.status === 'held') {
      if (signal.aborted || last !== seq) {
        await got.release();
        return 'unavailable';
      }
      lease = got;
    }
    return got.status;
  }
  async function answer(q: Question) {
    if (q.attempt !== attempt || q.seq <= last || signal.aborted) return;
    last = q.seq;
    let value: string = 'unavailable';
    try {
      if (q.ask.op === 'notice') value = await hooks.onBlocked(q.ask.value, signal);
      else if (q.ask.op === 'release') {
        await release();
        value = 'released';
      } else if (q.ask.op === 'acquire') value = await acquire(q.ask.value, q.seq);
    } catch {}
    if (!signal.aborted && q.seq === last) {
      try {
        send({ cutoverReply: { attempt, seq: q.seq, value } });
      } catch {
        controller.abort();
        cancelled.reject(denied('Cutover reply channel is unavailable'));
      }
    }
  }
  return {
    answer,
    cancelled: cancelled.promise,
    async close() {
      hooks.signal?.removeEventListener('abort', revoked);
      controller.abort();
      await release();
    },
  };
}

export function cutoverWorker(send: (m: { cutoverAsk: Question }) => void) {
  let seq = 0,
    waiting: { attempt: number; seq: number; resolve: (s: string) => void } | undefined;
  const ask = (attempt: number, question: Ask) =>
    new Promise<string>((resolve) => {
      waiting = { attempt, seq: ++seq, resolve };
      send({ cutoverAsk: { attempt, seq, ask: question } });
    });
  async function run(
    attempt: number,
    scope: CutoverScope,
    recheck?: () => Promise<'busy' | 'unavailable'>
  ): Promise<never> {
    const notice = (reason: CutoverReason, retryable = false) =>
      ask(attempt, { op: 'notice', value: { scope, reason, retryable } });
    const attemptVeto = async () => {
      const managed = await ask(attempt, { op: 'acquire', value: scope });
      if (managed !== 'held') return managed;
      let verdict: 'busy' | 'unavailable' = 'unavailable';
      if (recheck)
        try {
          verdict = await recheck();
        } catch {}
      if ((await ask(attempt, { op: 'release' })) !== 'released')
        throw denied('Managed writer release failed');
      return verdict;
    };
    const choice = await notice('cutover-required');
    if (choice === 'cancel') throw abort();
    if (choice !== 'confirm') throw denied('Confirmation required');
    for (;;) {
      if ((await attemptVeto()) === 'busy') {
        const again = await notice('close-other-tabs', true);
        if (again === 'retry') continue;
        if (again === 'cancel') throw abort();
        throw denied('Unexpected retry choice');
      }
      await notice('cutover-unavailable');
      throw denied(
        'This candidate cannot establish a kernel writer fence; no cutover was committed'
      );
    }
  }
  return {
    run,
    reply(answer: Answer) {
      if (waiting?.attempt !== answer.attempt || waiting.seq !== answer.seq) return;
      const r = waiting;
      waiting = undefined;
      r.resolve(answer.value);
    },
  };
}

export function checkCutover(hooks: CutoverV0, lease: boolean) {
  if (
    lease ||
    hooks.protocol !== CUTOVER_PROTOCOL ||
    typeof hooks.onBlocked !== 'function' ||
    typeof hooks.acquireManagedWriters !== 'function'
  )
    throw denied('Incompatible storage cutover option');
  if (hooks.signal) check(hooks.signal);
}
export function cutoverError(err: unknown): Error {
  const e = err as Error & { code?: string };
  if (e?.code === 'ECUTOVERABORTED' || e?.name === 'AbortError') return abort();
  return e?.code === 'ECUTOVERUNAVAILABLE' ? e : denied(e?.message ?? 'Cutover worker unavailable');
}
