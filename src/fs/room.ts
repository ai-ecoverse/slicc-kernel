import { openAccess } from './open-access.ts';

export const SLACK = 2 * 1024 * 1024;
export const PROOF_MS = 20;
export const HELD_MS = 100;

export const TRIAL_PREFIX = '.slicc-room-';
const TRIAL = /^\.slicc-room-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

type Child = FileSystemFileHandle | FileSystemDirectoryHandle;

export interface RoomProbe {
  bytes: number;
  store(bytes: number): Promise<void>;
}

interface Access {
  truncate(size: number): void;
  close(): void;
}

type InPlace = FileSystemFileHandle & { createSyncAccessHandle(): Promise<Access> };

async function isTrial(child: Child, bytes: number): Promise<boolean | undefined> {
  if (child.kind !== 'file' || !TRIAL.test(child.name)) return false;
  const file = await child.getFile().catch(() => undefined);
  return file && (file.size === 0 || file.size === bytes);
}

async function sweep(dir: FileSystemDirectoryHandle, bytes: number): Promise<void> {
  const left: string[] = [];
  for await (const child of dir.values()) if (await isTrial(child, bytes)) left.push(child.name);
  for (const name of left) await dir.removeEntry(name).catch(() => undefined);
}

function trials(
  top: () => Promise<FileSystemDirectoryHandle>,
  store: (file: FileSystemFileHandle, bytes: number) => Promise<void>
): RoomProbe['store'] {
  let swept: Promise<void> | undefined;
  return async (bytes) => {
    const dir = await top();
    swept ??= sweep(dir, bytes).catch(() => undefined);
    await swept;
    const name = `${TRIAL_PREFIX}${crypto.randomUUID()}`;
    const file = await dir.getFileHandle(name, { create: true });
    try {
      await store(file, bytes);
    } finally {
      await dir.removeEntry(name).catch(() => undefined);
    }
  };
}

function reserved(access: Access, bytes: number): void {
  try {
    access.truncate(0);
    access.truncate(bytes);
  } finally {
    try {
      access.truncate(0);
    } finally {
      access.close();
    }
  }
}

export function opfsProbe(top: () => Promise<FileSystemDirectoryHandle>): RoomProbe {
  return {
    bytes: 32 * 1024 * 1024,
    store: trials(top, async (file, bytes) => reserved(await openAccess(file as InPlace), bytes)),
  };
}

export function rootProbe(root: FileSystemDirectoryHandle): RoomProbe {
  return {
    bytes: 4 * 1024 * 1024,
    store: trials(
      async () => root,
      async (file, bytes) => {
        const writable = await file.createWritable();
        try {
          await writable.write(new Uint8Array(bytes));
          await writable.close();
        } catch (err) {
          await writable.abort().catch(() => undefined);
          throw err;
        }
        if ((await file.getFile()).size < bytes) throw new Error('the root kept fewer bytes');
      }
    ),
  };
}

export class Room {
  private readonly probe: RoomProbe;
  private left = 0;
  private until = Number.NEGATIVE_INFINITY;
  private asking: Promise<void> | undefined;

  constructor(probe: RoomProbe) {
    this.probe = probe;
  }

  async hide(children: Map<string, unknown>): Promise<void> {
    for (const [name, child] of children) {
      if (!TRIAL.test(name)) continue;
      if ((await isTrial(child as Child, this.probe.bytes)) !== false) children.delete(name);
    }
  }

  async ask(): Promise<number> {
    const half = this.probe.bytes / 2;
    const known = performance.now() < this.until;
    if (!known || (this.left > 0 && this.left <= half)) {
      this.asking ??= this.prove().finally(() => {
        this.asking = undefined;
      });
      await this.asking;
    }
    return this.left > half ? SLACK : 0;
  }

  stored(bytes: number): void {
    if (this.left > 0) this.left = Math.max(1, this.left - bytes);
  }

  refused(): void {
    this.settle(0);
  }

  private settle(left: number): void {
    this.left = left;
    this.until = performance.now() + PROOF_MS;
  }

  private async prove(): Promise<void> {
    const { bytes } = this.probe;
    this.left = bytes;
    this.until = Number.NEGATIVE_INFINITY;
    await this.probe.store(bytes).then(
      () => this.settle(this.left),
      () => this.settle(0)
    );
  }
}

export class Slack {
  private asks = false;
  private left = Number.POSITIVE_INFINITY;
  private until = Number.NEGATIVE_INFINITY;
  private grew = false;

  get limited(): boolean {
    return this.asks || this.left === 0;
  }

  opened(metered: boolean | undefined, asks: boolean): void {
    this.grew = false;
    this.seen(metered, asks);
  }

  seen(metered: boolean | undefined, asks: boolean): void {
    if (asks && this.asks) return;
    this.asks = asks;
    this.left = asks || metered ? 0 : Number.POSITIVE_INFINITY;
  }

  due(growth: number): boolean {
    return this.asks && this.grew && (growth > this.left || performance.now() > this.until);
  }

  renew(room: number): void {
    this.left = room;
    this.until = performance.now() + HELD_MS;
  }

  holds(growth: number): boolean {
    if (this.asks && !this.grew) {
      this.grew = true;
      return false;
    }
    if (growth > this.left) return false;
    this.left -= growth;
    return true;
  }
}
