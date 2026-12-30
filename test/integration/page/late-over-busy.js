const root = await navigator.storage.getDirectory();
const top = await root.getDirectoryHandle('busy', { create: true });
const bytes = new Uint8Array(20_000);
const lane = async (i) => {
  for (let n = 0; ; n++) {
    const dir = await top.getDirectoryHandle(`d${i}-${n % 5}`, { create: true });
    const file = await dir.getFileHandle(`f${n}`, { create: true });
    const out = await file.createWritable();
    await out.write(bytes);
    await out.close();
    await (await file.getFile()).arrayBuffer();
    await dir.removeEntry(`f${n}`);
  }
};
for (let i = 0; i < 16; i++) void lane(i);
postMessage('busy');
