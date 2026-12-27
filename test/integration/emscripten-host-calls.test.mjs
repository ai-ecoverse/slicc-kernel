import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { attachKernel, createNodeKernel } from '../../dist/node.js';

const JSPI = typeof WebAssembly.Suspending === 'function';
const MODES = [
  ['the kernel runs itself', { emscripten: 'kernel' }],
  ['on the async (JSPI) host', { emscripten: 'kernel', blocking: 'async' }],
];
const GLUE = ["with its own glue, Node's default", {}];
const FIXTURES = new URL('fixtures/', import.meta.url);
const MODULES = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);
const PROGRAMS = ['/node_modules', '/usr', '/bin'];

const options = (kernel) => ({
  timeout: 180_000,
  skip: kernel.blocking && !JSPI ? 'this Node has no WebAssembly.Suspending (JSPI)' : false,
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
  for (const name of ['emhost', 'mounttest', 'socktest'])
    await install(kernel, new URL(`${name}/`, FIXTURES), `/node_modules/${name}`);
  await kernel.users.add({ name: 'worker' });
  const as = async (how) => {
    const client = await attachKernel(await kernel.connect(how));
    t.after(() => client.close());
    return (script, more = {}) => client.run(['bash', '-c', script], { cwd: '/tmp', ...more });
  };
  return { kernel, as };
}

const [OK, ENOENT, EBUSY, EINVAL, ENODEV, ENOTDIR, EPERM] = [0, 44, 10, 28, 43, 54, 63];
const ENAMETOOLONG = 37;
const mount = (target, { type = 'tmpfs', flags = 0, data = "''", source = 'none' } = {}) =>
  `mount ${source} ${target} ${type} ${flags} ${data}`;

const AS_WORKER = [
  [mount('own'), OK],
  [mount('own/../rel'), OK],
  ['umount rel 0', OK],
  ['umount own 4', EINVAL],
  ['umount own 0', OK],
  ['umount own 0', EPERM],
  [mount('/tmp/w/link', { data: 'maxfile=1M' }), OK],
  ['umount /tmp/w/own 0', OK],
  [mount('/tmp/theirs'), EPERM],
  ['umount /tmp/roots 0', EPERM],
  ['umount /dev/shm 0', EBUSY],
  [mount('/'), EBUSY],
  [mount('/proc'), EBUSY],
  [mount('missing'), EPERM],
  [mount("''"), ENOENT],
  [mount('file'), ENOTDIR],
  [mount('own', { type: 'nosuch' }), ENODEV],
  [mount('own', { type: "''" }), EINVAL],
  [mount('own', { flags: 4096 }), EINVAL],
  [mount('own', { flags: 32 }), EINVAL],
  [mount('own', { data: '=x' }), EINVAL],
];

const CODE = { emhost: /^(\d+)$/, mounttest: /\((\d+)\)$/ };

async function codes(run, program, calls) {
  const { stdout } = await run(
    `cd /tmp/w; ${calls.map((call) => `echo ":$(${program} ${call} 2>&1)"`).join('; ')}`
  );
  const lines = stdout.trimEnd().split('\n');
  return lines.map((line) => Number((CODE[program].exec(line.slice(1)) ?? [0, 0])[1]));
}

for (const [where, given] of [GLUE, ...MODES])
  test(
    `mount(2) and umount2(2) of an Emscripten program ${where} do and refuse what a WASI program's do (#2844)`,
    options(given),
    async (t) => {
      let allow = true;
      const asked = [];
      const { kernel, as } = await boot(t, {
        ...given,
        processMounts: (req) => {
          asked.push(req);
          return allow;
        },
      });
      const root = await as({ user: 'root' });
      const worker = await as({ user: 'worker', tag: 'job' });
      const made = await worker('mkdir -p w/own w/rel; ln -s own w/link; echo x > w/file');
      assert.equal(made.status, 0, made.stderr);
      await root('mkdir theirs roots; emhost mount none /tmp/roots tmpfs 0 ""');
      const before = await kernel.mounts();
      assert.equal(before.length, 1);
      asked.splice(0);
      const calls = AS_WORKER.map(([call]) => call);
      const requests = [];
      for (const program of ['mounttest', 'emhost']) {
        const got = await codes(worker, program, calls);
        assert.deepEqual(
          calls.map((call, i) => [call, got[i]]),
          AS_WORKER,
          program
        );
        requests.push(
          asked.splice(0).map(({ caller: { pid, ppid, ...caller }, pid: own, ...req }) => {
            assert.equal(own, pid);
            assert.deepEqual([caller.user, caller.tag], ['worker', 'job']);
            return { ...req, caller };
          })
        );
      }
      assert.deepEqual(requests[1], requests[0]);
      assert.deepEqual(await kernel.mounts(), before);

      const each = async (run, calls) => {
        const [wasi, em] = [
          await codes(run, 'mounttest', calls),
          await codes(run, 'emhost', calls),
        ];
        assert.deepEqual(em, wasi);
        return em;
      };
      const both = [mount('/tmp/w/own'), 'umount /tmp/roots 0'];
      allow = false;
      assert.deepEqual(await each(worker, both), [EPERM, EPERM]);
      assert.deepEqual(await each(root, both), [EPERM, EPERM]);
      allow = true;
      asked.splice(0);
      for (const limit of [{ network: false }, { folders: ['/tmp', ...PROGRAMS] }]) {
        const limited = await as({ user: 'worker', ...limit });
        assert.deepEqual(await each(limited, both), [EPERM, EPERM], JSON.stringify(limit));
      }
      assert.deepEqual(await kernel.mounts(), before);

      const read = await root(
        `cd w; emhost mount none own tmpfs 1 ''; echo x > own/f; emhost umount own 2; emhost nullmount`
      );
      assert.match(read.stderr, /own\/f: Read-only file system/);
      assert.equal(read.stdout, `0\n0\n${EINVAL} ${ENOENT}\n`);
    }
  );

for (const [where, given] of MODES)
  test(
    `a mount point of an Emscripten program ${where} is a path as elsewhere: not too long, no invalid UTF-8, and not in a removed working directory (#2844)`,
    options(given),
    async (t) => {
      const { kernel, as } = await boot(t, given);
      const root = await as({ user: 'root' });
      const long = `$(printf '%04100d' 0)`;
      const { stdout } = await root(`
      emhost mount none ${long} tmpfs 0 ''
      emhost badmount
      mkdir gone; cd gone; rmdir ../gone; mkdir ../gone
      emhost mount none . tmpfs 0 ''`);
      assert.equal(stdout, `${ENAMETOOLONG}\n25\n${ENOENT}\n`);
      assert.deepEqual(await kernel.mounts(), []);
    }
  );

for (const [where, given] of MODES)
  test(
    `fstatfs(2) of an Emscripten program ${where} gives the numbers statfs(2) gives for that file (#2844)`,
    options(given),
    async (t) => {
      const { as } = await boot(t, given);
      const run = await as({ user: 'worker' });
      const at = 'mkdir -p /tmp/m && emhost mount none /tmp/m tmpfs 0 maxfile=1M >&2';
      assert.equal((await run(at)).status, 0);
      await run('mkdir m/d; echo x > m/f; echo x > m/gone; echo x > own; ln -s m/f link');
      const usage = async (path, then = 'keep') => {
        const r = await run(`emhost usage ${path} ${then}`);
        assert.equal(r.status, 0, path + r.stdout + r.stderr);
        return r.stdout.trimEnd().split('\n');
      };
      const inside = [];
      for (const [path, then] of [['m'], ['m/d'], ['m/f'], ['link'], ['m/gone', 'unlink']]) {
        const [named, open] = await usage(path, then);
        assert.equal(open.replace('fd', 'path'), named, path);
        inside.push(named);
      }
      assert.equal(new Set(inside).size, 1);
      for (const path of ['.', 'own', '/dev/null', '/proc/version']) {
        const [named, open] = await usage(path);
        assert.equal(open.replace('fd', 'path'), named, path);
        assert.notEqual(named, inside[0]);
      }
      const [named, refused, open] = await usage('m/f', 'private');
      assert.deepEqual([refused, open.replace('fd', 'path')], ['path errno 2', named]);
      assert.equal((await run('emhost fdusage 77')).stdout, 'fd errno 8\n');
      assert.match((await run('echo x | emhost fdusage 0')).stdout, /^fd 4096 /);
    }
  );

for (const [where, given] of MODES)
  test(
    `system(3) of an Emscripten program ${where} runs an ordinary child and returns its wait status (#2844)`,
    options(given),
    async (t) => {
      const asked = [];
      const { kernel, as } = await boot(t, {
        ...given,
        processMounts: ({ caller }) => {
          asked.push(caller);
          return false;
        },
      });
      const run = await as({ user: 'worker', tag: 'job' });
      const said = async (script) => {
        const r = await run(script);
        return r.stdout + r.stderr;
      };
      assert.equal(await said('emhost shell'), '1\n');
      assert.equal(await said("emhost system 'exit 3'"), 'status 300\n');
      assert.equal(await said("emhost system 'kill -9 $$'"), 'status 9\n');
      assert.equal(await said("emhost system ''"), 'status 0\n');
      assert.match(
        await said('emhost system nosuch'),
        /^status 7f00\nsh: .*nosuch: command not found/
      );
      assert.equal(
        await said("echo in | emhost system 'cat; echo err >&2' 2>&1"),
        'in\nerr\nstatus 0\n'
      );
      assert.equal(
        await said("cd /usr; A=1 B=2 emhost system 'echo $0 ${A-unset} $B $C $PWD' -A C=5"),
        'sh unset 2 5 /usr\nstatus 0\n'
      );
      const [pid, parent] = (await said("echo $$; exec emhost system 'echo $PPID'")).split('\n');
      assert.equal(parent, pid);
      assert.equal(
        await said("ulimit -n 47; umask 027; emhost system 'id -un; ulimit -n; umask'"),
        'worker\n47\n0027\nstatus 0\n'
      );
      await run("mkdir -p at; emhost system 'emhost mount none /tmp/at tmpfs 0 x'");
      assert.deepEqual(
        asked.map(({ user, tag }) => [user, tag]),
        [['worker', 'job']]
      );

      await kernel.writeFile('/srv/secret', 'secret');
      const listed = await as({ user: 'root', folders: ['/tmp', ...PROGRAMS] });
      const hidden = await listed("emhost system 'cat /srv/secret'");
      assert.equal(hidden.stdout, 'status 100\n');
      assert.match(hidden.stderr, /No such file or directory/);
      const bare = await attachKernel(
        await kernel.connect({ user: 'root', folders: ['/tmp', '/node_modules/emhost'] })
      );
      t.after(() => bare.close());
      for (const [argv, stdout] of [
        [['shell'], '0\n'],
        [['system', 'true'], `errno ${ENOENT}\n`],
      ]) {
        const r = await bare.run(['/node_modules/emhost/bin/emhost', ...argv], { cwd: '/tmp' });
        assert.equal(r.stdout, stdout, r.stderr);
      }
    }
  );

const ERRORS = `inet6 5
dgram 66
badf 8
notsock 57
sendmsg notsock 57
family 5
short 28
unconnected 53
oob 138
negative count 28
control 138
`;

for (const [where, given] of MODES)
  test(
    `socket(2), connect(2) and sendmsg(2) of an Emscripten program ${where} use the kernel's sockets and its network policy (#2844)`,
    options(given),
    async (t) => {
      const { as } = await boot(t, given);
      const run = await as({ user: 'worker' });
      const answered = 'sent 6\nread HELLO\n\n';
      const { stdout, stderr } = await run(`
        socktest unixserver /tmp/s.sock 1 > unix.log & socktest server 7070 1 > inet.log &
        until [[ $(<unix.log) == *listening* && $(<inet.log) == *listening* ]]; do sleep 0.05; done
        emhost talk unix s.sock
        emhost talk inet 127.0.0.1 7070
        wait
        emhost talk unix /var/run/nscd/socket
        emhost talk abstract nobody
        emhost talk inet 127.0.0.1 9
        emhost socketerrors`);
      const refused = [ENOENT, 14, 14].map((code) => `connect errno ${code}\n`).join('');
      assert.equal(stdout, answered + answered + refused + ERRORS, stderr);

      const offline = await as({ user: 'worker', network: false });
      const server = run('socktest server 7071 1 > up.log');
      await run('until [[ $(<up.log) == *listening* ]]; do sleep 0.05; done');
      const cut = await offline(
        'emhost talk unix /tmp/s.sock; emhost talk abstract x; emhost talk inet 127.0.0.1 7071'
      );
      assert.equal(
        cut.stdout,
        'connect errno 63\nconnect errno 63\nconnect errno 40\n',
        cut.stderr
      );
      assert.equal((await run('emhost talk inet 127.0.0.1 7071')).stdout, answered);
      await server;
    }
  );
