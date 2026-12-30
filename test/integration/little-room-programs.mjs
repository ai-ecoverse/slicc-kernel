import { createNodeKernel } from '../../dist/node.js';
import { install } from './packages.mjs';

const PACKAGES = ['wasm-bash', 'wasm-coreutils', 'wasix-python'];
const PYTHON = `import sys, time
time.sleep(float(sys.argv[1]))
print('ok')
`;
const SPAWNS = `import subprocess, sys
try: print(subprocess.run(sys.argv[1:]).returncode)
except OSError as e: print(e.strerror)
`;
const DEAD =
  'n=0; for f in /proc/[0-9]*/stat; do read -r l < $f; case "$l" in *") Z "*) n=$((n+1));; esac; done; echo $n';
const PAIR = `import os, subprocess, sys, time
me, other = sys.argv[1:]
open('/tmp/' + me, 'w').close()
while not os.path.exists('/tmp/' + other): time.sleep(0.02)
try: print(subprocess.run(['python3', '-c', '1']).returncode)
except OSError as e: print(e.strerror)
`;
const FORKS = `import os, time
for i in range(3):
    if os.fork() == 0:
        time.sleep(0.3)
        os._exit(0)
print([os.wait()[1] for i in range(3)])
`;
const [options, env, ...argv] = JSON.parse(process.argv[2]);
const kernel = await createNodeKernel(options);
await install(kernel, ...PACKAGES);
for (const [name, text] of Object.entries({
  sleeps: PYTHON,
  spawns: SPAWNS,
  forks: FORKS,
  pair: PAIR,
}))
  await kernel.writeFile(`/s/${name}.py`, text);
const { stdout, stderr } = await kernel.run(argv, { env });
const left = await kernel.run(['bash', '-c', DEAD]);
const messages = await kernel.run(['cat', '/proc/sys/kernel/slicc_messages']);
const said = {
  lines: stdout.trim().split('\n'),
  stderr,
  messages: messages.stdout,
  dead: left.stdout.trim(),
};
process.stdout.write(JSON.stringify(said), () => process.exit(0));
