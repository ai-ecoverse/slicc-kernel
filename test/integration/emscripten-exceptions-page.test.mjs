import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { endsWithAnError, FILES, likeNative, MODES } from './cxx-exceptions.mjs';
import { booted } from './kernel.mjs';

const chrome = await launch();
after(() => chrome.close());

test('in the browser, C++ exceptions behave as in a native build, through the glue and when the kernel runs the program itself (#2816)', {
  timeout: 180_000,
}, async (t) => {
  const { page, run } = await booted(chrome, t);
  await page.evaluate(
    (names) => window.copyTree('fixtures/cxxthrow/', 'node_modules/cxxthrow/', names),
    FILES
  );
  await page.evaluate(() => window.secondKernel({ emscripten: 'kernel' }, 'own'));
  const own = (argv) => page.evaluate((a) => window.own.run(a, { cwd: '/' }), argv);
  for (const mode of MODES) {
    await likeNative((argv) => run(argv, { cwd: '/' }), mode);
    await likeNative(own, mode);
  }
  await endsWithAnError((argv) => run(argv, { cwd: '/' }), { named: false });
  await endsWithAnError(own, { named: true });
});
