const ASCII = /^[\0-\x7f]*$/;

export function anySpelling(path: string): string {
  if (ASCII.test(path)) return path.toLowerCase();
  const plain = path.normalize('NFD').toLowerCase().toUpperCase().toLowerCase();
  return plain.normalize('NFD');
}
