import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { compileFunction } from 'node:vm';

export async function glueFs() {
  const glue = await readFile(new URL('fixtures/dotaccess/bin/dotaccess', import.meta.url), 'utf8');
  const load = compileFunction(`${glue}\nreturn FS;`, ['Module', 'require', '__dirname']);
  return load({ instantiateWasm: () => ({}) }, createRequire(import.meta.url), '.');
}
