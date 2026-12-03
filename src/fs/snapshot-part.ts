export async function snapshotPart(file: File, at: number, cap: number): Promise<Uint8Array> {
  const end = Math.min(at + cap, file.size),
    bytes = new Uint8Array(await file.slice(at, end).arrayBuffer());
  if (bytes.length !== end - at) throw new DOMException('short file snapshot', 'NotReadableError');
  return bytes;
}
