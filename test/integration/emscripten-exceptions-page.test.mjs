import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { endsWithAnError, FILES, likeNative, MODES } from './cxx-exceptions.mjs';
import { booted } from './kernel.mjs';

const chrome = await launch();
after(() => chrome.close());

test("in the browser, which runs a program's own glue, C++ exceptions behave as in a native build (#2816)", {
  timeout: 180_000,
}, async (t) => {
  const { page, run } = await booted(chrome, t);
  await page.evaluate(
    (names) => window.copyTree('fixtures/cxxthrow/', 'node_modules/cxxthrow/', names),
    FILES
  );
  const glue = (argv) => run(argv, { cwd: '/' });
  for (const mode of MODES) await likeNative(glue, mode);
  await endsWithAnError(glue, { named: false });
});
