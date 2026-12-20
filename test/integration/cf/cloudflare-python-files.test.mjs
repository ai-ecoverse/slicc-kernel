import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { pythonFiles } from './cloudflare-fixture/python-files.mjs';
import { uploadTree } from './cloudflare-fixture/upload.mjs';

const TO = '/node_modules/@ai-ecoverse/wasix-python';

const SHARED = {
  'package.json': true,
  'README.md': false,
  LICENSE: false,
  'THIRD-PARTY-NOTICES.md': false,
  'SOABI.assert': false,
  'bin/python.wasm': true,
  'bin/python-fork.wasm': false,
  'lib/python3.15/os.py': true,
  'lib/python3.15/codecs.py': true,
  'lib/python3.15/importlib/__init__.py': true,
  'lib/python3.15/lib-dynload/README.txt': true,
  'lib/python3.15/build-details.json': true,
  'lib/python3.15/venv/__init__.py': true,
  'lib/python3.15/ensurepip/__init__.py': false,
  'lib/python3.15/site-packages/pip/__init__.py': false,
};

const LOOSE = {
  ...SHARED,
  'include/python3.15/Python.h': false,
  'lib/libpython3.15.a': false,
  'lib/pkgconfig/python3.pc': false,
  'lib/python3.15/encodings/__init__.py': true,
  'lib/python3.15/encodings/utf_8.py': true,
  'lib/python3.15/json/__init__.py': true,
  'lib/python3.15/__pycache__/os.cpython-315.pyc': false,
  'lib/python3.15/encodings/__pycache__/__init__.cpython-315.pyc': false,
  'lib/python3.15/test/test_os.py': false,
  'lib/python3.15/idlelib/idle.py': false,
  'lib/python3.15/tkinter/__init__.py': false,
  'lib/python3.15/turtledemo/__main__.py': false,
  'lib/python3.15/pydoc_data/topics.py': false,
  'lib/python3.15/lib2to3/main.py': false,
};

const ZIPPED = {
  ...SHARED,
  'lib/python315.zip': true,
  'lib/python3.15/zipimport.py': true,
};

function archive() {
  const bytes = new Uint8Array(4096);
  let x = 2680;
  for (let i = 0; i < bytes.length; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    bytes[i] = x >>> 24;
  }
  return Buffer.from(bytes);
}

const contentOf = (path) => (path.endsWith('.zip') ? archive() : Buffer.from(`${path}\n`));

function unframe(body) {
  const length = body.readUInt32LE(0);
  const manifest = JSON.parse(body.subarray(4, 4 + length).toString());
  const files = [];
  let at = 4 + length;
  for (const [path, size] of manifest) {
    files.push([path, body.subarray(at, at + size)]);
    at += size;
  }
  assert.equal(at, body.length);
  return files;
}

async function staged(t, layout) {
  const dir = await mkdtemp(join(tmpdir(), 'slicc-python-files-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const path of Object.keys(layout)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), contentOf(path));
  }
  const sent = new Map();
  const call = async (route, body, options) => {
    assert.equal(route, '/kernel/bulk');
    assert.deepEqual(options, { raw: true });
    for (const [path, bytes] of unframe(body)) {
      assert.ok(!sent.has(path), `${path} was sent twice`);
      sent.set(path, bytes);
    }
    return { status: 200 };
  };
  const count = await uploadTree(call, dir, TO, pythonFiles);
  assert.equal(count, sent.size);
  return sent;
}

function check(sent, layout) {
  const wanted = Object.entries(layout)
    .filter(([, keep]) => keep)
    .map(([path]) => `${TO}/${path}`)
    .sort();
  assert.deepEqual([...sent.keys()].sort(), wanted);
  for (const [path, bytes] of sent) {
    assert.deepEqual(bytes, contentOf(path.slice(TO.length + 1)), path);
  }
}

test('the Python fixture stages the loose standard library with encodings, and leaves the skipped trees behind', async (t) => {
  check(await staged(t, LOOSE), LOOSE);
});

test('the Python fixture stages lib/python315.zip unmodified beside the loose bootstrap modules, and leaves site-packages, ensurepip and the fork build behind', async (t) => {
  check(await staged(t, ZIPPED), ZIPPED);
});
