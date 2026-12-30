import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fingerprint, models, run, verdict } from './models.mjs';

const REQUIRED = [
  'ChangeRing',
  'HeldEnd',
  'HeldOpen',
  'LockService',
  'RemoteWatch',
  'RenameJournal',
  'SpawnFifo',
  'SqliteRoot',
  'TlsListenerAdmission',
  'TlsListenerDelivery',
  'WorkspaceDriver',
];

test(`docs/models still has every required model: ${REQUIRED.join(', ')}`, () => {
  const found = new Set(models().map((model) => model.name));
  assert.deepEqual(
    REQUIRED.filter((name) => !found.has(name)),
    [],
    'a required model is gone: retire or rename it in REQUIRED in test/integration/models.test.mjs with it'
  );
});

test("a model that the checker refuses or can't evaluate fails with the checker's message", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'slicc-models-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const checked = async (next, broken) => {
    const [file, cfg] = ['M.tla', 'M.cfg'].map((name) => join(dir, name));
    const lines = ['---- MODULE M ----', 'EXTENDS Naturals', 'VARIABLE x', 'Init == x = 0'];
    await writeFile(file, [...lines, `Next == ${next}`, '====', ''].join('\n'));
    await writeFile(cfg, 'INIT Init\nNEXT Next\n');
    const config = { file: cfg, broken };
    return verdict(config, await run({ file }, config));
  };
  assert.equal(await checked("x' = 1 - x", false), null);
  assert.match(await checked("x' = Missing", false), /^setup-error: .*Missing/);
  assert.match(await checked("x' = Missing", true), /^did not break \(setup-error: .*Missing.*\)$/);
  assert.match(await checked('x\' = x + "a"', false), /^error: .*integer.*"a"$/);
});

for (const model of models()) {
  test(`${model.name}: the code it names is as it was when compared with it`, () => {
    assert.ok(model.code.length > 0, `${model.file} names no code`);
    for (const c of model.code) {
      assert.equal(
        fingerprint(c.file, c.fn),
        c.hash,
        `${c.file} ${c.fn} changed: compare ${model.file} with it, then npm run models -- --stamp ${model.name}`
      );
    }
  });

  test(`${model.name}: its configuration holds and every Broken one breaks`, {
    timeout: 900_000,
  }, async () => {
    assert.ok(
      model.configs.some((c) => !c.broken),
      `${model.name} has no configuration that must hold`
    );
    assert.ok(
      model.configs.some((c) => c.broken),
      `${model.name} has no Broken configuration`
    );
    for (const config of model.configs) {
      const result = await run(model, config);
      assert.equal(verdict(config, result), null, `${config.file}: ${verdict(config, result)}`);
    }
  });
}
