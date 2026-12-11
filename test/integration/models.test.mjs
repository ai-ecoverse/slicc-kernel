import assert from 'node:assert/strict';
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
