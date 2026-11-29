const PREFIX = 'slicc-kernel-do-pr-';

const API = 'https://api.cloudflare.com/client/v4';
const token = process.env.SLICC_KERNEL_CLOUDFLARE_API_TOKEN;
const account = process.env.SLICC_KERNEL_CLOUDFLARE_ACCOUNT_ID;
if (!token || !account) throw new Error('the Cloudflare staging credentials are missing');

async function api(path, method = 'GET') {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(30_000),
  });
  const body = await response.json().catch(() => ({}));
  return { status: response.status, ok: response.ok && body.success === true, result: body.result };
}

const listed = await api(`/accounts/${account}/workers/scripts`);
if (!listed.ok) throw new Error(`listing workers returned HTTP ${listed.status}`);
const names = listed.result
  .map((script) => script.id)
  .filter((id) => typeof id === 'string' && id.startsWith(PREFIX));
console.log(`sweep: ${names.length} worker(s) with prefix ${PREFIX}`);
let failed = 0;
for (const name of names) {
  const deleted = await api(`/accounts/${account}/workers/scripts/${name}?force=true`, 'DELETE');
  const after = await api(`/accounts/${account}/workers/scripts/${name}/settings`);
  const gone = after.status === 404;
  if (!gone) failed++;
  console.log(
    `sweep: ${name} delete ${deleted.status}, now ${gone ? 'gone (404)' : `still there (${after.status})`}`
  );
}
const left = await api(`/accounts/${account}/workers/scripts`);
const remaining = left.ok ? left.result.filter((s) => String(s.id).startsWith(PREFIX)).length : -1;
console.log(`sweep: ${remaining} worker(s) with prefix ${PREFIX} left`);
if (failed || remaining !== 0) process.exitCode = 1;
