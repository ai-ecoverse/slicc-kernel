import assert from 'node:assert/strict';
import { test } from 'node:test';
import { backing, decoder, ELSEWHERE, encoder, LOG, routes, tabs } from './peer-end.mjs';

const calls = async (writer, op) => {
  const before = writer.opfsCalls();
  await op();
  return writer.opfsCalls() - before;
};

async function closedRightAway(
  tab,
  file,
  { looking = async () => {}, closed = async () => {}, drop = [LOG] } = {}
) {
  const end0 = await file.end();
  const wrote0 = await file.write(end0, encoder.encode('y0\n'));
  await tab.writtenBack();
  await looking();
  const appended = await tab.appender.append(LOG, encoder.encode('x1\n'));
  await tab.appender.announceHolds([], drop, true);
  const heard = tab.held();
  await closed();
  const stored = (await backing(tab)).length;
  const end1 = await file.end();
  const wrote1 = await file.write(end1, encoder.encode('y1\n'));
  await file.close();
  return { end0, wrote0, appended, heard, stored, end1, wrote1 };
}

function wholeLog(trace, bytes) {
  assert.deepEqual(
    [trace.heard, trace.end1, trace.wrote0, trace.wrote1],
    [[], trace.appended, 3, 3],
    JSON.stringify(trace)
  );
  assert.equal(trace.stored, trace.appended, JSON.stringify(trace));
  assert.equal(decoder.decode(bytes), 'y0\nx1\ny1\n', JSON.stringify(trace));
}

for (const [route, open] of Object.entries(routes)) {
  for (const blind of [true, false]) {
    test(`writing at the end through ${route} keeps the append of a tab that appended and closed right away, ${blind ? 'its notice unseen' : 'its notice seen'} (#2542)`, {
      timeout: 30_000,
    }, async (t) => {
      const tab = await tabs(t, { blind });
      const trace = await closedRightAway(tab, await open(tab));
      const bytes = await backing(tab);
      wholeLog(trace, bytes);
      assert.deepEqual(await tab.appender.readFileBuffer(LOG), bytes);
    });
  }
}

const HOLD_ENDS = 4096;
const many = Array.from({ length: HOLD_ENDS }, (_, i) => `/z/${i}`);

for (const rollover of [false, true])
  test(`a read of the file that started before the other tab's append and ended after its hold did is not kept as the end${rollover ? `, the ${HOLD_ENDS} hold ends kept forgotten meanwhile` : ''} (#2542)`, {
    timeout: 30_000,
  }, async (t) => {
    const tab = await tabs(t, { hold: rollover ? [LOG, ...many] : [LOG] });
    await inFlight(t, tab, rollover ? [LOG, ...many] : [LOG]);
  });

async function inFlight(t, tab, drop) {
  const file = await routes["a JS program's ctx.sync.open, at f.size()"](tab);
  const handle = await tab.raw();
  const read = handle.getFile.bind(handle);
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let armed = false;
  t.mock.method(handle, 'getFile', async () => {
    const snapshot = await read();
    if (armed) {
      armed = false;
      started.resolve(snapshot.size);
      await resume.promise;
    }
    return snapshot;
  });
  let stat;
  let seen;
  const trace = await closedRightAway(tab, file, {
    drop,
    looking: async () => {
      armed = true;
      stat = tab.writer.stat(LOG);
      seen = await started.promise;
    },
    closed: async () => {
      resume.resolve();
      await stat;
    },
  });
  assert.equal(seen, 3);
  wholeLog(trace, await backing(tab));
}

test(`forgetting the ${HOLD_ENDS} hold ends kept leaves the short-lived read of a file never held as it was (#2542)`, {
  timeout: 30_000,
}, async (t) => {
  const { writer, appender } = await tabs(t, { hold: [LOG, ...many] });
  await writer.stat(ELSEWHERE);
  await appender.announceHolds([], [LOG, ...many], true);
  assert.equal(await calls(writer, () => writer.stat(ELSEWHERE)), 0);
});

test('with two tabs holding the file, the end is the real one when the first lets go and when the last does (#2542)', {
  timeout: 30_000,
}, async (t) => {
  const tab = await tabs(t, { appenders: 2 });
  const [first, last] = tab.appenders;
  const file = await routes["a JS program's ctx.sync.open, at f.size()"](tab);
  const turns = [];
  const end0 = await file.end();
  turns.push({ end: end0, wrote: await file.write(end0, encoder.encode('y0\n')) });
  for (const [i, other] of [first, last].entries()) {
    await tab.writtenBack();
    const appended = await other.append(LOG, encoder.encode(`x${i + 1}\n`));
    await other.announceHolds([], [LOG], true);
    const heard = tab.held();
    const end = await file.end();
    const wrote = await file.write(end, encoder.encode(`y${i + 1}\n`));
    turns.push({ appended, heard, end, wrote });
  }
  await file.close();
  assert.deepEqual(
    turns.slice(1).map(({ heard, end }) => [heard, end]),
    [
      [[LOG], turns[1].appended],
      [[], turns[2].appended],
    ],
    JSON.stringify(turns)
  );
  assert.deepEqual(
    turns.map(({ wrote }) => wrote),
    [3, 3, 3]
  );
  assert.equal(decoder.decode(await backing(tab)), 'y0\nx1\ny1\nx2\ny2\n', JSON.stringify(turns));
});

test('the end of the last hold on a file makes its next stat read OPFS once, and the one after uses the short-lived read again (#2542)', {
  timeout: 30_000,
}, async (t) => {
  const { writer, appender } = await tabs(t);
  await writer.stat(LOG);
  await appender.announceHolds([], [LOG], true);
  const stat = () => writer.stat(LOG);
  assert.deepEqual([await calls(writer, stat), await calls(writer, stat)], [1, 0]);
});

test('the end of a hold on one file leaves the short-lived read of another as it was (#2542)', {
  timeout: 30_000,
}, async (t) => {
  const { writer, appender } = await tabs(t);
  await writer.stat(ELSEWHERE);
  await appender.announceHolds([], [LOG], true);
  assert.equal(await calls(writer, () => writer.stat(ELSEWHERE)), 0);
});

test('a file this tab never heard held keeps its short-lived read when holds change and end elsewhere (#2542)', {
  timeout: 30_000,
}, async (t) => {
  const { writer, appender } = await tabs(t, { hold: [ELSEWHERE] });
  await writer.stat(LOG);
  await appender.announceHolds([[ELSEWHERE, 'moved']], [], true);
  await appender.announceHolds([], [ELSEWHERE], true);
  assert.equal(await calls(writer, () => writer.stat(LOG)), 0);
});
