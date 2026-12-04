import assert from 'node:assert/strict';
import { test } from 'node:test';
import { again, decoder, ELSEWHERE, encoder, LOG, routes, tabs } from './peer-end.mjs';

const N = 3;

const looks = {
  'its own write-back of the times': (tab) => tab.writtenBack(),
  'a stat': (tab) => tab.writer.stat(LOG),
};

for (const [route, open] of Object.entries(routes)) {
  for (const [look, after] of Object.entries(looks)) {
    test(`writing at the end through ${route} keeps another tab's unseen append that landed right after ${look} read the file (#2533)`, {
      timeout: 30_000,
    }, async (t) => {
      const tab = await tabs(t);
      const file = await open(tab);
      const turns = [];
      let looked = Promise.resolve();
      for (let i = 0; i < N; i++) {
        await looked;
        const appended = await tab.appender.append(LOG, encoder.encode(`x${i}\n`));
        const end = await file.end();
        const wrote = await file.write(end, encoder.encode(`y${i}\n`));
        turns.push({ appended, end, wrote });
        if (i + 1 < N) looked = after(tab);
      }
      await file.close();
      const want = Array.from({ length: N }, (_, i) => `x${i}\ny${i}\n`).join('');
      assert.equal(
        decoder.decode(await tab.appender.readFileBuffer(LOG)),
        want,
        JSON.stringify(turns)
      );
      assert.deepEqual(
        turns.map((turn) => turn.end),
        turns.map((turn) => turn.appended),
        JSON.stringify(turns)
      );
      assert.deepEqual(
        turns.map((turn) => turn.wrote),
        turns.map(() => 3)
      );
    });
  }
}

test('a file no other tab holds answers a second stat from the read the kernel just made, with no OPFS call (#2533)', {
  timeout: 30_000,
}, async (t) => {
  const { writer } = await tabs(t);
  assert.equal(await again(writer, ELSEWHERE), 0);
});

test('a file another tab holds answers each stat from OPFS, one call more (#2533)', {
  timeout: 30_000,
}, async (t) => {
  const { writer } = await tabs(t);
  assert.equal(
    await again(writer, LOG),
    1,
    'the second stat of the held file was answered from the earlier read'
  );
});
