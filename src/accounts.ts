import type { KernelGroups, KernelUsers } from './index.ts';
import type { Launcher } from './launcher.ts';

export function accountsOf(
  { users, usersMode }: Launcher,
  guard: <T>(work: () => Promise<T>) => Promise<T>
): { users: KernelUsers; groups: KernelGroups } {
  return {
    users: {
      mode: usersMode,
      add: (user) => guard(() => users.add(user)),
      remove: (name, options) => guard(() => users.remove(name, options)),
      setQuota: (name, bytes) => guard(() => users.setQuota(name, bytes)),
      quota: (name) => guard(() => users.quota(name)),
      setNproc: (name, programs) => guard(() => users.setNproc(name, programs)),
      nproc: (name) => guard(() => users.nproc(name)),
      setHome: (name, path) => guard(() => users.setHome(name, path)),
      list: () => guard(() => users.list()),
    },
    groups: {
      list: () => guard(() => users.groups()),
      add: (name, options) => guard(() => users.addGroup(name, options?.gid)),
      addMember: (group, user) => guard(() => users.addMember(group, user)),
      removeMember: (group, user) => guard(() => users.removeMember(group, user)),
    },
  };
}
