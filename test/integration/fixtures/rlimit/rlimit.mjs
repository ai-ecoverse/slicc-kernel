const number = (s) => (s === 'inf' ? Infinity : Number(s));
const shown = (v) => (v === Infinity ? 'inf' : String(v));
const resource = (s) => (/^\d+$/.test(s) ? Number(s) : s);

export default async function main(ctx) {
  const say = (line) => ctx.write(1, `${line}\n`);
  const limits = (label, l) => say(`${label} ${shown(l.soft)} ${shown(l.hard)}`);
  const attempt = async (label, fn) => {
    try {
      return await fn();
    } catch (e) {
      await say(`${label} ${e.code ?? e.message}`);
      return undefined;
    }
  };
  const args = ctx.argv.slice(1);
  while (args.length) {
    const op = args.shift();
    if (op === 'get' || op === 'sget') {
      const r = resource(args.shift());
      const got = await attempt(op, () =>
        op === 'get' ? ctx.prlimit(0, r) : ctx.sync.prlimit(0, r)
      );
      if (got) await limits(op, got);
    } else if (op === 'set' || op === 'sset') {
      const r = resource(args.shift());
      const next = { soft: number(args.shift()), hard: number(args.shift()) };
      const set = op === 'set' ? () => ctx.prlimit(0, r, next) : () => ctx.sync.prlimit(0, r, next);
      if (await attempt(op, set)) await say(`${op} ok`);
    } else if (op === 'pget') {
      const pid = Number(args.shift());
      const got = await attempt(op, () => ctx.prlimit(pid, resource(args.shift())));
      if (got) await limits(op, got);
    } else if (op === 'pset') {
      const pid = Number(args.shift());
      const r = resource(args.shift());
      const next = { soft: number(args.shift()), hard: number(args.shift()) };
      const got = await attempt(op, () => ctx.prlimit(pid, r, next));
      if (got) await limits(op, got);
    } else if (op === 'fill') {
      let last = -1;
      for (;;) {
        try {
          last = (await ctx.open('/dev/null')).fd;
        } catch (e) {
          await say(`fill ${last} ${e.code}`);
          break;
        }
      }
    } else if (op === 'open') {
      const file = await attempt(op, () => ctx.open('/dev/null'));
      if (file) await say(`open ${file.fd}`);
    } else if (op === 'close') {
      const fd = Number(args.shift());
      if ((await attempt(op, () => ctx.close(fd).then(() => true))) === true) await say('close 0');
    } else if (op === 'pipe') {
      const pair = await attempt(op, () => ctx.pipe());
      if (pair) await say(`pipe ${pair[0]} ${pair[1]}`);
    } else if (op === 'valid') {
      const fd = Number(args.shift());
      if (await attempt(op, () => ctx.fdStatus(fd))) await say(`valid ${fd}`);
    } else if (op === 'run') {
      const started = Date.now();
      const child = await ctx.spawn({
        argv: args.splice(0),
        stdin: 'inherit',
        stdout: 'inherit',
        stderr: 'inherit',
      });
      const ended = await child.wait();
      await say(`run ${ended.status} ${ended.signal ?? 0} ${Date.now() - started}`);
    } else {
      await say(`unknown ${op}`);
      return 2;
    }
  }
  return 0;
}
