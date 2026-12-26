export const FILES = [
  'package.json',
  'bin/closetime',
  'bin/closetime.wasm',
  'bin/closetime-wasix.wasm',
];

const SHOW = 'stat -c %.9Y:%.9Z f | tr -d .';
const OLD = 'echo old > f && touch -d @1577934245 f';

const WRITTEN = [
  ['a file made, written and closed', 'fd', 'rm -f f'],
  ['a file whose name is asked instead of its descriptor', 'name', 'rm -f f'],
  ['an old file written in place', 'update', OLD],
  ['an old file appended to', 'append', OLD],
  ['a file made longer by ftruncate', 'resize', 'rm -f f'],
  ['a file of 300000 bytes', 'large', 'rm -f f'],
  ['a file closed on both of its descriptors', 'dup', 'rm -f f'],
  ['a file synced before its close', 'fsync', 'rm -f f'],
  ['a file given old times by futimens', 'futimens', 'rm -f f'],
  ['a file with a private mapping', 'mmap', OLD],
  ["a file closed by the program's exit", 'exit', 'rm -f f'],
];

const UNWRITTEN = [
  ['an old file opened for writing and not written', 'idle', OLD],
  ['a new file not written', 'empty', 'rm -f f'],
];

export const rowsOf = (command) => [
  ...[...WRITTEN, ...UNWRITTEN].map((row) => ({
    name: row[0],
    script: `${row[2]} && ${command.replace('HOW', row[1])} && ${SHOW}`,
    written: WRITTEN.includes(row),
  })),
  {
    name: 'a file two children wrote and read through the descriptor they inherited',
    script: `{ ${command.replace('HOW', 'inherited')} && ${command.replace('HOW', 'look')}; } 2>&1 > f && ${SHOW}`,
    written: true,
  },
];

export const EMSCRIPTEN = 'closetime HOW f';
export const WASIX = 'closetime-wasix HOW f';
export const PTHREAD = 'closetime-wasix HOW f thread';

export function shift({ status, stdout, stderr }) {
  if (status !== 0 || stderr !== '') return { status, stdout, stderr };
  const [opened, seen, ...later] = stdout.trim().split('\n');
  return { written: seen !== opened, seen, later };
}

export const still = (written, { seen, later }) => ({
  written,
  seen,
  later: Array(later?.length || 1).fill(seen),
});

export const GIT = [
  'rm -rf r && mkdir r && cd r',
  'git -c init.defaultBranch=main init -q',
  'for i in 1 2 3 4 5 6; do echo $i > f$i; done',
  'git add .',
  'git -c user.name=a -c user.email=a@b commit -qm x',
  'rm f*',
  'git checkout -q -- .',
  "stat --printf 'ctime: %.9Z\\nmtime: %.9Y\\n' f* | tr . :",
  'echo and in the index',
  'git ls-files --debug | while read -r k v; do case $k in [cm]time:) echo "$k $v" ;; esac; done',
].join(' && ');

export function checkedOut({ status, stdout, stderr }) {
  const [files, index] = stdout.split('and in the index\n');
  return { status, stderr, files: files.replace(/:0+(?=\d)/g, ':'), index };
}
