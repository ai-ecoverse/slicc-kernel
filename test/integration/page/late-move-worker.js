addEventListener('message', async ({ data: { id, lanes, counts, early } }) => {
  const count = counts && new Int32Array(counts);
  const root = await navigator.storage.getDirectory();
  const top = await root.getDirectoryHandle(id, { create: true });
  const a = await top.getDirectoryHandle('a', { create: true });
  const b = await top.getDirectoryHandle('b', { create: true });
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
  const moving = async (file, dir, name) => {
    if (count) Atomics.add(count, 0, 1);
    await file.move(dir, name);
    if (count) Atomics.add(count, 1, 1);
    if (++moved === lanes * 2 + 4) {
      postMessage({ ready: true });
      if (early) setTimeout(free, 20);
    }
  };
  const there = async (i) => {
    const file = await a.getFileHandle(`p${i}`, { create: true });
    for (;;) {
      await moving(file, b, `p${i}`);
      await moving(file, a, `p${i}`);
    }
  };
  const onto = async (i) => {
    await b.getFileHandle(`o${i}`, { create: true });
    for (;;) await moving(await a.getFileHandle(`o${i}`, { create: true }), b, `o${i}`);
  };
  const lane = (i) => (i % 2 ? onto(i) : there(i));
  await Promise.all(Array.from({ length: lanes }, (_, i) => lane(i))).catch((err) =>
    postMessage({ error: `${err.name}: ${err.message}` })
  );
});
