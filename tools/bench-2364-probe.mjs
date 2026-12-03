export function attach(fs, meta) {
  const counts = { reads: 0, writes: 0 };
  const db = meta.db,
    open = db.transaction.bind(db);
  db.transaction = (...args) => {
    const tx = open(...args);
    if (tx.mode === 'readwrite') counts.writes++;
    else counts.reads++;
    return tx;
  };
  const channel = new BroadcastChannel('directory-benchmark');
  channel.onmessage = async ({ data }) => {
    if (!data?.request) return;
    try {
      const deadline = performance.now() + 30000;
      while (fs.flushing.dir || fs.dirDirty.size || fs.flushing.file || fs.fileTimes.size) {
        if (performance.now() > deadline) throw Error('directory/file flush did not drain');
        if (fs.flushing.dir) await fs.flushing.dir;
        else await new Promise((r) => setTimeout(r, 5));
      }
      await meta.flushRemoves();
      await new Promise((ok, fail) => {
        const tx = open('entries', 'readonly');
        tx.objectStore('entries').get('/');
        tx.oncomplete = ok;
        tx.onabort = () => fail(tx.error);
      });
      channel.postMessage({ reply: data.request, ...counts });
    } catch (err) {
      channel.postMessage({ reply: data.request, error: String(err) });
    }
  };
}
