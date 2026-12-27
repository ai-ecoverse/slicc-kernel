import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);

export const HOSTS = [
  ['glue', 'sync'],
  ['kernel', 'sync'],
  ['kernel', 'async'],
].map(([emscripten, blocking]) => ({
  name: `${emscripten}/${blocking}`,
  options: { emscripten, blocking },
  js: blocking === 'sync',
  skip: blocking === 'async' && typeof WebAssembly.Suspending !== 'function',
}));

export async function install(kernel, ...names) {
  for (const name of names) {
    const base = new URL(`${name}/`, modules);
    const entries = await readdir(base, { recursive: true, withFileTypes: true });
    for (const entry of entries.filter((e) => e.isFile())) {
      const file = join(entry.parentPath, entry.name);
      const at = relative(fileURLToPath(base), file);
      await kernel.writeFile(`/node_modules/@ai-ecoverse/${name}/${at}`, await readFile(file));
    }
  }
}

export async function program(kernel, name, source) {
  await kernel.writeFile(
    `/node_modules/${name}/package.json`,
    JSON.stringify({ name, slicc: { commands: { [name]: { abi: 'js', module: 'main.mjs' } } } })
  );
  await kernel.writeFile(`/node_modules/${name}/main.mjs`, source);
}
