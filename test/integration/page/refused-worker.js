self.onmessage = async ({ data: { name, length } }) => {
  const root = await navigator.storage.getDirectory();
  const access = await (await root.getFileHandle(name, { create: true })).createSyncAccessHandle();
  let said;
  try {
    said = access.write(new Uint8Array(length).fill(1), { at: 0 });
  } catch (err) {
    said = err.name;
  }
  const kept = access.getSize();
  access.close();
  await root.removeEntry(name);
  postMessage({ said, kept });
};
