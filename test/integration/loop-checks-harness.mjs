import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';
import { withChecks } from './loop-checks-proto.mjs';

export const DESIGNS = {
  base: null,
  count: { design: 'count' },
  load: { design: 'load' },
  'local-16': { design: 'local', mask: 0xffff },
  'local-16h': { design: 'local', mask: 0xffff, hint: true },
  'global-16h': { design: 'global', mask: 0xffff, hint: true },
  'hybrid-h': { design: 'hybrid', mask: 0xffff, entry: true, hint: true },
  direct1: { design: 'direct1' },
  direct1h: { design: 'direct1', hint: true },
  'direct1-plain-h': { design: 'direct1', atomic: false, hint: true },
};

export const NAMES = Object.keys(DESIGNS);

const MODULES = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);

export function instrumented(src, name) {
  const design = DESIGNS[name];
  if (!design) return src;
  const out = withChecks(src, design);
  if (out === src) throw new Error(`${name}: not instrumented`);
  return out;
}

export function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

export function table(title, results) {
  const lines = [`### ${title} (${process.arch}, node ${process.version})`, ''];
  lines.push(`| workload | ${NAMES.join(' | ')} |`);
  lines.push(`|${' --- |'.repeat(NAMES.length + 1)}`);
  for (const [work, by] of Object.entries(results)) {
    const base = median(by.base);
    const cells = NAMES.map((name) => {
      const m = median(by[name]);
      return name === 'base' ? `${m.toFixed(1)} ms` : `${((m / base - 1) * 100).toFixed(1)}%`;
    });
    lines.push(`| ${work} | ${cells.join(' | ')} |`);
  }
  return lines.join('\n');
}

export function cost(file, bytes) {
  const lines = [];
  for (const name of NAMES.filter((n) => DESIGNS[n])) {
    globalThis.gc?.();
    const before = process.memoryUsage().arrayBuffers;
    const started = performance.now();
    const out = instrumented(bytes, name);
    const ms = performance.now() - started;
    const after = process.memoryUsage().arrayBuffers;
    lines.push(
      `| ${file} | ${name} | ${(bytes.length / 1e6).toFixed(1)} MB | ${ms.toFixed(0)} ms | +${((out.length / bytes.length - 1) * 100).toFixed(2)}% | ${((after - before) / 1e6).toFixed(0)} MB |`
    );
  }
  return lines.join('\n');
}

async function install(kernel, base, to) {
  const entries = readdirSync(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(to + relative(base, file), readFileSync(file));
  }
}

export function perlPackage() {
  const dir = mkdtempSync(join(tmpdir(), 'loop-checks-perl-'));
  execFileSync('npm', ['pack', '@ai-ecoverse/wasix-perl@5.42.0-23', '--pack-destination', dir], {
    stdio: 'ignore',
  });
  const tgz = readdirSync(dir).find((f) => f.endsWith('.tgz'));
  execFileSync('tar', ['xzf', join(dir, tgz), '-C', dir]);
  return { root: join(dir, 'package/'), done: () => rmSync(dir, { recursive: true, force: true }) };
}

export async function guest(kind) {
  const kernel = await createNodeKernel();
  const work = [];
  let done = () => {};
  if (kind === 'perl') {
    const perl = perlPackage();
    done = perl.done;
    const home = '/node_modules/@ai-ecoverse/wasix-perl/';
    await install(kernel, perl.root, home);
    const PERL5LIB = `${home}lib/perl5:${home}lib/perl5/wasm32-wasix`;
    const src = new Uint8Array(readFileSync(join(perl.root, 'bin/perl.wasm')));
    for (const name of NAMES) {
      const pkg = `/node_modules/pv-${name}/`;
      await kernel.writeFile(`${pkg}bin/perl.wasm`, instrumented(src, name));
      await kernel.writeFile(
        `${pkg}package.json`,
        JSON.stringify({
          name: `pv-${name}`,
          slicc: {
            abi: 'wasi',
            commands: { [`perl-${name}`]: { wasm: 'bin/perl.wasm', env: { PERL5LIB } } },
          },
        })
      );
    }
    const perlRun = (code) => (name) => [`perl-${name}`, '-MTime::HiRes=time', '-e', code];
    work.push([
      'perl $i++ while',
      perlRun('my $t=time; my $i=0; $i++ while $i < 20_000_000; printf "%.4f\\n", time-$t'),
    ]);
    work.push([
      'perl sub calls + hash',
      perlRun(
        'sub f { $_[0] * 2 } my $t=time; my %h; my $s=0; for my $i (1..2_000_000) { $s += f($i); $h{$i % 1000} = $s; } printf "%.4f\\n", time-$t'
      ),
    ]);
    work.push([
      'perl regex',
      perlRun(
        'my $t=time; my $x = "abc" x 1000; my $n=0; for (1..3000) { $n++ while $x =~ /b(c)a/g } printf "%.4f\\n", time-$t'
      ),
    ]);
  }
  if (kind === 'python') {
    const base = fileURLToPath(new URL('wasix-python/', MODULES));
    const home = '/node_modules/@ai-ecoverse/wasix-python/';
    await install(kernel, base, home);
    const src = new Uint8Array(readFileSync(join(base, 'bin/python.wasm')));
    for (const name of NAMES) {
      const pkg = `/node_modules/yv-${name}/`;
      await kernel.writeFile(`${pkg}bin/python.wasm`, instrumented(src, name));
      await kernel.writeFile(
        `${pkg}package.json`,
        JSON.stringify({
          name: `yv-${name}`,
          slicc: {
            abi: 'wasi',
            commands: {
              [`python-${name}`]: {
                wasm: 'bin/python.wasm',
                argv0Path: true,
                env: { PYTHONHOME: home, PYTHONDONTWRITEBYTECODE: '1' },
                args: ['-X', `slicc_home=${home}`],
              },
            },
          },
        })
      );
    }
    const py = (code) => (name) => [`python-${name}`, '-c', code];
    work.push([
      'python while i += 1',
      py(
        'import time\nt=time.perf_counter()\ni=0\nwhile i < 10_000_000: i += 1\nprint(round(time.perf_counter()-t, 4))'
      ),
    ]);
    work.push([
      'python calls + dict',
      py(
        'import time\ndef f(x): return x*2\nt=time.perf_counter()\nd={}\ns=0\nfor i in range(2_000_000):\n  s += f(i); d[i % 1000] = s\nprint(round(time.perf_counter()-t, 4))'
      ),
    ]);
    work.push([
      'python fib(27)',
      py(
        'import time\ndef fib(n): return n if n < 2 else fib(n-1) + fib(n-2)\nt=time.perf_counter()\nfib(27)\nprint(round(time.perf_counter()-t, 4))'
      ),
    ]);
  }
  if (kind === 'bash') {
    const base = fileURLToPath(new URL('wasm-bash/', MODULES));
    const src = new Uint8Array(readFileSync(join(base, 'bin/bash.wasm')));
    const glue = readFileSync(join(base, 'bin/bash'));
    for (const name of NAMES) {
      const pkg = `/node_modules/bv-${name}/`;
      await kernel.writeFile(`${pkg}bin/bash.wasm`, instrumented(src, name));
      await kernel.writeFile(`${pkg}bin/bash`, glue);
      await kernel.writeFile(
        `${pkg}package.json`,
        JSON.stringify({
          name: `bv-${name}`,
          slicc: {
            abi: 'emscripten',
            commands: { [`bash-${name}`]: { glue: 'bin/bash', wasm: 'bin/bash.wasm' } },
          },
        })
      );
    }
    work.push([
      'bash while ((i++))',
      (name) => [
        `bash-${name}`,
        '-c',
        's=$EPOCHREALTIME; i=0; while ((i<20000)); do ((i++)); done; e=$EPOCHREALTIME; echo "$s $e"',
      ],
    ]);
    work.push([
      'bash string ops',
      (name) => [
        `bash-${name}`,
        '-c',
        's=$EPOCHREALTIME; x=; for ((i=0;i<3000;i++)); do x+=a; y=${x//a/b}; done; e=$EPOCHREALTIME; echo "$s $e"',
      ],
    ]);
  }
  return {
    work,
    run: async (argv) => {
      const got = await kernel.run(argv, { cwd: '/tmp' });
      if (got.status !== 0) throw new Error(`${argv[0]}: ${got.status} ${got.stderr}`);
      const parts = got.stdout.trim().split(/\s+/).map(Number);
      return (parts.length === 2 ? parts[1] - parts[0] : parts[0]) * 1000;
    },
    close: async () => {
      await kernel.terminate();
      done();
    },
  };
}

export async function measure(kind, rounds) {
  const g = await guest(kind);
  const results = {};
  try {
    for (const [work, argv] of g.work) {
      for (let r = 0; r <= rounds; r++) {
        for (const name of NAMES) {
          const ms = await g.run(argv(name));
          if (r > 0) ((results[work] ??= {})[name] ??= []).push(ms);
        }
      }
    }
  } finally {
    await g.close();
  }
  return results;
}
