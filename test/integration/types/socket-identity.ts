import type { FileRef } from '../../../src/kernel/fd-table.ts';
import type { SocketSyscall } from '../../../src/kernel/socket-syscalls.ts';

type Accepts<Request> = [Request] extends [SocketSyscall] ? true : false;
type Check<T extends true> = T;
type Reject<T extends false> = T;
type NoTopLevelId = Exclude<
  SocketSyscall['op'],
  | 'sock-accept'
  | 'sock-bind'
  | 'sock-connect'
  | 'sock-describe'
  | 'sock-getopt'
  | 'sock-listen'
  | 'sock-name'
  | 'sock-recvfrom'
  | 'sock-reset'
  | 'sock-sendto'
  | 'sock-setopt'
  | 'sock-shutdown'
  | 'sock-tls-claim'
  | 'sock-tls-listen'
  | 'sock-tls-select'
  | 'sock-tls-serve'
  | 'sock-tls-upgrade'
>;
type WithUnexpectedId<T> = T extends unknown ? Omit<T, 'fileId'> & { fileId: number } : never;
type StillAssignable<T> = T extends SocketSyscall ? T : never;

export type SocketIdentityChecks = [
  Check<Accepts<{ op: 'sock-accept'; fd: number; nonblock: boolean }>>,
  Check<Accepts<FileRef & { op: 'sock-accept'; nonblock: true }>>,
  Reject<Accepts<FileRef & { op: 'sock-accept'; nonblock: false }>>,
  Reject<Accepts<FileRef & { op: 'sock-accept'; nonblock: boolean }>>,
  Check<Accepts<FileRef & { op: 'sock-accept'; nonblock: true; tls: true; fixed: true }>>,
  Reject<Accepts<{ op: 'sock-accept'; fd: number; nonblock: true; tls: true; fixed: true }>>,
  Reject<Accepts<FileRef & { op: 'sock-accept'; nonblock: true; fixed: true }>>,
  Check<Accepts<FileRef & { op: 'sock-tls-claim'; wait: true }>>,
  Reject<Accepts<{ op: 'sock-tls-claim'; fd: number }>>,
  Check<Accepts<FileRef & { op: 'sock-name'; peer: boolean }>>,
  Check<Accepts<{ op: 'sock-validate-accept'; socket: FileRef; listener: FileRef }>>,
  Check<
    [StillAssignable<WithUnexpectedId<Extract<SocketSyscall, { op: NoTopLevelId }>>>] extends [
      never,
    ]
      ? true
      : false
  >,
];
