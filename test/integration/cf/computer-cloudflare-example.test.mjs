import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { stagingKey } from '../../../tools/staging-key.mjs';
import { deployedAt, skipLocally, startDev } from './cloudflare-fixture/dev.mjs';
import { messageWasm, printfOf } from './message-wasm.mjs';

const config = fileURLToPath(
  new URL('../../../examples/cloudflare-computer/wrangler.json', import.meta.url)
);
const remote = await deployedAt(process.env.SLICC_CF_COMPUTER_URL);
const computer = `test-${crypto.randomUUID()}`;
let state;
let dev;

function call(method, path, body, { key = dev.key, query = '' } = {}) {
  const joined = `${path}${path.includes('?') ? '&' : '?'}computer=${computer}${query}`;
  return dev.fetch(`${dev.url}${joined}`, {
    method,
    headers: key ? { authorization: `Bearer ${key}` } : {},
    ...(body === undefined ? {} : { body }),
  });
}

async function json(method, path, body) {
  const response = await call(method, path, body);
  const text = await response.text();
  try {
    return { httpStatus: response.status, ...JSON.parse(text) };
  } catch {
    return { httpStatus: response.status, text };
  }
}

const exec = (source, extra = {}) => json('POST', '/exec', JSON.stringify({ source, ...extra }));
const put = (path, text) => json('PUT', `/file?path=${encodeURIComponent(path)}`, text);

async function read(path) {
  const response = await call('GET', `/file?path=${encodeURIComponent(path)}`);
  return { status: response.status, text: await response.text() };
}

async function streamed(source, extra = {}, onEvent = () => {}) {
  const start = performance.now();
  const response = await call('POST', '/exec', JSON.stringify({ source, stream: true, ...extra }));
  assert.equal(response.status, 200);
  const events = [];
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl = buffer.indexOf('\n');
    while (nl >= 0) {
      const event = { ...JSON.parse(buffer.slice(0, nl)), at: performance.now() - start };
      buffer = buffer.slice(nl + 1);
      events.push(event);
      await onEvent(event);
      nl = buffer.indexOf('\n');
    }
  }
  return events;
}

async function observeBeforeExit(source, gate, files) {
  const observations = [];
  const observed = async ([path, expected]) => {
    const states = [];
    const end = Date.now() + 5000;
    for (;;) {
      const { status, text } = await read(path);
      const state = { status, text, bytes: new TextEncoder().encode(text).length };
      if (states.at(-1)?.status !== status || states.at(-1)?.text !== text) states.push(state);
      if ((status === 200 && text === expected) || Date.now() >= end) return { path, states };
      if (status !== 200 && status !== 404) return { path, states };
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  const events = await streamed(
    [source, 'echo observing', `until [ -e ${gate} ]; do sleep 0.1; done`].join('; '),
    { timeoutMs: 30_000 },
    async (event) => {
      if (event.name !== 'stdout' || !event.value.includes('observing')) return;
      try {
        observations.push(...(await Promise.all(files.map(observed))));
      } finally {
        assert.equal((await put(gate, 'resume')).httpStatus, 200);
      }
    }
  );
  return { events: events.map(({ name, value, code }) => ({ name, value, code })), observations };
}

async function restartedDev() {
  if (remote.url) return;
  await dev.stop();
  dev = await startDev(config, { persist: join(state, 'state') });
}

before(async () => {
  state = await mkdtemp(join(tmpdir(), 'slicc-cf-computer-'));
  dev = await startDev(config, { remote, persist: join(state, 'state') });
});

after(async () => {
  await dev?.stop?.();
  await rm(state, { recursive: true, force: true });
});

const skipped = (t) => skipLocally(t, dev?.skip);

describe('the Computer example Worker', { concurrency: false }, () => {
  test('every route is behind the key', async (t) => {
    if (skipped(t)) return;
    const others = remote.url
      ? []
      : [
          await stagingKey(dev.secret, String(Number(dev.run) + 1)),
          await stagingKey(`${dev.secret}x`, dev.run),
        ];
    for (const [method, path] of [
      ['GET', '/boot'],
      ['GET', '/file?path=/workspace/x'],
      ['PUT', '/file?path=/workspace/x'],
      ['POST', '/exec'],
      ['POST', '/kill'],
      ['POST', '/reopen'],
      ['POST', '/abort'],
      ['GET', '/nowhere'],
    ]) {
      for (const key of ['', 'wrong', ...others]) {
        const response = await call(method, path, undefined, { key });
        assert.equal(response.status, 403, path);
        assert.equal(await response.text(), 'forbidden\n', path);
      }
      const asked = await call(method, path, undefined, { query: '&key=1' });
      assert.equal(asked.status, 403, `${path} with the key and a key parameter in its URL`);
      await asked.body?.cancel();
      if (remote.url) continue;
      const inUrl = await call(method, path, undefined, { key: '', query: `&key=${dev.key}` });
      assert.equal(inUrl.status, 403, `${path} with the key in its URL`);
      await inUrl.body?.cancel();
    }
  });

  test("the run's key opens it as a Bearer or an x-slicc-key header, no answer to it redirects, and its log holds neither the key nor the secret", async (t) => {
    if (skipped(t)) return;
    const bearer = await call('GET', '/nowhere');
    assert.equal(bearer.status, 404, await bearer.text());
    const header = await dev.fetch(`${dev.url}/nowhere?computer=${computer}`, {
      headers: { 'x-slicc-key': dev.key },
    });
    assert.equal(header.status, 404, await header.text());
    for (const [method, path] of [
      ['GET', '/nowhere'],
      ['PUT', '/file?path=relative'],
      ['POST', '/exec'],
      ['POST', '/kill'],
    ]) {
      const response = await call(method, path);
      assert.ok(response.status < 300 || response.status >= 400, `${path} redirects`);
      await response.body?.cancel();
    }
    if (remote.url) return;
    const log = dev.log();
    assert.ok(!log.includes(dev.secret), 'the wrangler dev log holds the secret');
    assert.ok(!log.includes(dev.key), 'the wrangler dev log holds the key');
  });

  test('boots cold, installs bash and coreutils, and runs the first command', async (t) => {
    if (skipped(t)) return;
    const start = performance.now();
    const boot = await json('GET', '/boot');
    const booted = performance.now() - start;
    assert.equal(boot.cold, true);
    assert.deepEqual(boot.mounts, ['workspace /workspace']);
    const first = await exec('echo hi');
    const total = performance.now() - start;
    assert.equal(first.stdout, 'hi\n', JSON.stringify(first));
    t.diagnostic(
      `cold: boot ${Math.round(booted)} ms (installed ${boot.installed}), first exec done at ${Math.round(total)} ms`
    );
    const warm = [];
    for (let i = 0; i < 5; i++) {
      const at = performance.now();
      assert.equal((await exec('true')).exitCode, 0);
      warm.push(performance.now() - at);
    }
    warm.sort((a, b) => a - b);
    t.diagnostic(
      `warm exec of true: median ${Math.round(warm[2])} ms, min ${Math.round(warm[0])} ms`
    );
  });

  test('a file written with workspace.fs is seen by cat, and the reverse', async (t) => {
    if (skipped(t)) return;
    assert.equal((await put('/workspace/both/from-fs.txt', 'from workspace.fs\n')).httpStatus, 200);
    const seen = await exec('cat both/from-fs.txt');
    assert.equal(seen.stdout, 'from workspace.fs\n', JSON.stringify(seen));
    const wrote = await exec(
      'printf "from bash\\n" > both/from-bash.txt && chmod +x both/from-bash.txt'
    );
    assert.equal(wrote.exitCode, 0, wrote.stderr);
    assert.deepEqual(await read('/workspace/both/from-bash.txt'), {
      status: 200,
      text: 'from bash\n',
    });
  });

  test('a coreutils pipeline over files in /workspace', async (t) => {
    if (skipped(t)) return;
    for (const [name, text] of [
      ['a.txt', 'pear\napple\nfig\n'],
      ['b.txt', 'apple\nfig\napple\n'],
      ['c.txt', 'kiwi\napple\n'],
    ]) {
      await put(`/workspace/fruit/${name}`, text);
    }
    const result = await exec(
      'cat fruit/*.txt | tr a-z A-Z | sort | uniq -c | sort -rn > fruit/counts.txt; head -2 fruit/counts.txt | tr -s " " | cut -c2- > fruit/top.txt; wc -l < fruit/top.txt; cat fruit/top.txt'
    );
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout, '2\n4 APPLE\n2 FIG\n');
    assert.equal((await read('/workspace/fruit/top.txt')).text, '4 APPLE\n2 FIG\n');
  });

  test('curl reaches https through the Worker, and jq, linked with pthreads, reads the answer', async (t) => {
    if (skipped(t)) return;
    const result = await exec(
      'curl -sS -o echo.txt -w "%{http_code} %{ssl_verify_result} %{scheme}\\n" https://echo.test/a?b=1; cat echo.txt; jq -Rc "split(\\" \\")" echo.txt; curl -sS http://echo.test/plain'
    );
    assert.equal(result.stderr, '');
    assert.equal(
      result.stdout,
      '200 0 https\nGET https://echo.test/a?b=1\n["GET","https://echo.test/a?b=1"]\nGET http://echo.test/plain\n'
    );
    assert.equal((await read('/workspace/echo.txt')).text, 'GET https://echo.test/a?b=1\n');
  });

  test("after forty timed waits in one run, a call into the object's own namespace still answers", async (t) => {
    if (skipped(t)) return;
    const result = await exec(
      'for i in $(seq 40); do sleep 0.01; done; curl -sS http://echo.test/after-sleeps'
    );
    assert.equal(result.stderr, '');
    assert.equal(result.stdout, 'GET http://echo.test/after-sleeps\n');
  });

  test('a pipeline of eight processes redirected into a file', async (t) => {
    if (skipped(t)) return;
    await put('/workspace/fruit/long.txt', 'pear\napple\nfig\napple\nkiwi\napple\nfig\n');
    const result = await exec(
      'cat fruit/long.txt | tr a-z A-Z | sort | uniq -c | sort -rn | head -2 | tr -s " " | cut -c2- > fruit/long-top.txt; cat fruit/long-top.txt'
    );
    assert.equal(result.stderr, '');
    assert.equal(result.stdout, '3 APPLE\n2 FIG\n');
  });

  test('eight programs of 20 MiB run one after another, more than the Durable Object could hold at once', async (t) => {
    if (skipped(t)) return;
    const size = 20 * 2 ** 20;
    const started = performance.now();
    for (let i = 1; i <= 8; i++) {
      const { head, fill } = messageWasm(`big ${i}\n`, { fill: size });
      const file = `/tmp/big${i}.wasm`;
      const result = await exec(
        `printf '${printfOf(head)}' > ${file} && dd if=/dev/zero bs=65536 iflag=fullblock,count_bytes count=${fill} status=none >> ${file} && chmod +x ${file} && ${file}; echo "status $?"; rm -f ${file}`
      );
      assert.equal(
        result.stdout,
        `big ${i}\nstatus 0\n`,
        `program ${i}: ${JSON.stringify(result)}`
      );
    }
    t.diagnostic(`eight programs of 20 MiB in ${Math.round(performance.now() - started)} ms`);
    const boot = await json('GET', '/boot');
    assert.equal(boot.held, 0, JSON.stringify(boot));
  });

  test('/sys and /dev read the kernel boot time, not 1970, in every process (#1854)', async (t) => {
    if (skipped(t)) return;
    const look = () =>
      exec(
        'sleep 1.2; stat -c \'%Y\' /sys /sys/class /sys/bus /dev; while read -r key value; do if [ "$key" = btime ]; then echo "$value"; fi; done < /proc/stat; date +%s'
      );
    const first = await look();
    const second = await look();
    for (const r of [first, second]) assert.equal(r.stderr, '', JSON.stringify(r));
    const [a, b] = [first, second].map((r) => r.stdout.trim().split('\n'));
    const now = Number(a.pop());
    b.pop();
    const btime = a.at(-1);
    assert.deepEqual(a, [btime, btime, btime, btime, btime]);
    assert.deepEqual(b, a);
    assert.ok(Math.abs(now - Number(btime)) < 86_400, `boot ${btime}, ${now} now`);
  });

  test('streams output before the run exits', async (t) => {
    if (skipped(t)) return;
    const events = await streamed('echo one; sleep 1; echo two >&2; sleep 1; echo three');
    assert.deepEqual(
      events.map((event) => [event.name, event.value ?? event.code]),
      [
        ['stdout', 'one\n'],
        ['stderr', 'two\n'],
        ['stdout', 'three\n'],
        ['exit', 0],
      ]
    );
    const [one, two, three, exit] = events;
    t.diagnostic(
      `arrivals after one: two +${Math.round(two.at - one.at)} ms, three +${Math.round(three.at - one.at)} ms, exit +${Math.round(exit.at - one.at)} ms`
    );
    assert.ok(two.at - one.at > 200, `two came ${Math.round(two.at - one.at)} ms after one`);
    assert.ok(three.at - two.at > 200, `three came ${Math.round(three.at - two.at)} ms after two`);
  });

  test('a guest truncating a just-closed file publishes zero bytes before exit', async (t) => {
    if (!remote.url) return t.skip('hosted staging Workspace control');
    const file = '/workspace/truncate-closed';
    const control = '/workspace/truncate-control';
    assert.equal((await put(file, 'original')).httpStatus, 200);
    const receipt = await observeBeforeExit(
      [
        'printf updated > truncate-closed || exit 21',
        ': > truncate-closed || exit 22',
        'printf closed > truncate-control || exit 23',
      ].join('; '),
      '/workspace/truncate-observed',
      [
        [file, ''],
        [control, 'closed'],
      ]
    );
    const after = await read(file);
    const details = JSON.stringify({ ...receipt, after });
    t.diagnostic(details);
    assert.equal(receipt.events.at(-1)?.code, 0, details);
    assert.deepEqual(
      receipt.observations.map(({ states }) => states.at(-1)),
      [
        { status: 200, text: '', bytes: 0 },
        { status: 200, text: 'closed', bytes: 6 },
      ],
      details
    );
    assert.deepEqual(after, { status: 200, text: '' }, details);
  });

  test('a guest reader remains open while the closed writer publishes its bytes', async (t) => {
    if (!remote.url) return t.skip('hosted staging Workspace control');
    const file = '/workspace/read-open';
    const receipt = await observeBeforeExit(
      [
        'exec 3> read-open || exit 31',
        'printf before >&3 || exit 32',
        'exec 4< read-open || exit 33',
        'printf after >&3 || exit 34',
        'exec 3>&- || exit 35',
        ': <&4 || exit 36',
      ].join('; '),
      '/workspace/read-observed',
      [[file, 'beforeafter']]
    );
    const after = await read(file);
    const details = JSON.stringify({ ...receipt, after });
    t.diagnostic(details);
    assert.equal(receipt.events.at(-1)?.code, 0, details);
    assert.deepEqual(
      receipt.observations[0]?.states.at(-1),
      { status: 200, text: 'beforeafter', bytes: 11 },
      details
    );
    assert.deepEqual(after, { status: 200, text: 'beforeafter' }, details);
  });

  test('sleep 1 lasts a second on the kernel clock', async (t) => {
    if (skipped(t)) return;
    const result = await exec('for i in 1 2 3 4; do date +%s%3N; [ $i = 4 ] || sleep 1; done');
    assert.equal(result.exitCode, 0, result.stderr);
    const stamps = result.stdout.trim().split('\n').map(Number);
    const gaps = stamps.slice(1).map((at, i) => at - (stamps[i] ?? 0));
    t.diagnostic(`gaps between dates: ${gaps.join(', ')} ms`);
    assert.equal(gaps.length, 3);
    for (const gap of gaps) assert.ok(gap >= 1000, `a sleep of ${gap} ms`);
  });

  test('killExec ends a sleep 100', async (t) => {
    if (skipped(t)) return;
    const id = `kill-${crypto.randomUUID()}`;
    const start = performance.now();
    let killed;
    const events = await streamed('echo started; sleep 100', { id }, async (event) => {
      if (event.name === 'stdout' && !killed) {
        killed = await json('POST', '/kill', JSON.stringify({ id }));
      }
    });
    assert.equal(killed?.killed, id, JSON.stringify(killed));
    assert.deepEqual(events.at(-1).name, 'exit');
    assert.equal(events.at(-1).code, 143);
    assert.ok(performance.now() - start < 30_000);
    const timed = await exec('sleep 100', { timeoutMs: 1000 });
    assert.equal(timed.status, 'cancelled');
    assert.equal(timed.exitCode, 143);
  });

  test('reconnects after the Workspace closes, and when it is replaced unclosed', async (t) => {
    if (skipped(t)) return;
    await put('/workspace/reconnect.txt', 'still here\n');
    const closed = await json('POST', '/reopen');
    assert.equal(closed.closed, true);
    assert.equal((await exec('cat reconnect.txt')).stdout, 'still here\n');
    const replaced = await json('POST', '/reopen', undefined);
    assert.equal(replaced.httpStatus, 200);
    const unclosed = await json('POST', '/reopen?close=false');
    assert.equal(unclosed.closed, false);
    const after = await exec('cat reconnect.txt');
    assert.equal(after.stdout, 'still here\n', JSON.stringify(after));
    assert.deepEqual((await json('GET', '/boot')).mounts, ['workspace /workspace']);
  });

  test('reads and writes 100 files in /workspace', async (t) => {
    if (skipped(t)) return;
    const start = performance.now();
    const result = await exec(
      'mkdir -p many && for i in $(seq 1 100); do echo "line $i" > many/f$i.txt; done; n=0; for f in many/*.txt; do read l < "$f"; n=$((n+1)); done; echo $n; cat many/*.txt | wc -l'
    );
    const took = performance.now() - start;
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout, '100\n100\n');
    assert.equal((await read('/workspace/many/f42.txt')).text, 'line 42\n');
    t.diagnostic(`100 files written and read in one script: ${Math.round(took)} ms`);
  });

  test('a restart of the Durable Object keeps the files', async (t) => {
    if (skipped(t)) return;
    await put('/workspace/kept/by-fs.txt', 'kept by fs\n');
    assert.equal((await exec('echo kept by bash > kept/by-bash.txt')).exitCode, 0);
    await call('POST', '/abort').catch(() => undefined);
    const start = performance.now();
    const boot = await json('GET', '/boot');
    assert.equal(boot.cold, true, JSON.stringify(boot));
    assert.equal(boot.installed, 0);
    const seen = await exec('cat kept/by-fs.txt kept/by-bash.txt');
    t.diagnostic(
      `cold on the persisted root after abort: ${Math.round(performance.now() - start)} ms`
    );
    assert.equal(seen.stdout, 'kept by fs\nkept by bash\n', JSON.stringify(seen));
    await restartedDev();
    if (skipLocally(t, dev.skip)) return;
    assert.equal((await read('/workspace/kept/by-bash.txt')).text, 'kept by bash\n');
    assert.equal((await exec('cat kept/by-fs.txt')).stdout, 'kept by fs\n');
  });
});
