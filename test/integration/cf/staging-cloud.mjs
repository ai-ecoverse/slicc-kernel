import { verified } from '../../../tools/staging-key.mjs';

export function fakeCloudflare({ silent = [], deaf = [] } = {}) {
  const calls = [];
  const workers = new Map();
  const run = async (args, env, input) => {
    calls.push({ args, env, input });
    const name = args[args.indexOf('--name') + 1];
    const worker = workers.get(name) ?? {};
    workers.set(name, worker);
    if (args[0] === 'secret') worker.KEY_SECRET = input;
    if (args[0] !== 'deploy' || silent.includes(name)) return 'Uploaded\n';
    for (let at = args.indexOf('--var'); at >= 0; at = args.indexOf('--var', at + 1)) {
      const [binding, value] = args[at + 1].split(/:(.*)/);
      worker[binding] = value;
    }
    return `Uploaded ${name}\n  https://${name}.acct.workers.dev\nCurrent Version ID: x\n`;
  };
  const call = async (url, init) => {
    const name = new URL(url).hostname.split('.')[0];
    const allowed = await verified(new Request(url, init), workers.get(name) ?? {});
    if (deaf.includes(name) || allowed) return new Response('unknown route', { status: 404 });
    return new Response('forbidden\n', { status: 403 });
  };
  return { run, calls, workers, call, probe: { call, pauseMs: 0, tries: 2 } };
}
