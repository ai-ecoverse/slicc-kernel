import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { attachKernel, createNodeKernel } from '../../dist/node.js';

const JSPI = typeof WebAssembly.Suspending === 'function';
const GLUE = ["with the program's own glue", {}];
const KERNEL = [
  ["with emscripten: 'kernel'", { emscripten: 'kernel' }],
  ['on the async (JSPI) host', { emscripten: 'kernel', blocking: 'async' }],
];
const MODES = [GLUE, ...KERNEL];
const PROGRAMS = ['absname', 'absname-wasix'];
const FIXTURES = new URL('fixtures/', import.meta.url);
const MODULES = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);

const options = (given) => ({
  timeout: 180_000,
  skip: given.blocking && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false,
});

async function install(kernel, base, at) {
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(`${at}/${relative(fileURLToPath(base), file)}`, await readFile(file));
  }
}

async function boot(t, given) {
  const kernel = await createNodeKernel({ users: 'enforce', ...given });
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils'])
    await install(kernel, new URL(`${name}/`, MODULES), `/node_modules/@ai-ecoverse/${name}`);
  await install(kernel, new URL('absname/wasix/', FIXTURES), '/node_modules/absname-wasix');
  await install(kernel, new URL('absname/', FIXTURES), '/node_modules/absname');
  await install(kernel, new URL('emhost/', FIXTURES), '/node_modules/emhost');
  await kernel.users.add({ name: 'worker' });
  const as = async (how) => {
    const client = await attachKernel(await kernel.connect({ user: 'worker', ...how }));
    t.after(() => client.close());
    return (script) => client.run(['bash', '-c', script], { cwd: '/tmp' });
  };
  const run = await as({});
  await run('mkdir here there');
  let logs = 0;
  const serve = async (command) => {
    const log = `/tmp/log${logs++}`;
    const done = run(`cd here; ${command} > ${log}; r=$?; cat ${log}; exit $r`);
    const wait = `for i in {1..200}; do [[ $(<${log}) == *listening* ]] && exit; sleep 0.05; done; exit 1`;
    const up = await run(`until [ -e ${log} ]; do sleep 0.05; done; ${wait}`);
    assert.equal(up.status, 0, `${command} never listened`);
    return { done };
  };
  return { as, run, serve };
}

const hex = (text) => Buffer.from(text).toString('hex');
const NAMES = {
  plain: hex('\0abs'),
  'NULs inside and at the end': hex('\0a\0b\0\0'),
  'the NUL alone': '00',
  'not ASCII': hex('\0ü€'),
  'not UTF-8': '0063e9c0aeff',
  'not UTF-8 and as long as can be': `00${'e9'.repeat(107)}`,
  'the longest': hex(`\0${'n'.repeat(107)}`),
};
const LOCAL = hex('\0client');
const [ENOENT, EADDRINUSE, ECONNREFUSED, EINVAL, EPERM] = [44, 3, 14, 28, 63];

for (const [where, given] of MODES)
  test(
    `an abstract Unix name reaches the kernel and comes back whole ${where}, between Emscripten and WASIX programs in different directories, and leaves no file (#2996)`,
    options(given),
    async (t) => {
      const { run, serve } = await boot(t, given);
      for (const server of PROGRAMS)
        for (const client of PROGRAMS)
          for (const [what, name] of server === client
            ? Object.entries(NAMES)
            : [['', NAMES.plain]]) {
            const label = `${client} to ${server} ${what}`;
            const from = client === server ? LOCAL : '';
            const { done } = await serve(`${server} serve ${name}`);
            const dialled = await run(`cd there; ${client} dial ${name} ${from}`);
            const got = await done;
            assert.equal(dialled.stdout, `local ${from}\npeer ${name}\nread hello\n`, label);
            assert.equal(
              got.stdout,
              `listening ${name}\naccepted ${from}\nlocal ${name}\npeer ${from}\n`,
              label
            );
          }
      assert.equal((await run('ls -A here there')).stdout, 'here:\n\nthere:\n');
    }
  );

const FILE = hex('f');
const AT = hex('@abs');
const RAW = [
  [`${NAMES.plain} 0`, `bind errno ${EINVAL}`],
  [`00 0`, `bind errno ${EINVAL}`],
  [`${AT} 0`, `bound ${hex('/tmp/here/@abs')}`],
  [`${FILE} 0`, `bound ${hex('/tmp/here/f')}`],
];
const WITH_LENGTH = [
  [`${hex('g')} 5`, `bound ${hex('/tmp/here/g')}`],
  [`${NAMES.plain} 3`, `bound ${hex('\0ab')}`],
  [`${NAMES.plain} 109`, `bind errno ${EINVAL}`],
  ['0061ff 3', 'bound 0061ff'],
];

const RAW_TESTS = [
  ['without a length a name is what it was before, a file or nothing', RAW, ['@abs', 'f'], MODES],
  [
    'the length counts only for a leading NUL, and a bad length is refused',
    WITH_LENGTH,
    ['g'],
    KERNEL,
  ],
];

for (const [what, rows, files, modes] of RAW_TESTS)
  for (const [where, given] of modes)
    test(`${what} ${where} (#2996)`, options(given), async (t) => {
      const { run } = await boot(t, given);
      for (const program of PROGRAMS) {
        const calls = rows.map(([args]) => `${program} raw ${args}`).join('; ');
        const got = await run(`cd here; ${calls}; ls -A; rm -f * @abs`);
        assert.deepEqual(
          got.stdout.trimEnd().split('\n'),
          [...rows.map(([, line]) => line), ...files],
          program + got.stderr
        );
      }
      if (rows === WITH_LENGTH)
        assert.equal((await run(`absname raw ${NAMES.plain} -1`)).stdout, `bind errno ${EINVAL}\n`);
    });

for (const [where, given] of MODES)
  test(
    `two names that differ only in a NUL at the end are two sockets, a name can be bound once, and it is free after the program ends ${where} (#2996)`,
    options(given),
    async (t) => {
      const { run, serve } = await boot(t, given);
      for (const [server, client] of [PROGRAMS, PROGRAMS.toReversed()]) {
        const { done } = await serve(`${server} serve ${NAMES.plain}`);
        const { stdout } = await run(
          `${client} dial ${NAMES.plain}00; ${client} dial ${AT}; ${client} serve ${NAMES.plain}; ${client} dial ${NAMES.plain}; ${client} dial ${NAMES.plain}`
        );
        assert.equal(
          stdout,
          `connect errno ${ECONNREFUSED}\nconnect errno ${ENOENT}\nbind errno ${EADDRINUSE}\nlocal \npeer ${NAMES.plain}\nread hello\nconnect errno ${ECONNREFUSED}\n`
        );
        assert.equal((await done).status, 0);
      }
    }
  );

for (const [where, given] of MODES)
  test(
    `a WASIX datagram socket has an abstract name too, and the receiver sees the sender's ${where} (#2996)`,
    options(given),
    async (t) => {
      const { run, serve } = await boot(t, given);
      const { done } = await serve(`absname-wasix receive ${NAMES['NULs inside and at the end']}`);
      const sent = await run(
        `absname-wasix send ${NAMES['NULs inside and at the end']} ${NAMES['the longest']}`
      );
      assert.equal(sent.stdout, 'sent\n', sent.stderr);
      assert.equal((await done).stdout, `listening\nfrom ${NAMES['the longest']}\n`);
    }
  );

for (const [where, given] of KERNEL)
  test(
    `connect(2) of a program built with plain Emscripten reaches the same abstract names ${where} (#2996)`,
    options(given),
    async (t) => {
      const { run, serve } = await boot(t, given);
      for (const server of PROGRAMS) {
        const { done } = await serve(`${server} serve ${NAMES.plain}`);
        const talked = await run('emhost talk abstract abs');
        assert.equal(talked.stdout, 'sent 6\nread hello\n\n', talked.stderr);
        assert.equal((await done).status, 0);
      }
    }
  );

for (const [where, given] of MODES)
  test(
    `with network: false an abstract name is refused, and a list of folders neither hides nor blocks it ${where} (#2996)`,
    options(given),
    async (t) => {
      const { as, serve } = await boot(t, given);
      const offline = await as({ network: false });
      const listed = await as({ folders: ['/tmp/there', '/node_modules', '/usr', '/bin'] });
      for (const program of PROGRAMS) {
        const { done } = await serve(`${program} serve ${NAMES.plain}`);
        const cut = await offline(
          `${program} dial ${NAMES.plain}; ${program} serve ${hex('\0other')}; ${program} dial ${hex('\0none')}`
        );
        assert.equal(
          cut.stdout,
          `connect errno ${EPERM}\nbind errno ${EPERM}\nconnect errno ${EPERM}\n`
        );
        const reached = await listed(`cd /tmp/there; ${program} dial ${NAMES.plain}; ls -A`);
        assert.equal(reached.stdout, `local \npeer ${NAMES.plain}\nread hello\n`, reached.stderr);
        assert.equal((await done).status, 0);
      }
    }
  );
