import { booted, installPackage } from './kernel.mjs';

const PYTHON_RUNTIME = { skip: /^lib\/libpython[^/]*\.a$/ };

export async function tab(page) {
  const other = await page.tab();
  await other.goto('/');
  await other.until(() => typeof window.boot === 'function');
  await other.evaluate(() => window.boot({}));
  const sh = (script) =>
    other.evaluate((s) => window.kernel.run(['bash', '-c', s], { cwd: '/home' }), script);
  return { page: other, sh };
}

export const py = (lines) =>
  `python3 -c "$(echo ${Buffer.from(lines.join('\n')).toString('base64')} | base64 -d)"`;

export async function setup(chrome, t) {
  const first = await booted(chrome, t);
  await installPackage(first.page, 'wasix-python', PYTHON_RUNTIME);
  await installPackage(first.page, 'wasm-sqlite3');
  await first.page.evaluate(
    (n) => window.copyTree('fixtures/flocktest/', 'node_modules/flocktest/', n),
    ['package.json', 'bin/flocktest.wasm']
  );
  const sh = (script) => first.bash(script, { cwd: '/home' });
  return { first: { page: first.page, sh }, second: await tab(first.page) };
}
