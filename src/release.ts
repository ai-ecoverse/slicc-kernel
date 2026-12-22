import { META_DB } from './fs/meta.ts';
import { dirsChannel } from './fs/notice.ts';
import {
  askerLock,
  type LockManagerLike,
  lockManager,
  RELEASE_VERSION,
  type ReleaseAsk,
  releaseMarker,
} from './fs/remote.ts';
import { metadataName, rootId } from './fs/roots.ts';

export interface ReleaseOptions {
  reason: 'replace' | 'remove';
  metadata?: string;
  root?: FileSystemDirectoryHandle;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export const RELEASE_TIMEOUT_MS = 2000;
const PRUNE_MS = 100;
const SETTLE_MS = 50;

interface Answer {
  releaseAnswer?: string;
  releaseCommitted?: string;
  tab?: string;
  ok?: true;
  refused?: string;
}

type Phase = 'releaseAnswer' | 'releaseCommitted';

function refused(message: string): DOMException {
  return new DOMException(message, 'NoModificationAllowedError');
}

async function tabsOf(
  locks: LockManagerLike,
  name: string
): Promise<{ tabs: Set<string>; speakers: Set<string> }> {
  const held = ((await locks.query()).held ?? []).map((lock) => lock.name ?? '');
  const tabs = new Set(
    held.filter((n) => n.startsWith(`${name}:`)).map((n) => n.slice(name.length + 1))
  );
  const marker = releaseMarker(name, '');
  const speakers = new Set(
    held.filter((n) => n.startsWith(marker)).map((n) => n.slice(marker.length))
  );
  return { tabs, speakers };
}

async function kernelTabs(locks: LockManagerLike, name: string): Promise<Set<string>> {
  let seen = await tabsOf(locks, name);
  if ([...seen.tabs].some((tab) => !seen.speakers.has(tab))) {
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
    seen = await tabsOf(locks, name);
  }
  const older = [...seen.tabs].filter((tab) => !seen.speakers.has(tab));
  if (older.length > 0)
    throw refused(`a tab runs a kernel too old to release files (${older.join(', ')})`);
  return seen.tabs;
}

function answered(
  channel: BroadcastChannel,
  locks: LockManagerLike,
  name: string,
  ask: ReleaseAsk,
  phase: Phase,
  waiting: Set<string>,
  options: ReleaseOptions,
  deadline: number,
  heard = new Set<string>()
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const end = (err?: unknown) => {
      clearTimeout(timer);
      clearInterval(pruning);
      options.signal?.removeEventListener('abort', aborted);
      channel.onmessage = null;
      if (err === undefined) resolve();
      else reject(err);
    };
    const settle = () => {
      if (waiting.size === 0) end();
    };
    const aborted = () => end(options.signal?.reason ?? new DOMException('aborted', 'AbortError'));
    const late = () => new DOMException(`${ask.path}: no answer in time`, 'TimeoutError');
    channel.onmessage = ({ data }: MessageEvent<Answer>) => {
      if (data?.[phase] !== ask.id || data.tab === undefined || !waiting.has(data.tab)) return;
      if (data.ok !== true) {
        end(
          data.refused === 'expired'
            ? late()
            : refused(`${ask.path}: a kernel tab refused to release it (${data.refused})`)
        );
        return;
      }
      heard.add(data.tab);
      waiting.delete(data.tab);
      settle();
    };
    const timer = setTimeout(() => end(late()), Math.max(0, deadline - Date.now()));
    const pruning = setInterval(() => {
      void tabsOf(locks, name).then(({ tabs }) => {
        for (const tab of [...waiting]) if (!tabs.has(tab)) waiting.delete(tab);
        settle();
      });
    }, PRUNE_MS);
    options.signal?.addEventListener('abort', aborted, { once: true });
    channel.postMessage(
      phase === 'releaseAnswer' ? { releaseAsk: ask } : { releaseCommit: ask.id }
    );
    settle();
  });
}

async function metadataOf(options: ReleaseOptions): Promise<string> {
  if (options.metadata !== undefined || !options.root) return options.metadata ?? META_DB;
  const top = await globalThis.navigator?.storage?.getDirectory?.().catch(() => undefined);
  return metadataName(top, options.root, (root) => rootId(indexedDB, root));
}

export async function requestRelease<T>(
  path: string,
  options: ReleaseOptions,
  write: () => Promise<T>
): Promise<T> {
  options.signal?.throwIfAborted();
  const locks = lockManager();
  if (!locks) return write();
  const name = `${dirsChannel(await metadataOf(options))}:watch`;
  const id = crypto.randomUUID();
  const at = `/${path.split('/').filter(Boolean).join('/')}`;
  const asker = askerLock(name, id, at);
  let result!: T;
  await locks.request(asker, async () => {
    const waiting = await kernelTabs(locks, name);
    if (waiting.size === 0) {
      result = await write();
      return;
    }
    const channel = new BroadcastChannel(name);
    const deadline = Date.now() + (options.timeoutMs ?? RELEASE_TIMEOUT_MS);
    const ask = { id, path: at, reason: options.reason, asker, v: RELEASE_VERSION };
    try {
      const heard = new Set<string>();
      await answered(channel, locks, name, ask, 'releaseAnswer', waiting, options, deadline, heard);
      await answered(channel, locks, name, ask, 'releaseCommitted', heard, options, deadline);
    } catch (err) {
      channel.postMessage({ releaseAbort: id });
      channel.close();
      throw err;
    }
    try {
      result = await write();
    } finally {
      channel.postMessage({ releaseDone: id });
      channel.close();
    }
  });
  return result;
}
