export function leavesCopies(
  scope: object = globalThis,
  agent: string = navigator.userAgent
): boolean {
  const access = (scope as { FileSystemSyncAccessHandle?: { prototype: object } })
    .FileSystemSyncAccessHandle;
  return access !== undefined && !('mode' in access.prototype) && !/\bFirefox\//.test(agent);
}
