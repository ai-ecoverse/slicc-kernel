const BASE = ['wasm-bash', 'wasm-coreutils'];

export const KEPT = '1709210096 hello\n';

const SETUP = 'set -e; mkdir -p t/d t/o; cd t; echo hello > d/f; touch -d @1709210096 d/f';
const SHOW = (file) => `echo "$(stat -c %Y ${file}) $(cat ${file})"`;

export const ROWS = [
  ['cp -a', 'cp -a d o/', SHOW('o/d/f')],
  ['cp -p into a directory', 'cp -p d/f o/', SHOW('o/f')],
  ['install -p into a directory', 'install -p d/f o/', SHOW('o/f')],
  ['tar -x -C', 'tar -cf a.tar -C d f; tar -x -f a.tar -C o', SHOW('o/f'), 'wasm-tar'],
  [
    'gzip of a file in a directory',
    'gzip d/f; test ! -e d/f',
    'echo "$(stat -c %Y d/f.gz) $(gzip -dc d/f.gz)"',
    'wasm-gzip',
  ],
].map(([name, run, show, ...extra]) => ({
  name,
  script: [SETUP, run, show].join('; '),
  packages: [...BASE, ...extra],
}));
