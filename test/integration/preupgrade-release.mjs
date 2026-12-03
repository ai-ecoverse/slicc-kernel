import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import lockfile from '../../package-lock.json' with { type: 'json' };

export async function releaseDist() {
  const dist = new URL('.', import.meta.resolve('slicc-kernel-preupgrade')),
    pkg = JSON.parse(await readFile(new URL('../package.json', dist), 'utf8'));
  assert.equal(pkg.name, '@ai-ecoverse/slicc-kernel');
  assert.equal(pkg.version, '1.199.7');
  assert.equal(
    lockfile.packages['node_modules/slicc-kernel-preupgrade'].integrity,
    'sha512-+XqObTLlyopHx4bqxoJh+LavVydCj2E1H+sxs2DCwChX5KYA/pzkEyTl6HMEl4DVa2pfoQsMzCRB7UYRuLVcmw=='
  );
  return fileURLToPath(dist);
}
