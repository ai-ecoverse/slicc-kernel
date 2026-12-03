const scope = new URL(self.location.href).searchParams.get('scope');
if (!/^cutover-fixture-[\da-f-]+$/.test(scope)) throw Error('expected a disposable split fixture');
const channel = new BroadcastChannel('split-after-move:' + scope),
  nativeMove = FileSystemFileHandle.prototype.move;
if (typeof nativeMove !== 'function')
  throw Error('native file move required by historical split control');
Object.defineProperty(FileSystemDirectoryHandle.prototype, 'move', {
  configurable: true,
  value: undefined,
});
FileSystemFileHandle.prototype.move = async function (parent, name) {
  const leaf = this.name,
    result = await nativeMove.call(this, parent, name);
  if (parent.name === 'new' && (leaf === 'a' || leaf === 'b')) {
    channel.postMessage({ moved: leaf });
    await new Promise(() => {});
  }
  return result;
};
