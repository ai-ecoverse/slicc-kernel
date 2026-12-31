import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';
import { HOSTS, install } from './packages.mjs';

const ROUNDS = 10;
const JOBS = ['read -t 60', 'exec sleep 60'];

for (const { name, options, skip } of HOSTS)
  test(`bash says Killed for a stopped job after kill -9, also with a wait behind it (${name}, #3201)`, {
    timeout: 120_000,
    skip,
  }, async (t) => {
    const kernel = await createNodeKernel(options);
    t.after(() => kernel.terminate());
    await install(kernel, 'wasm-bash', 'wasm-coreutils');
    let screen = '';
    let heard = () => {};
    const decoder = new TextDecoder();
    const terminal = await kernel.openTerminal(['bash', '--norc', '-i'], {
      cwd: '/',
      onData(bytes) {
        screen += decoder.decode(bytes, { stream: true });
        heard();
      },
    });
    const until = async (shows, from) => {
      while (!shows.test(screen.slice(from)))
        await new Promise((resolve) => {
          heard = resolve;
        });
      return screen.slice(from);
    };
    const type = (input, shows) => {
      const from = screen.length;
      terminal.write(input);
      return until(shows, from);
    };
    await until(/# $/, 0);
    for (const job of JOBS)
      for (let round = 0; round < ROUNDS; round++) {
        await type(`sh -c "echo \\$((6*7)); ${job}"\r`, /[\r\n]42\r/);
        await type('\u001a', /Stopped[\s\S]*# $/);
        const said = await type('kill -9 %1; wait\r', /\n[\s\S]*# $/);
        assert.match(said, /\[1\]\+ {2}Killed/, `${job}, round ${round}`);
        assert.doesNotMatch(said, /Stopped/, `${job}, round ${round}`);
      }
  });
