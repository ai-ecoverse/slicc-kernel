export async function survivorView(page, dir, files) {
  return page.evaluate(
    async (d, total) => {
      const top = await navigator.storage.getDirectory();
      async function physical(path) {
        try {
          let dir = top;
          for (const name of path.split('/').filter(Boolean))
            dir = await dir.getDirectoryHandle(name);
          const numbers = [],
            extra = [];
          for await (const entry of dir.values()) {
            if (entry.kind === 'file' && /^f[0-9]+$/.test(entry.name))
              numbers.push(Number(entry.name.slice(1)));
            else extra.push(entry.name);
          }
          return { numbers, extra };
        } catch (e) {
          if (e.name === 'NotFoundError') return null;
          throw e;
        }
      }
      const sides = await Promise.all(['a', 'b'].map((n) => physical(d + '/' + n + '/lib'))),
        a = new Set(sides[0]?.numbers),
        b = new Set(sides[1]?.numbers),
        missing = [],
        duplicates = [];
      for (let i = 1; i <= total; i++) {
        if (!a.has(i) && !b.has(i)) missing.push(i);
        if (a.has(i) && b.has(i)) duplicates.push(i);
      }
      const meta = await new Promise((ok, no) => {
        const req = indexedDB.open('slicc-kernel', 1);
        req.onupgradeneeded = () => req.transaction.abort();
        req.onerror = () => no(req.error);
        req.onsuccess = () => ok(req.result);
      });
      try {
        const state = await new Promise((ok, no) => {
          const tx = meta.transaction('entries', 'readonly'),
            store = tx.objectStore('entries'),
            intents = store.getAll(
              IDBKeyRange.bound('/.slicc-renames/', '/.slicc-renames0', false, true)
            ),
            src = store.get(d + '/a'),
            dst = store.get(d + '/b');
          tx.oncomplete = () =>
            ok({
              intents: intents.result
                .filter(
                  (e) => e.rename?.from.startsWith(d + '/') || e.rename?.to.startsWith(d + '/')
                )
                .map(({ path, rename }) => ({ path, ...rename })),
              src: src.result,
              dst: dst.result,
            });
          tx.onabort = () => no(tx.error);
        });
        const short = (row) =>
          row
            ? {
                ino: row.ino,
                vacated: row.vacated ?? false,
                owner: row.replayOwner ?? null,
                commit: row.copyCommit?.intent ?? null,
              }
            : null;
        const locks = await navigator.locks.query(),
          names = (list) => list.map((l) => l.name).filter((n) => n?.startsWith('slicc-rename:'));
        return {
          counts: sides.map((x) => x?.numbers.length ?? null),
          unexpected: sides.flatMap((x) => x?.extra ?? []).slice(0, 5),
          missing: missing.length,
          missingSample: missing.slice(0, 5),
          duplicates: duplicates.length,
          duplicateSample: duplicates.slice(0, 5),
          intents: state.intents.map((r) => ({
            path: r.path,
            from: r.from,
            to: r.to,
            lock: r.lock,
            roll: r.rollForward,
            bound: r.targetBound,
            cleanup: r.sourceCleanup,
            retry: r.retry,
          })),
          source: short(state.src),
          target: short(state.dst),
          held: names(locks.held ?? []),
          pending: names(locks.pending ?? []),
        };
      } finally {
        meta.close();
      }
    },
    dir,
    files
  );
}
