export const start = (page, moves) =>
  page.evaluate(async (count) => {
    window.kernel.terminate();
    const worker = new URL('/rename/hold-move-worker.js', location.href);
    if (count) worker.searchParams.set('moves', count);
    await window.secondKernel({ users: 'enforce', worker }, 'kernel');
    for (const name of ['alice', 'bob'])
      if (!(await window.kernel.users.list()).some((user) => user.name === name))
        await window.kernel.users.add({ name });
  }, moves);

export const tell = async (page, message, answer) => {
  await page.evaluate((data) => {
    window.steps ??= new Set();
    if (!window.channel) {
      window.channel = new BroadcastChannel('hold-move');
      window.channel.onmessage = ({ data }) => window.steps.add(data);
    }
    window.channel.postMessage(data);
  }, message);
  await page.until((expected) => window.steps.has(expected), answer);
};

export const holdMoves = (page) => tell(page, 'hold', 'holding');
