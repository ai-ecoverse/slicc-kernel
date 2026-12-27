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

export const holdMoves = async (page) => {
  await page.evaluate(() => {
    window.steps = new Set();
    window.channel = new BroadcastChannel('hold-move');
    window.channel.onmessage = ({ data }) => window.steps.add(data);
    window.channel.postMessage('hold');
  });
  await page.until(() => window.steps.has('holding'));
};
