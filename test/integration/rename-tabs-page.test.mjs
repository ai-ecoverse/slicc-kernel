import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, installPackage, ok } from './kernel.mjs';
import { peerTab, sh, tree, whole, wholeAs } from './rename-tabs.mjs';

const chrome = await launch();
after(() => chrome.close());

const FILES = 120;
const ROUNDS = Number(process.env.RENAME_ROUNDS ?? 20);

const POLL = (dir, pause = '') =>
  [
    `cd ${dir}`,
    'shopt -s nullglob',
    'n=0; bad=0',
    'names() { local x out=""; for x in *; do case $x in a|b) out="$out$x";; esac; done; echo "$out"; }',
    'while [ ! -e stop ]; do',
    '  before=$(names)',
    '  if [ "$before" != a ] && [ "$before" != b ]; then',
    '    bad=$((bad+1)); [ $bad -le 5 ] && echo "parent shows [$before]"',
    '  else',
    ...(pause ? [`    ${pause}`] : []),
    '    files=($before/lib/*); c=${#files[@]}',
    '    if [ -e $before/package.json ]; then p=1; else p=0; fi',
    ...(pause ? [`    ${pause}`] : []),
    '    after=$(names)',
    `    if [ "$after" = "$before" ] && { [ $c -ne ${FILES} ] || [ $p -eq 0 ]; }; then`,
    '      bad=$((bad+1)); [ $bad -le 5 ] && echo "partial $before: $c package.json=$p"',
    '    fi',
    '  fi',
    '  n=$((n+1)); echo $n > tick',
    'done',
    'echo "samples $n bad $bad"',
  ].join('\n');

const SETTLE_S = 30;

const SETTLE = [
  'settle() {',
  '  local t u end=$((SECONDS + ' + SETTLE_S + '))',
  '  read -r t 2>/dev/null < tick',
  '  until read -r u 2>/dev/null < tick; [ "$u" != "$t" ]; do',
  '    if [ $SECONDS -ge $end ]; then echo "the poller took no sample in ' +
    SETTLE_S +
    ' s, last at ${t:-none}"; return 1; fi',
  '  done',
  '}',
].join('\n');

const ROUND = (dir, paced) =>
  `cd ${dir} && ${SETTLE}\nmv a b && ${paced ? 'settle && ' : ''}mv b a && ${paced ? 'settle && ' : ''}echo renamed`;

async function renames(page, dir, paced) {
  try {
    for (let r = 1; r <= ROUNDS; r++) {
      const round = await sh(page, ROUND(dir, paced));
      if (round.stdout !== 'renamed\n') return { ...round, round: r };
    }
    return ok('renamed\n');
  } finally {
    await sh(page, `: > ${dir}/stop`);
  }
}

async function polled(page, other, { at, through = at, label, pause = '', paced = true }) {
  await sh(page, `rm -f ${at}/stop ${at}/tick`);
  await other.evaluate(
    (s) => {
      window.pollRun = window.kernel.run(['bash', '-c', s], { cwd: '/' });
    },
    POLL(at, pause)
  );
  const renamed = await renames(page, through, paced);
  const poll = await other.evaluate(() => window.pollRun);
  console.log(`${label}: ${poll.stdout.trim().split('\n').at(-1)}`);
  assert.deepEqual(renamed, ok('renamed\n'));
  assert.match(poll.stdout, /samples [1-9]\d* bad 0\n$/, poll.stdout.slice(0, 2000));
}

test('another tab polling a directory a kernel renames back and forth never sees it half moved, nor both names in the parent (#1140)', {
  timeout: 1_500_000,
}, async (t) => {
  const { page } = await booted(chrome, t);
  await installPackage(page, 'wasm-coreutils');
  const dir = '/root/rt';
  assert.deepEqual(await sh(page, tree(dir, FILES)), ok('made\n'));
  const other = await peerTab(page);
  await polled(page, other, { at: dir, label: 'poller' });
  await polled(page, other, {
    at: dir,
    label: `a poller slower than the renames${process.env.RENAME_UNPACED ? ' (unpaced)' : ''}`,
    pause: `sleep ${process.env.RENAME_PAUSE ?? '0.15'}`,
    paced: process.env.RENAME_UNPACED === undefined,
  });
  const seen = await sh(other, whole(dir));
  assert.ok(wholeAs(FILES)(seen.stdout), seen.stdout);
  assert.deepEqual(
    await sh(page, `mkdir -p /root/rs/real && ln -s real /root/rs/link && echo linked`),
    ok('linked\n')
  );
  assert.deepEqual(await sh(page, tree('/root/rs/real', FILES)), ok('made\n'));
  await polled(page, other, {
    at: '/root/rs/real',
    through: '/root/rs/link',
    label: 'through a link',
  });
});
