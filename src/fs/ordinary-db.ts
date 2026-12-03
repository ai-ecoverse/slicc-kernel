export const ORDINARY_DB_VERSION = 1;

export function openOrdinaryDb(
  factory: IDBFactory,
  name: string,
  create: (db: IDBDatabase) => void
): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = factory.open(name, ORDINARY_DB_VERSION);
    req.onupgradeneeded = () => create(req.result);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
