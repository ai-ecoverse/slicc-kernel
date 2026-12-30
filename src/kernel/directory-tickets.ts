import { type FdTable, KernelError, type OpenFile } from './fd-table.ts';
import type { Program } from './protocol.ts';

export const hasGlue = (program: Program): boolean =>
  program.abi !== 'wasi' && program.abi !== 'js' && !program.emscripten;

export class DirectoryTickets {
  readonly slots = new Int32Array(new SharedArrayBuffer(64 * Int32Array.BYTES_PER_ELEMENT));
  private readonly holds = new Map<
    number,
    { ticket: number; file: OpenFile; releaseCapacity: () => void }
  >();
  private readonly fds: FdTable;
  private sequence = 0;
  private stopped = false;

  constructor(fds: FdTable) {
    this.fds = fds;
  }

  static forGlue(program: Program, fds: FdTable): DirectoryTickets | undefined {
    if (hasGlue(program) && typeof Atomics.waitAsync === 'function')
      return new DirectoryTickets(fds);
    return undefined;
  }

  put(slot: number, file: OpenFile): number {
    if (
      this.stopped ||
      !Number.isInteger(slot) ||
      slot < 0 ||
      slot >= this.slots.length ||
      Atomics.load(this.slots, slot) !== 0
    ) {
      void file.release();
      throw new KernelError('EBADF');
    }
    const prior = this.holds.get(slot);
    const ticket = (this.sequence = (this.sequence % 0x7fffffff) + 1);
    let releaseCapacity: () => void;
    try {
      releaseCapacity = this.fds.reserveDirectoryCapacity(
        () => Atomics.load(this.slots, slot) === ticket
      );
    } catch (error) {
      void file.release();
      throw error;
    }
    this.holds.set(slot, { ticket, file, releaseCapacity });
    Atomics.store(this.slots, slot, ticket);
    if (prior) {
      prior.releaseCapacity();
      void prior.file.release();
    }
    const wait = Atomics.waitAsync(this.slots, slot, ticket);
    const released = () => {
      if (this.holds.get(slot)?.file !== file || Atomics.load(this.slots, slot) === ticket) return;
      this.holds.delete(slot);
      releaseCapacity();
      void file.release();
    };
    if (wait.async) void wait.value.then(released);
    else released();
    return ticket;
  }

  private hold(slot: number, ticket: number) {
    const hold = this.holds.get(slot);
    if (!hold || hold.ticket !== ticket || Atomics.load(this.slots, slot) !== ticket)
      throw new KernelError('EBADF');
    return hold;
  }

  get(slot: number, ticket: number): OpenFile {
    return this.hold(slot, ticket).file;
  }

  take(slot: number, ticket: number): number {
    const { file, releaseCapacity } = this.hold(slot, ticket);
    releaseCapacity();
    const fd = this.fds.lowest(file.retain());
    this.holds.delete(slot);
    this.clear(slot);
    void file.release();
    return fd;
  }

  private clear(slot: number): void {
    Atomics.store(this.slots, slot, 0);
    Atomics.notify(this.slots, slot);
  }

  close(): void {
    this.stopped = true;
    for (const [slot, hold] of this.holds) {
      this.clear(slot);
      hold.releaseCapacity();
      void hold.file.release();
    }
    this.holds.clear();
  }
}
