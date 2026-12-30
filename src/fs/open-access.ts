const opening = new Set<object>();

interface Openable<Mode, Access> {
  createSyncAccessHandle(mode?: Mode): Promise<Access>;
}

export async function openAccess<Mode, Access>(
  file: Openable<Mode, Access>,
  mode?: Mode
): Promise<Access> {
  const open = { file };
  opening.add(open);
  try {
    return await file.createSyncAccessHandle(mode);
  } finally {
    opening.delete(open);
  }
}
