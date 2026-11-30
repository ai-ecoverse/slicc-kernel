import { createHmac } from 'node:crypto';
import { SECRET, unusable } from '../../../tools/staging-key.mjs';

export const SECRET_NAMES = [
  SECRET,
  'SLICC_KERNEL_CLOUDFLARE_API_TOKEN',
  'SLICC_KERNEL_CLOUDFLARE_ACCOUNT_ID',
  'CLOUDFLARE_API_TOKEN',
  'AWS_BEARER_TOKEN_BEDROCK',
  'SLICC_ISSUES_TOKEN',
  'ISSUES_TOKEN',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'SECRETS',
  ...Array.from({ length: 8 }, (_, at) => `PIPELINE_TEST_SECRET_${at + 1}`),
];

const SHAPES = [
  [/[0-9a-f]{64}/i, 'something shaped like a staging key (64 hex characters)'],
  [/key=/i, '"key="'],
];

const BREAK = /\r?\n|\r/;

function splitKey(text) {
  for (const run of text.match(/[0-9a-f]+(?:(?:\r?\n|\r)[0-9a-f]+)+/gi) ?? []) {
    const pieces = run.split(BREAK).map((piece) => piece.length);
    for (let from = 0; from < pieces.length; from++) {
      let total = pieces[from];
      for (let to = from + 1; to < pieces.length && total < 64; to++) {
        total += pieces[to];
        if (total === 64) return true;
      }
    }
  }
  return false;
}

export function leaks(places, ...exact) {
  const found = [];
  for (const [place, given] of Object.entries(places)) {
    const text = String(given ?? '');
    for (const [shape, what] of SHAPES) if (shape.test(text)) found.push(`${place} holds ${what}`);
    if (splitKey(text)) found.push(`${place} holds a staging key split across lines`);
    const joined = text.replace(/\s+/g, '');
    if (exact.some((value) => value && joined.includes(value.replace(/\s+/g, '')))) {
      found.push(`${place} holds the staging key or its secret`);
    }
  }
  return found;
}

export function wholeSecrets(env) {
  return Object.keys(env).filter((name) => /"github_token"\s*:\s*"/.test(env[name]));
}

export function keyFor(secret, run) {
  return createHmac('sha256', secret.trim()).update(run).digest('hex');
}

export function scanEnv(env) {
  if (env.GITHUB_ACTIONS !== 'true') return { skipped: 'outside GitHub Actions' };
  const why = unusable(env);
  if (env.STAGING_URL && env.GITHUB_EVENT_NAME === 'pull_request' && why) {
    return { problems: [`a pull request with a deploy URL needs its staging secret: ${why}`] };
  }
  if (env[SECRET] === undefined) {
    return {
      skipped: `${SECRET} is not set, as on a run without secrets (a fork, a Renovate branch, the merge queue, or a run with the staging deploy off)`,
    };
  }
  const places = Object.fromEntries(Object.entries(env).filter(([name]) => name !== SECRET));
  const secret = env[SECRET].trim();
  const key = why ? undefined : keyFor(secret, env.GITHUB_RUN_ID);
  const undeclared = SECRET_NAMES.filter((name) => name !== SECRET && env[name] !== undefined);
  const problems = [
    ...undeclared.map((name) => `${name} is set, but the shards declare only ${SECRET}`),
    ...wholeSecrets(env).map((name) => `${name} holds the whole secrets object`),
    ...leaks(places, key, secret),
  ];
  return { key, unusable: why, scanned: Object.keys(places).length, problems };
}

export function guardLines(found) {
  if (found.skipped) return { out: [`staging env guard: skipped: ${found.skipped}.`], err: [] };
  const err = found.key ? [`::add-mask::${found.key}`] : [];
  if (found.problems.length > 0) {
    return {
      out: [],
      err: [...err, `::error title=Staging env guard::${found.problems.join('; ')}`],
    };
  }
  const why = found.unusable ? `, and no key: ${found.unusable}` : '';
  const said = `staging env guard: scanned ${found.scanned} variables: nothing shaped like a staging key, no undeclared secret, the secret only under its name${why}.`;
  return { out: [said], err };
}
