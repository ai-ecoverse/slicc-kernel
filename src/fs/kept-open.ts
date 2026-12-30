export function keptOpen(open: () => Promise<IDBDatabase>): () => Promise<IDBDatabase> {
  let opened: Promise<IDBDatabase> | undefined;
  const again = () => {
    opened = undefined;
  };
  return () => {
    opened ??= open().then(
      (db) => {
        db.addEventListener('close', again);
        return db;
      },
      (err: unknown) => {
        again();
        throw err;
      }
    );
    return opened;
  };
}
