import { registerHooks } from 'node:module';
import '../../src/captured-globals.ts';

const { runEmscriptenProcess } = await import('../../src/process/emscripten/runtime.ts');
globalThis.sourceEmscripten = runEmscriptenProcess;
const at = 'data:text/javascript,source-emscripten';
const source = 'export const runEmscriptenProcess = globalThis.sourceEmscripten;';
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === './emscripten/runtime.ts'
      ? { url: at, shortCircuit: true }
      : next(specifier, context),
  load: (url, context, next) =>
    url === at ? { format: 'module', source, shortCircuit: true } : next(url, context),
});
await import('../../src/node-process-worker.ts');
