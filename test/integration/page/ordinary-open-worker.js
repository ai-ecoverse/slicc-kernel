const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function ordinary(root) {
  const file = await root.getFileHandle('ordinary', { create: true });
  await pause(0);
  return await file.createSyncAccessHandle();
}

const native = FileSystemFileHandle.prototype.createSyncAccessHandle;
FileSystemFileHandle.prototype.createSyncAccessHandle = function (options) {
  const opening = native.call(this, options);
  queueMicrotask(() => self.gc());
  return opening;
};

self.onmessage = async ({ data: { times, ms } }) => {
  const root = await navigator.storage.getDirectory();
  for (let i = 1; i <= times; i++) {
    const opened = ordinary(root).then((access) => {
      access.close();
      return true;
    });
    if (await Promise.race([opened, pause(ms).then(() => false)])) continue;
    self.postMessage({ lostAt: i });
    return;
  }
  self.postMessage({});
};
