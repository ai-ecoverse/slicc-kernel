const pause = () => new Promise((resolve) => setTimeout(resolve, 20));

const described = (writer) => {
  if (!writer) return 'not started';
  if (writer.result) return `exited ${JSON.stringify(writer.result)}`;
  if (writer.rejected !== undefined) return `kernel.run rejected: ${writer.rejected}`;
  return 'running';
};

export const startWriter = (tab, script) =>
  tab.evaluate((s) => {
    window.writeRun = window.kernel.run(['python3', '-c', s], { cwd: '/' });
    window.writeState = { running: true };
    window.writeRun.then(
      (result) => {
        window.writeState = { result };
      },
      (error) => {
        window.writeState = { rejected: error?.stack ?? String(error) };
      }
    );
  }, script);

export function waits(t) {
  let pending;
  let last = 'nothing';
  t.signal.addEventListener('abort', () => {
    if (!pending) return;
    const { what, since, polls, writer } = pending;
    const state =
      polls === 0
        ? 'no poll answered yet'
        : `writer at the last of ${polls} polls: ${described(writer)}`;
    console.log(
      `aborted "${t.name}" after ${Date.now() - since} ms waiting for ${what} (last reached: ${last}); ${state}`
    );
  });
  async function poll(what, probe, needsWriter) {
    const wait = { what, since: Date.now(), polls: 0, writer: undefined };
    pending = wait;
    try {
      for (;;) {
        const { reached, writer } = await probe();
        wait.polls += 1;
        wait.writer = writer;
        if (reached) {
          last = what;
          return;
        }
        if (needsWriter && (writer?.result || writer?.rejected !== undefined)) {
          throw new Error(`the writer ended before ${what}, ${described(writer)}`);
        }
        await pause();
      }
    } finally {
      if (pending === wait) pending = undefined;
    }
  }
  return {
    heard: (tab, what, match, { writer = false } = {}) =>
      poll(
        what,
        async () => {
          const { log, writer } = await tab.evaluate(() => ({
            log: window.pauseLog,
            writer: window.writeState,
          }));
          return { reached: log.some((m) => match(m)), writer };
        },
        writer
      ),
    exists: (tab, path, { writer = false } = {}) =>
      poll(
        `${path} in OPFS`,
        () =>
          tab.evaluate(async (p) => {
            const writer = window.writeState;
            return { reached: await window.opfs.exists(p), writer };
          }, path.slice(1)),
        writer
      ),
  };
}
