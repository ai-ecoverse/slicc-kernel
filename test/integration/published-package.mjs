import { createHash } from 'node:crypto';

async function fetched(url, attempts = 3) {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    } catch (err) {
      if (attempt >= attempts) throw new Error(`${url}: ${err.message}`);
    }
  }
}

export async function published(name, version, digests) {
  const files = await Promise.all(
    Object.entries(digests).map(async ([file, sha256]) => {
      const url = `https://cdn.jsdelivr.net/npm/@ai-ecoverse/${name}@${version}/${file}`;
      const bytes = await fetched(url);
      const digest = createHash('sha256').update(bytes).digest('hex');
      if (digest !== sha256) throw new Error(`${url}: sha256 ${digest}, not ${sha256}`);
      return [`/node_modules/@ai-ecoverse/${name}/${file}`, bytes];
    })
  );
  return async (kernel) => {
    for (const [path, bytes] of files) await kernel.writeFile(path, bytes);
  };
}
