const OLD = 68;
addEventListener('message', async ({ data: { id, lanes, how, early } }) => {
  const root = await navigator.storage.getDirectory();
  const top = await root.getDirectoryHandle(id, { create: true });
  const other = await top.getDirectoryHandle('other', { create: true });
  let free;
  await new Promise((resolve) => {
    void navigator.locks.request(id, () => {
      resolve();
      return new Promise((release) => {
        free = release;
      });
    });
  });
  const full = async (file, byte, size) => {
    const out = await file.createWritable();
    await out.write(new Uint8Array(size).fill(byte));
    await out.close();
  };
  for (let i = 0; i < lanes; i++)
    await full(await other.getFileHandle(`t${i}`, { create: true }), 84, 5000);
  let wrote = 0;
  const said = () => {
    if (++wrote !== lanes * 2 + 4) return;
    postMessage({ ready: true });
    if (early) setTimeout(free, 20);
  };
  const lane = async (i) => {
    const dir = await top.getDirectoryHandle(`d${i}`, { create: true });
    const file = await dir.getFileHandle('w', { create: true });
    if (how === 'stream') {
      for (let n = 1; ; n = (n % 4000) + 1) {
        await full(file, OLD, n);
        said();
      }
    }
    for (let n = 1; ; n = (n % 4000) + 1) {
      const access = await file.createSyncAccessHandle({ mode: 'readwrite-unsafe' });
      for (let k = 0; k < 40; k++) {
        access.write(new Uint8Array(n).fill(OLD), { at: 0 });
        access.truncate(n);
        await new Promise((resolve) => setTimeout(resolve));
      }
      access.close();
      said();
    }
  };
  await Promise.all(Array.from({ length: lanes }, (_, i) => lane(i))).catch((err) =>
    postMessage({ error: `${err.name}: ${err.message}` })
  );
});
