const spin = (ms) => {
  const end = Date.now() + ms;
  while (Date.now() < end);
};

export default async function sigwindow(ctx) {
  const mode = ctx.argv[1] ?? 'ignore';
  let got = 0;
  if (mode === 'default') {
    await ctx.signals.ignore('SIGTERM');
    await ctx.write(1, 'ignoring\n');
    ctx.signals.reset('SIGTERM');
  } else {
    await ctx.write(1, 'before\n');
    if (mode === 'catch')
      ctx.signals.on('SIGTERM', (sig) => {
        got = sig;
      });
    else ctx.signals.ignore('SIGTERM');
  }
  spin(1500);
  await new Promise((resolve) => setTimeout(resolve, 50));
  await ctx.write(1, 'after\n');
  await ctx.write(1, `caught ${got}\n`);
  return 0;
}
