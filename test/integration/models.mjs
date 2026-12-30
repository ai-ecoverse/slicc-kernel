import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as acorn from 'acorn';

export const ROOT =
  process.env.SLICC_MODELS_ROOT || join(dirname(fileURLToPath(import.meta.url)), '../..');
export const DIR = join(ROOT, 'docs/models');
export const LIMIT_MS = 600_000;

const CLI = fileURLToPath(new URL('../bin/everystate.mjs', import.meta.resolve('everystate')));
const CODE_LINE =
  /^[ \t]*(src\/\S+\.ts)[ \t]+([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?)[ \t]+([0-9a-f]{8}|-{8})[ \t]*$/gm;
const PARSE = { ecmaVersion: 'latest', sourceType: 'module' };

function findFunction(source, name) {
  const ast = acorn.parse(source, PARSE);
  const [outer, method] = name.split('.');
  for (const top of ast.body) {
    const node = top.type.startsWith('Export') && top.declaration ? top.declaration : top;
    if (node.type === 'FunctionDeclaration' && node.id.name === outer && !method) return node;
    if (node.type === 'VariableDeclaration' && !method) {
      const d = node.declarations.find((x) => x.id.name === outer);
      if (d) return d;
    }
    if (node.type === 'ClassDeclaration' && node.id.name === outer && method) {
      return node.body.body.find((m) => m.key && m.key.name === method) || null;
    }
  }
  return null;
}

export function fingerprint(file, name) {
  const source = stripTypeScriptTypes(readFileSync(join(ROOT, file), 'utf8'));
  const node = findFunction(source, name);
  if (!node) return null;
  const text = source.slice(node.start, node.end);
  const hash = createHash('sha256');
  for (const t of acorn.tokenizer(text, PARSE))
    hash.update(text.slice(t.start, t.end)).update('\u0001');
  return hash.digest('hex').slice(0, 8);
}

export function models() {
  const files = readdirSync(DIR);
  const names = files.filter((f) => f.endsWith('.tla')).map((f) => f.slice(0, -4));
  const owner = (stem) =>
    names
      .filter((n) => stem === n || (stem.startsWith(n) && /^[A-Z]/.test(stem.slice(n.length))))
      .sort((a, b) => b.length - a.length)[0];
  return names.sort().map((name) => {
    const file = `${name}.tla`;
    const source = readFileSync(join(DIR, file), 'utf8');
    const head = source.slice(0, source.indexOf('*)') + 2);
    const code = [...head.matchAll(CODE_LINE)].map(([, f, fn, hash]) => ({ file: f, fn, hash }));
    const configs = files
      .filter((c) => c.endsWith('.cfg') && owner(c.slice(0, -4)) === name)
      .sort()
      .map((c) => ({ file: c, broken: c.slice(name.length).startsWith('Broken') }));
    const summary = ((head.match(/\(\*\s*([^\n]*)/) || [])[1] || '').trim();
    return { name, file, source, code, configs, summary };
  });
}

export function run(model, config, { limit = LIMIT_MS } = {}) {
  const args = [CLI, '-json', '-workers', 'auto', '-config', config.file, model.file];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: DIR, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => {
      out += d;
    });
    child.stderr.on('data', (d) => {
      err = (err + d).slice(-2000);
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve({ status: 'timeout', exit: null });
    }, limit);
    child.once('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.once('close', (exit, signal) => {
      clearTimeout(timer);
      const last = out.trim().split('\n').pop();
      try {
        resolve({ ...JSON.parse(last), exit });
      } catch {
        resolve({ status: 'error', exit, signal, output: out.slice(-2000), stderr: err });
      }
    });
  });
}

export function stamp(model) {
  let { source } = model;
  const stamped = [];
  for (const c of model.code) {
    const now = fingerprint(c.file, c.fn);
    if (!now) throw new Error(`${c.fn} is no top-level function or method of ${c.file}`);
    const file = c.file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const fn = c.fn.replace('.', '\\.');
    source = source.replace(
      new RegExp(`^([ \\t]*${file}[ \\t]+${fn}[ \\t]+)(?:[0-9a-f]{8}|-{8})`, 'm'),
      `$1${now}`
    );
    stamped.push({ ...c, hash: now });
  }
  writeFileSync(join(DIR, model.file), source);
  return stamped;
}

export function verdict(config, result) {
  let died = '';
  if (result.message) died = `: ${result.message.trim().replace(/\s*\n\s*/g, ' ')}`;
  else if (result.status === 'error') {
    const how = result.signal ? `killed by ${result.signal}` : `exit ${result.exit}`;
    const tail = (result.stderr || result.output || '').trim().split('\n').slice(-3).join(' | ');
    died = `: ${how}${tail ? `, ${tail}` : ''}`;
  }
  if (config.broken)
    return result.exit === 12 || result.exit === 13
      ? null
      : `did not break (${result.status}${died})`;
  return result.exit === 0
    ? null
    : `${result.status}${result.name ? ` ${result.name}` : ''}${died}`;
}

function stale(m) {
  let failed = 0;
  for (const c of m.code) {
    const now = fingerprint(c.file, c.fn);
    if (now === c.hash) continue;
    failed++;
    console.log(`${m.name}: ${c.file} ${c.fn} is ${now ?? 'gone'}, was ${c.hash} when compared`);
  }
  return failed;
}

async function check(m) {
  let failed = stale(m);
  for (const config of m.configs) {
    const started = Date.now();
    const result = await run(m, config);
    const wrong = verdict(config, result);
    if (wrong) failed++;
    const took = ((Date.now() - started) / 1000).toFixed(1);
    const mark = wrong ? 'FAIL' : 'ok  ';
    console.log(
      `${mark} ${config.file.padEnd(36)} ${result.status} ${result.distinct ?? ''} ${took}s ${wrong ?? ''}`
    );
  }
  return failed;
}

async function main(args) {
  if (args.includes('--list')) {
    for (const m of models()) console.log(`${m.name.padEnd(16)} ${m.summary}`);
    return 0;
  }
  const names = args.filter((a) => !a.startsWith('--'));
  const chosen = models().filter((m) => names.length === 0 || names.includes(m.name));
  if (names.length > 0 && chosen.length !== names.length)
    throw new Error(`no model named ${names.join(', ')}`);
  if (args.includes('--stamp')) {
    for (const m of chosen)
      for (const c of stamp(m)) console.log(`${m.name} ${c.file} ${c.fn} ${c.hash}`);
    return 0;
  }
  let failed = 0;
  for (const m of chosen) failed += await check(m);
  return failed === 0 ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
