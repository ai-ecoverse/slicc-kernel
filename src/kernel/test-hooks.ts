export interface TestSyscall {
  pid: number;
  op: string;
  path?: string;
  request?: string;
  holdMode?: number;
  onBlock(notify: () => void): void;
}

export type TestSyscallHook = (call: TestSyscall) => Promise<void> | void;

const SYSCALL_HOOK = Symbol.for('slicc-kernel.test.syscall');

type HookHolder = { [SYSCALL_HOOK]?: TestSyscallHook };

export function testSyscallHook(): TestSyscallHook | undefined {
  return (globalThis as HookHolder)[SYSCALL_HOOK];
}

export function setTestSyscallHook(hook: TestSyscallHook | undefined): void {
  const holder = globalThis as HookHolder;
  if (hook) holder[SYSCALL_HOOK] = hook;
  else delete holder[SYSCALL_HOOK];
}

const ROOT_CHANNEL = Symbol.for('slicc-kernel.test.root-channel');

type ChannelHolder = { [ROOT_CHANNEL]?: string };

export function testRootChannel(): string | undefined {
  return (globalThis as ChannelHolder)[ROOT_CHANNEL];
}

export function setTestRootChannel(name: string | undefined): void {
  const holder = globalThis as ChannelHolder;
  if (name === undefined) delete holder[ROOT_CHANNEL];
  else holder[ROOT_CHANNEL] = name;
}
