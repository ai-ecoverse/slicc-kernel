if (process.env.NODE_TEST_CONTEXT === undefined) {
  const { guardLines, scanEnv } = require('./cf/staging-env.mjs');
  const found = scanEnv(process.env);
  const { out, err } = guardLines(found);
  for (const line of err) process.stderr.write(`${line}\n`);
  for (const line of out) process.stdout.write(`${line}\n`);
  if (found.problems?.length > 0) process.exit(1);
}
