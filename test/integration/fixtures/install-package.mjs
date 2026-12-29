import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

export async function install(kernel, ...names) {
  for (const name of names) {
    const base = join(import.meta.dirname, '../../../node_modules/@ai-ecoverse', name);
    for (const entry of await readdir(base, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = join(entry.parentPath, entry.name);
      const to = `/node_modules/@ai-ecoverse/${name}/${relative(base, file)}`;
      await kernel.writeFile(to, await readFile(file));
    }
  }
}
