const counts = new Map();
const stacks = new Map();
const STACKS = 4096;
const DEPTH = 48;
const TAILS = 16;
let overflow = 0;
const control = new BroadcastChannel('agent-install-resolves');
const resolve = FileSystemDirectoryHandle.prototype.resolve;
let recording = false;
FileSystemDirectoryHandle.prototype.resolve = function (handle) {
  if (recording) {
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = DEPTH;
    const stack = new Error().stack;
    Error.stackTraceLimit = limit;
    const frame =
      stack
        ?.split('\n')
        .find((line) => line.includes('/dist/kernel-worker.js:'))
        ?.trim() ?? 'unattributed';
    counts.set(frame, (counts.get(frame) ?? 0) + 1);
    const seen = stacks.get(stack);
    if (seen !== undefined) stacks.set(stack, seen + 1);
    else if (stacks.size < STACKS) stacks.set(stack, 1);
    else overflow++;
  }
  return resolve.call(this, handle);
};

const named = (line) => {
  const text = line
    .trim()
    .replace(/^at /, '')
    .replace(/^async /, '');
  const open = text.lastIndexOf(' (');
  return (open === -1 ? '<anonymous>' : text.slice(0, open)).replace(/ \[as [^\]]+\]$/, '');
};
const ends = (name, method) => name === method || name.endsWith(`.${method}`);
const ENTRY = /\.(alonePlain|privateOp|peerOp|creationOp|dispatch\d*)$/;
const FIXED = new Set([
  'checked-create',
  'other resolve site',
  'flushFileTimes',
  'creation-parent stat',
  'copy-source path',
  'unknown: no kernel frame',
  'unknown: stack truncated',
]);

function caller(stack) {
  const lines = (stack ?? '').split('\n').filter((line) => line.trimStart().startsWith('at '));
  const names = lines.filter((line) => line.includes('/dist/kernel-worker.js:')).map(named);
  if (names.length === 0) return 'unknown: no kernel frame';
  const at = (method) => names.findIndex((name) => ends(name, method));
  if (!ends(names[0], 'current'))
    return at('createInParent') !== -1 ? 'checked-create' : 'other resolve site';
  if (at('flushFileTimes') !== -1) return 'flushFileTimes';
  if (at('creationTarget') !== -1 && at('lookupEntry') === -1) return 'creation-parent stat';
  const copy = at('copyFile');
  if (copy > 0) {
    const callee = names[copy - 1];
    if (callee === 'VfsNodes.real' || callee === 'realTarget' || ends(callee, 'locate'))
      return 'copy-source path';
    return `copy, other: ${callee}`;
  }
  if (lines.length >= DEPTH) return 'unknown: stack truncated';
  const entry = names.findIndex((name) => ENTRY.test(name));
  const method = entry > 0 ? names[entry - 1] : names[0];
  return `unknown: ${method}, chain ends at ${names.at(-1)}`;
}

function callers() {
  const buckets = new Map();
  for (const [stack, n] of stacks) {
    const name = caller(stack);
    buckets.set(name, (buckets.get(name) ?? 0) + n);
  }
  const ranked = [...buckets].sort((a, b) => b[1] - a[1]);
  const kept = ranked.filter(([name]) => FIXED.has(name));
  const tails = ranked.filter(([name]) => !FIXED.has(name));
  const out = Object.fromEntries(kept.map(([name, n]) => [`caller ${name}`, n]));
  for (const [name, n] of tails.slice(0, TAILS)) out[`caller ${name}`] = n;
  const rest = tails.slice(TAILS).reduce((sum, [, n]) => sum + n, 0);
  if (rest) out['caller more callers or chain ends'] = rest;
  if (overflow) out['caller unclassified: distinct stack cap'] = overflow;
  out['caller distinct stacks'] = stacks.size;
  return out;
}

control.onmessage = ({ data }) => {
  if (data !== 'start' && data !== 'stop') return;
  if (data === 'start') {
    counts.clear();
    stacks.clear();
    overflow = 0;
  }
  recording = data === 'start';
  const extra = data === 'stop' ? callers() : {};
  control.postMessage({ phase: data, counts: { ...Object.fromEntries(counts), ...extra } });
};
