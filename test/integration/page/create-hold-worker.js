import '/dist/kernel-worker.js';

const params = new URL(import.meta.url).searchParams;
const name = params.get('name');
const cap = Number(params.get('ms') ?? 60000);
let armed = name !== null;
const sized = (handle) =>
  handle.getFile().then(
    (file) => file.size,
    () => 0
  );
const getFileHandle = FileSystemDirectoryHandle.prototype.getFileHandle;
FileSystemDirectoryHandle.prototype.getFileHandle = async function (child, options) {
  const handle = await getFileHandle.call(this, child, options);
  if (!armed || child !== name || options?.create !== true) return handle;
  armed = false;
  const until = Date.now() + cap;
  while ((await sized(handle)) === 0 && Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return handle;
};
