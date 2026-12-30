import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { HOSTS } from './packages.mjs';

const GROUP = (n) =>
  `for i in $(seq ${n}); do python3 /s/sleeps.py 1 & done; for p in $(jobs -p); do wait $p || echo failed; done`;

const LADDER = 3;
const entry = new URL('little-room-async.mjs', import.meta.url).href;
const hook = new URL('little-room.mjs', import.meta.url).href;
const programs = fileURLToPath(new URL('little-room-programs.mjs', import.meta.url));

const kills = fileURLToPath(new URL('little-room-kills.mjs', import.meta.url));

async function killedInWait(options, how, kill) {
  const patient = { wasmMemories: { idleMs: 300_000 }, asyncProcess: { entry }, ...options };
  const args = ['--import', hook, kills, JSON.stringify([patient, how, kill])];
  const { stdout } = await promisify(execFile)(process.execPath, args, {
    env: { ...process.env, ROOM_GIB: '1.2' },
    timeout: 40_000,
    killSignal: 'SIGKILL',
  });
  return JSON.parse(stdout);
}

async function inRoom(gib, options, argv, env = {}) {
  const room = { wasmMemories: { idleMs: 20_000 }, asyncProcess: { entry }, ...options };
  const asked = JSON.stringify([room, env, ...argv]);
  const args = ['--import', hook, programs, asked];
  const { stdout } = await promisify(execFile)(process.execPath, args, {
    env: { ...process.env, ROOM_GIB: String(gib) },
    timeout: 60_000,
    killSignal: 'SIGKILL',
  });
  return JSON.parse(stdout);
}

for (const { name, options, skip } of HOSTS) {
  const row = (what, body) => test(`${what} (${name}, #3179)`, { timeout: 170_000, skip }, body);

  row('programs with a large memory start with a smaller one, or wait for room', async () => {
    for (const gib of [9, 1.5]) {
      const { lines, messages, dead } = await inRoom(gib, options, ['bash', '-c', GROUP(5)]);
      assert.equal(dead, '0', 'no start that was refused stays behind');
      assert.deepEqual([lines, messages], [Array(5).fill('ok'), ''], `${gib} GiB`);
    }
  });

  row('a program does not wait for its own parent, and the kernel says why it failed', async () => {
    const argv = ['python3', '/s/spawns.py', 'python3', '/s/sleeps.py', '0'];
    const { lines, messages } = await inRoom(1.5, options, argv);
    assert.deepEqual(lines, ['Resource temporarily unavailable']);
    assert.match(messages, /\] kernel: no room for the memory of another program/);
  });

  row(
    'two programs that each start another don’t wait for each other: one gets EAGAIN',
    async () => {
      const pair = 'python3 /s/pair.py a b & python3 /s/pair.py b a & wait';
      const patient = { ...options, wasmMemories: { idleMs: 300_000 } };
      const { lines } = await inRoom(3, patient, ['bash', '-c', pair]);
      assert.deepEqual(lines.sort(), ['0', 'Resource temporarily unavailable']);
    }
  );

  for (const [how, what] of [
    ['exec', 'an exec'],
    ['spawn', 'its child'],
  ])
    row(
      `a program that is killed while ${what} waits for room takes that start with it`,
      async () => {
        for (const [kill, status] of [
          ['KILL', 137],
          ['TERM', 143],
          ['group', 137],
          ['interrupt', 130],
        ])
          assert.deepEqual(
            [kill, ...(await killedInWait(options, how, kill))],
            [kill, status, 0, 0, 0, '1', LADDER]
          );
      }
    );

  row('a forked child waits for room too, and gets its parent’s memory', async () => {
    const env = { PYTHON_FORK: 'true' };
    const { lines } = await inRoom(3, options, ['python3', '-W', 'ignore', '/s/forks.py'], env);
    assert.deepEqual(lines, ['[0, 0, 0]']);
  });

  row('a WASIX program starts another one while many run', async () => {
    const many = { ...options, wasmMemories: { ceiling: 8 } };
    const argv = ['python3', '/s/spawns.py', 'bash', '-c', 'exit 5'];
    assert.deepEqual((await inRoom(100, many, argv)).lines, ['5']);
  });
}
