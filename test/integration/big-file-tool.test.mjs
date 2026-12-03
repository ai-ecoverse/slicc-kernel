import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const tool = new URL('../../tools/big-file.mjs', import.meta.url);

test('importing the manual benchmark ignores CLI arguments and does no work (#1690)', async () => {
  const r = await run(process.execPath, [
    '--input-type=module',
    '-e',
    `process.argv[2]='invalid';await import(${JSON.stringify(tool.href)});console.log('imported');`,
  ]);
  assert.deepEqual(r, { stdout: 'imported\n', stderr: '' });
});

test('the big-file CLI writes and counts a small tmpfs file when invoked through a symlink (#1690)', async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'big-file-cli-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const link = join(scratch, 'probe.mjs');
  await symlink(fileURLToPath(tool), link);
  const { stdout } = await run(process.execPath, ['--import', 'fake-indexeddb/auto', link, '128']);
  const r = JSON.parse(stdout);
  assert.deepEqual([r.status, r.size, r.read], [0, 128, 128]);
  assert.ok(r.peakRss >= r.rssBefore && r.rssBefore > 0);
  assert.equal(r.ratio, Number(((r.peakRss - r.rssBefore) / r.size).toFixed(2)));
});
