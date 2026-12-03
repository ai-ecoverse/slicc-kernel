import { type FdTable, KernelError, type OpenFile } from './fd-table.ts';
import type { Program } from './protocol.ts';

export class DirectoryTickets {
  readonly slots = new Int32Array(new SharedArrayBuffer(64 * Int32Array.BYTES_PER_ELEMENT));
  private readonly holds = new Map<number, { ticket: number; file: OpenFile }>();
  private sequence = 0;
  private stopped = false;

  static forGlue(program: Program): DirectoryTickets | undefined {
    if (
      program.abi !== 'wasi' &&
      program.abi !== 'js' &&
      !program.emscripten &&
      typeof Atomics.waitAsync === 'function'
    )
      return new DirectoryTickets();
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
    if (prior) void prior.file.release();
    const ticket = (this.sequence = (this.sequence % 0x7fffffff) + 1);
    this.holds.set(slot, { ticket, file });
    Atomics.store(this.slots, slot, ticket);
    const wait = Atomics.waitAsync(this.slots, slot, ticket);
    const released = () => {
      if (this.holds.get(slot)?.file !== file || Atomics.load(this.slots, slot) === ticket) return;
      this.holds.delete(slot);
      void file.release();
    };
    if (wait.async) void wait.value.then(released);
    else released();
    return ticket;
  }

  get(slot: number, ticket: number): OpenFile {
    const hold = this.holds.get(slot);
    if (!hold || hold.ticket !== ticket || Atomics.load(this.slots, slot) !== ticket)
      throw new KernelError('EBADF');
    return hold.file;
  }

  take(slot: number, ticket: number, fds: FdTable): number {
    const file = this.get(slot, ticket);
    const fd = fds.install(file.retain(), 3);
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
      void hold.file.release();
    }
    this.holds.clear();
  }
}
