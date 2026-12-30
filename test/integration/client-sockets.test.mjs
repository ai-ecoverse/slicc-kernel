import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attachKernel, createNodeKernel } from '../../dist/node.js';

const TIMEOUT = { timeout: 60_000 };
const SERVER = `export default async function main(ctx) {
  const server = await ctx.net.listen({ port: 8080 });
  await ctx.fs.writeFile('/tmp/ready', new Uint8Array(1));
  for await (const conn of server) {
    const writer = conn.writable.getWriter();
    void writer.write(new TextEncoder().encode('hello')).catch(() => {});
  }
  return 0;
}`;
const RESET = { code: 'ECONNRESET' };

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const within = (promise, ms = 2000) =>
  Promise.race([promise, pause(ms).then(() => assert.fail(`nothing within ${ms} ms`))]);

async function booted(t) {
  const kernel = await createNodeKernel();
  t.after(() => kernel.terminate());
  const manifest = {
    name: 'server',
    slicc: { commands: { server: { abi: 'js', module: 'm.mjs' } } },
  };
  await kernel.writeFile('/node_modules/server/package.json', JSON.stringify(manifest));
  await kernel.writeFile('/node_modules/server/m.mjs', SERVER);
  void kernel.run(['server']).catch(() => {});
  const client = await attachKernel(await kernel.connect());
  while (!(await client.fs.exists('/tmp/ready'))) await pause(10);
  return { kernel, client };
}

async function dialled(client) {
  const socket = await client.dial({ port: 8080 });
  const reader = socket.readable.getReader();
  const { value } = await reader.read();
  assert.equal(new TextDecoder().decode(value), 'hello');
  return { socket, reader, writer: socket.writable.getWriter() };
}

const ENDS = {
  'closes itself': ({ client }) => client.close(),
  'loses its kernel': ({ kernel }) => kernel.terminate(),
};

for (const [what, end] of Object.entries(ENDS))
  test(`the sockets of a client that ${what} fail with ECONNRESET (#3176)`, TIMEOUT, async (t) => {
    const both = await booted(t);
    const { reader, writer } = await dialled(both.client);
    const again = await dialled(both.client);
    again.socket.close();
    const reading = reader.read();
    reading.catch(() => {});
    await end(both);
    await within(both.client.closed);
    await within(assert.rejects(reading, RESET));
    await within(assert.rejects(writer.write(new Uint8Array(1)), { code: 'EPIPE' }));
  });
