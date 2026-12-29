import { spawn } from 'node:child_process';
import { test } from 'node:test';

test('the last row of a file that stays', () => {
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()']);
  process.on('exit', () => child.kill());
  setInterval(() => {}, 5);
});
