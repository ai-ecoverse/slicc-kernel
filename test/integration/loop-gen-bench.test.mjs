import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const RUNNER = fileURLToPath(new URL('loop-gen-run.mjs', import.meta.url));
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

function table(title, results, names) {
  const lines = [`### ${title} (${process.arch}, node ${process.version})`, ''];
  lines.push(`| workload | ${names.join(' | ')} |`, `|${' --- |'.repeat(names.length + 1)}`);
  for (const [work, by] of Object.entries(results)) {
    const base = median(by.base);
    const cells = names.map((n) =>
      n === 'base' ? `${base.toFixed(0)} ms` : `${((median(by[n]) / base - 1) * 100).toFixed(1)}%`
    );
    lines.push(`| ${work} | ${cells.join(' | ')} |`);
  }
  return lines.join('\n');
}

function run(flags, names) {
  const out = execFileSync(process.execPath, [...flags, RUNNER, names.join(','), '7'], {
    encoding: 'utf8',
    maxBuffer: 1 << 24,
  });
  return JSON.parse(out.trim().split('\n').at(-1));
}

test('loop checks on python generators: variants, with and without wasm inlining', {
  timeout: 1_500_000,
}, (t) => {
  const names = ['base', 'all', 'count', 'blocks', 'skipeval', 'onlyeval'];
  const inlined = table('python in the kernel', run([], names), names);
  const plain = table(
    'python with --no-wasm-inlining',
    run(['--no-wasm-inlining'], ['base', 'all']),
    ['base', 'all']
  );
  const out = `${inlined}\n\n${plain}`;
  console.log(out);
  t.diagnostic(out);
});
