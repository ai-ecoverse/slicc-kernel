import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attachKernel, createNodeKernel } from '../../dist/node.js';
import { HOSTS, install, program } from './packages.mjs';

const JS = `export default async (ctx) => {
  await ctx.write(1, ctx.cwd + ' ' + new TextDecoder().decode(await ctx.fs.readFile('a')));
}`;
const PYTHON = "import os; print(os.getcwd(), open('a').read(), end='')";

async function booted(t, { options, js }) {
  const kernel = await createNodeKernel({ users: 'enforce', ...options });
  t.after(() => kernel.terminate());
  await install(kernel, 'wasm-bash', 'wasm-coreutils', 'wasix-python');
  if (js) await program(kernel, 'jslook', JS);
  await kernel.users.add({ name: 'cone' });
  const sh = async (script, more) => {
    const r = await kernel.run(['bash', '-c', script], { cwd: '/', ...more });
    return `${r.stdout}${r.stderr}[${r.status}]`;
  };
  return { kernel, sh };
}

const MOVES = [
  ['/old', '/new'],
  ['/old', '/q/new'],
  ['/q/old', '/new'],
  ['/q/old', '/q/new'],
  ['/home/old', '/srv/new'],
  ['/tmp/old', '/new'],
];

for (const host of HOSTS) {
  const title = { timeout: 120_000, skip: host.skip };

  for (const moves of [MOVES.slice(0, 3), MOVES.slice(3)])
    test(
      `a shell stays in its folder when that is moved: ${moves.map((m) => m.join(' to ')).join(', ')} (${host.name}, #3221)`,
      title,
      async (t) => {
        const { sh } = await booted(t, host);
        await sh('mkdir -p /q /srv');
        for (const [from, to] of moves) {
          const start = `mkdir ${from} ${from}/in && echo a > ${from}/a && cd ${from} && exec 5<> a`;
          const use = `/bin/pwd; cat a; ls; echo new > made; printf more >> a; mkdir d; cat <&5; echo; ls ${to}`;
          const used = `${to}\na\na\nin\na\nmore\na\nd\nin\nmade\n`;
          const clean = `rm -rf ${from} ${to}`;
          const moved = `${from} ${to}`;
          assert.equal(
            await sh(`${start}; mv ${from} ${to}; ${use}; ${clean}`),
            `${used}[0]`,
            moved
          );
          assert.equal(
            await sh(
              `${start}; mv ${from} ${to}; mkdir ${from}; echo wrong > ${from}/a; ${use}; ls ${from}; ${clean}`
            ),
            `${used}a\n[0]`,
            moved
          );
          assert.equal(
            await sh(
              `${start}; cd in; mv ${from} ${to}; /bin/pwd; cat ../a; echo x > y; ls ${to}/in; ${clean}`
            ),
            `${to}/in\na\ny\n[0]`,
            moved
          );
        }
        assert.equal(
          await sh('ls -d /old /new /q/* /srv/* /home/old /tmp/old 2> /dev/null'),
          '[2]'
        );
      }
    );

  test(
    `a running shell and its children follow a folder that somebody else moves in / (${host.name}, #3221)`,
    title,
    async (t) => {
      const { kernel, sh } = await booted(t, host);
      await sh('mkdir -p /q /old/in && echo a > /old/a && mkfifo /q/in');
      const look = [
        '/bin/pwd; cat a; ls /old 2>&1',
        `python3 -c "${PYTHON}"`,
        ...(host.js ? ['jslook'] : []),
        'echo b >&5; echo made > made; cd in; /bin/pwd; cd ..; /bin/pwd',
      ].join('\n');
      const client = await attachKernel(await kernel.connect());
      t.after(() => client.close());
      const movers = [
        (from, to) => client.fs.rename(from, to),
        (from, to) => kernel.run(['mv', from, to], { cwd: '/' }),
      ];
      for (const [i, move] of movers.entries()) {
        const ready = Promise.withResolvers();
        const shell = kernel.run(
          [
            'bash',
            '-c',
            `cd /old; exec 5>> a; ls > /dev/null; echo ready; read x < /q/in; ${look}`,
          ],
          { cwd: '/', onStdout: ready.resolve }
        );
        await ready.promise;
        await move('/old', `/new${i}`);
        await sh('echo go > /q/in');
        const r = await shell;
        const at = `/new${i}`;
        const a = `a\n${'b\n'.repeat(i)}`;
        assert.equal(r.stderr, '', String(i));
        assert.equal(
          r.stdout.replace('ready\n', ''),
          [
            `${at}\n${a}ls: cannot access '/old': No such file or directory\n`,
            `${at} ${a}`,
            host.js ? `${at} ${a}` : '',
            `${at}/in\n${at}\n`,
          ].join(''),
          String(i)
        );
        assert.equal(
          await sh(`cat ${at}/a; ls ${at}; mv ${at} /old; rm /old/made`),
          `${a}b\na\nin\nmade\n[0]`
        );
      }
    }
  );

  test(
    `a moved folder gives its shell no more than the new place allows (${host.name}, #3221)`,
    title,
    async (t) => {
      const { sh, kernel } = await booted(t, host);
      await sh(`mkdir -m 755 /old && echo a > /old/a
      mkdir -m 700 /shut && echo secret > /shut/s && mkfifo -m 666 /tmp/go`);
      const ready = Promise.withResolvers();
      const shell = kernel.run(
        [
          'bash',
          '-c',
          'cd /old; echo ready; read x < /tmp/go; cat a; ls ..; cat ../s; echo x > y; cat /shut/old/a',
        ],
        { cwd: '/', user: 'cone', onStdout: ready.resolve }
      );
      await ready.promise;
      assert.equal(await sh('mv /old /shut/old && echo > /tmp/go'), '[0]');
      const r = await shell;
      assert.equal(r.stdout, 'ready\n');
      assert.match(r.stderr, /cat: \.\.\/s: Permission denied\n/);
      assert.equal(await sh('ls -A /shut/old'), 'a\n[0]');
    }
  );
}
