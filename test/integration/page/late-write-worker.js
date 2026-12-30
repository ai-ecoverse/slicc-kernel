addEventListener('message', async ({ data: { id, lanes, counts, early } }) => {
  const count = counts && new Int32Array(counts);
  const root = await navigator.storage.getDirectory();
  const top = await root.getDirectoryHandle(id, { create: true });
  const a = await top.getDirectoryHandle('a', { create: true });
  await top.getDirectoryHandle('b', { create: true });
  let moved = 0;
  let free;
  await new Promise((resolve) => {
    void navigator.locks.request(id, () => {
      resolve();
      return new Promise((release) => {
        free = release;
      });
    });
  });
  const writing = async (file, bytes) => {
    const out = await file.createWritable();
    await out.write(bytes);
    if (count) Atomics.add(count, 0, 1);
    await out.close();
    if (count) Atomics.add(count, 1, 1);
    if (++moved === lanes * 2 + 4) {
      postMessage({ ready: true });
      if (early) setTimeout(free, 20);
    }
  };
  const lane = async (i) => {
    const file = await a.getFileHandle(`w${i}`, { create: true });
    for (let n = 1; ; n = (n % 4000) + 1) await writing(file, new Uint8Array(n));
  };
  await Promise.all(Array.from({ length: lanes }, (_, i) => lane(i))).catch((err) =>
    postMessage({ error: `${err.name}: ${err.message}` })
  );
});
