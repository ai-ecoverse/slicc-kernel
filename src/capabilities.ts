import { fsError } from './fs/types.ts';
import type { DeclaredPolicy } from './worker-policy.ts';

const CONNECT = {
  sudo: 'connect-sudo-false',
  spawn: 'connect-spawn-false',
  readonly: 'connect-readonly',
  network: 'connect-network-false',
  folders: 'connect-folders',
} as const;

const FOLDERS_CHECKED = 'connect-folders-checked';
const FOLDERS_RENAMES = 'connect-folders-renames';
const WITH_CHECKS: readonly string[] = [FOLDERS_CHECKED, FOLDERS_RENAMES];
const USER_QUOTA = 'user-quota';
const USER_NPROC = 'user-nproc';
const USERS_HOME = 'users-home';
const USERS_SET_HOME = 'users-set-home';
const WITH_OWNERS: readonly string[] = [USER_QUOTA, USER_NPROC, USERS_HOME];

export const KERNEL_CAPABILITIES: readonly string[] = Object.freeze([
  ...Object.values(CONNECT),
  FOLDERS_CHECKED,
  FOLDERS_RENAMES,
  'mount-noother',
  'users-remove',
  USER_QUOTA,
  USER_NPROC,
  USERS_HOME,
  USERS_SET_HOME,
]);

export const PORT_CAPABILITIES: readonly string[] = Object.freeze([]);

export type Supports = (name: string) => boolean;

export const kernelSupports: Supports = (name) => KERNEL_CAPABILITIES.includes(name);

export function declaredSupports(supports: Supports, { missing }: DeclaredPolicy): Supports {
  return (name) => supports(name) && (name !== CONNECT.network || missing.length === 0);
}

export function usersSupport(supports: Supports, mode: unknown, keepsOpen = true): Supports {
  return (name) =>
    supports(name) &&
    (mode !== 'off' || !WITH_OWNERS.includes(name)) &&
    (!WITH_CHECKS.includes(name) || keepsOpen) &&
    ((name !== CONNECT.folders && !WITH_CHECKS.includes(name)) || mode === 'enforce');
}

function needs(supports: Supports, name: string): void {
  if (!supports(name)) throw fsError('ENOSYS', `this kernel has no ${name}`);
}

export const needsUserQuota = (supports: Supports): void => needs(supports, USER_QUOTA);

export const needsUserNproc = (supports: Supports): void => needs(supports, USER_NPROC);

export const needsUsersSetHome = (supports: Supports): void => needs(supports, USERS_SET_HOME);

export function capabilitiesOf(answer: unknown): ReadonlySet<string> {
  const valid = Array.isArray(answer) && answer.every((name) => typeof name === 'string');
  return new Set(valid ? (answer as string[]) : []);
}

export interface Restrictions {
  sudo?: unknown;
  spawn?: unknown;
  readonly?: unknown;
  network?: unknown;
  folders?: unknown;
}

function requiredBy({ sudo, spawn, readonly, network, folders }: Restrictions): string[] {
  return [
    ...(sudo === false ? [CONNECT.sudo] : []),
    ...(sudo === 'ask' ? ['connect-sudo-ask'] : []),
    ...(spawn === false ? [CONNECT.spawn] : []),
    ...(readonly === true ? [CONNECT.readonly] : []),
    ...(network === false ? [CONNECT.network] : []),
    ...(folders !== undefined ? [CONNECT.folders] : []),
  ];
}

export function supported(restrictions: Restrictions, supports: Supports): string[] {
  const required = requiredBy(restrictions);
  const unsupported = required.filter((name) => !supports(name));
  if (unsupported.length === 0) return required;
  const error = fsError('ENOSYS', `connect: this kernel has no ${unsupported.join(', ')}`);
  throw Object.assign(error, { unsupported });
}

export function received(
  restrictions: Restrictions,
  require: unknown,
  supports: Supports = kernelSupports
): void {
  const required = supported(restrictions, supports);
  if (require === undefined) return;
  const asked = capabilitiesOf(require);
  const same = asked.size === required.length && required.every((name) => asked.has(name));
  if (!same || !Array.isArray(require) || require.length !== required.length)
    throw fsError('ENOSYS', 'connect: the required restrictions and the options differ');
}
