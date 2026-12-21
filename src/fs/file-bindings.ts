import { cleanupId } from './rename-cleanup.ts';

interface Binding {
  handle: FileSystemFileHandle;
  id: string;
}

export class FileBindings {
  private readonly bindings = new WeakMap<object, Binding>();
  private readonly byId = new Map<string, WeakRef<object>>();
  private sweepAt = 64;

  async refOf(handle: FileSystemFileHandle): Promise<object | undefined> {
    const id = await cleanupId(handle);
    if (id === undefined) return undefined;
    const known = this.byId.get(id)?.deref();
    if (known) return known;
    const ref = {};
    this.bindings.set(ref, { handle, id });
    this.byId.set(id, new WeakRef(ref));
    this.sweep();
    return ref;
  }

  handleOf(ref: object | undefined): FileSystemFileHandle | undefined {
    return ref === undefined ? undefined : this.bindings.get(ref)?.handle;
  }

  async handOver(from: FileSystemFileHandle, to: FileSystemFileHandle): Promise<void> {
    const id = await cleanupId(from);
    const ref = id === undefined ? undefined : this.byId.get(id)?.deref();
    const binding = ref && this.bindings.get(ref);
    const next = binding && (await cleanupId(to));
    if (!ref || !binding || next === undefined || this.bindings.get(ref) !== binding) return;
    this.byId.delete(binding.id);
    binding.handle = to;
    binding.id = next;
    if (!this.byId.get(next)?.deref()) this.byId.set(next, new WeakRef(ref));
  }

  private sweep(): void {
    if (this.byId.size < this.sweepAt) return;
    for (const [id, ref] of this.byId) if (!ref.deref()) this.byId.delete(id);
    this.sweepAt = Math.max(64, this.byId.size * 2);
  }
}
