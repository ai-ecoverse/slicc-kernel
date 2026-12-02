import assert from 'node:assert/strict';
import { ok } from './kernel.mjs';
import { sh } from './rename-tabs.mjs';

const WRITER = (file, moved) =>
  [
    'import os',
    `fd = os.open('${file}', os.O_WRONLY | os.O_CREAT | os.O_APPEND)`,
    'n = 0',
    'end = None',
    'try:',
    '    while n < 20000:',
    "        os.write(fd, f'{n}\\n'.encode())",
    '        n += 1',
    `        if end is None and os.path.exists('${moved}'): end = n + 200`,
    '        if end is not None and n >= end: break',
    "    print(n, 'ok')",
    'except OSError as e:',
    "    print(n, 'errno', e.errno)",
  ].join('\n');

export async function written(page, writer, { dir, file, from, to, renamed }) {
  await sh(page, `rm -rf ${dir} && mkdir -p ${dir}/a && echo made`);
  await writer.evaluate(
    (s) => {
      window.writeRun = window.kernel.run(['python3', '-c', s], { cwd: '/' });
    },
    WRITER(file, `${dir}/moved`)
  );
  for (;;) {
    const r = await sh(page, `[ -s ${file} ] && echo yes || echo no`);
    if (r.stdout === 'yes\n') break;
  }
  assert.deepEqual(
    await sh(page, `mv ${from} ${to} && : > ${dir}/moved && echo moved`),
    ok('moved\n')
  );
  const wrote = await writer.evaluate(() => window.writeRun);
  assert.equal(wrote.status, 0, wrote.stderr);
  assert.match(wrote.stdout, /^\d+ ok\n$/, `every write succeeded: ${wrote.stdout}`);
  const n = Number(wrote.stdout.split(' ')[0]);
  const r = await sh(
    page,
    `wc -l < ${renamed}; sort -n -u ${renamed} | wc -l; tail -1 ${renamed}; [ -e ${file} ] && echo old || echo gone`
  );
  assert.deepEqual(r, ok(`${n}\n${n}\n${n - 1}\ngone\n`), `every byte is at ${renamed}`);
}
