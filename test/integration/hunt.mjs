import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const MINUTES = Number(process.env.HUNT_MINUTES ?? 17);

export function hunt(name, script, parts, load = 0) {
  test(name, { timeout: (MINUTES + 8) * 60_000 }, async (t) => {
    const burn = 'const e = Date.now() + 3e6; while (Date.now() < e);';
    const burners = Array.from({ length: Math.round(load * availableParallelism()) }, () =>
      spawn(process.execPath, ['-e', burn], { stdio: 'ignore' })
    );
    const file = fileURLToPath(new URL(script, import.meta.url));
    for (const args of parts) {
      const ms = (MINUTES * 60_000) / parts.length;
      const { NODE_OPTIONS: _options, NODE_TEST_CONTEXT: _context, ...env } = process.env;
      const child = spawn(process.execPath, ['--no-warnings', file, String(ms), ...args], {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let told = '';
      for (const stream of [child.stdout, child.stderr])
        stream.setEncoding('utf8').on('data', (text) => {
          told += text;
        });
      const late = setTimeout(() => child.kill('SIGKILL'), ms + 90_000);
      await new Promise((resolve) => child.on('close', resolve));
      clearTimeout(late);
      t.diagnostic(`HUNT ${name} ${args.join(' ')}\n${told}`);
    }
    for (const burner of burners) burner.kill('SIGKILL');
  });
}
