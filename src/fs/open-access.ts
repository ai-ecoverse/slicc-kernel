const opening = new Set<object>();

interface Openable<Mode, Access> {
  createSyncAccessHandle(mode?: Mode): Promise<Access>;
}

export async function openAccess<Mode, Access>(
  file: Openable<Mode, Access>,
  mode?: Mode
): Promise<Access> {
  opening.add(file);
  try {
    return await file.createSyncAccessHandle(mode);
  } finally {
    opening.delete(file);
  }
}
