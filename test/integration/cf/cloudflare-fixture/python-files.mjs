const SKIPPED = new Set([
  '__pycache__',
  'test',
  'idlelib',
  'ensurepip',
  'site-packages',
  'tkinter',
  'turtledemo',
  'pydoc_data',
  'lib2to3',
]);

export function pythonFiles(path, dir) {
  if (path === 'package.json' || path === 'bin' || path === 'bin/python.wasm') return true;
  if (path === 'lib' || path === 'lib/python3.15' || path === 'lib/python315.zip') return true;
  if (!path.startsWith('lib/python3.15/')) return false;
  const name = path.split('/').at(-1);
  return !(dir && SKIPPED.has(name));
}
