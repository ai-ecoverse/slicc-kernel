import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inOrders, KINDS, ROUTES, spaced, twoTabs } from './opened-file.mjs';

const JSPI = typeof WebAssembly.Suspending === 'function';
const TIMEOUT = { timeout: 600_000 };
const AT_ONCE = 40;
const START = [21];

for (const [who, { run, ops, gaps, options, packages }] of Object.entries(ROUTES))
  test(`${who} works on the file that it opened while another tab renames and removes files`, {
    ...TIMEOUT,
    skip: options?.blocking && !JSPI ? 'this Node has no WebAssembly.Suspending' : false,
  }, async (t) => {
    const tabs = await twoTabs(t, { options, packages });
    const differ = [];
    let ran = 0;
    for (const listed of who === 'a client' ? [true, false] : [true]) {
      const client = await tabs.connect(listed);
      for (const op of listed ? ops : ops.filter((one) => one !== 'start')) {
        const [kind] = Object.keys(KINDS);
        await inOrders(tabs, client, { run, op, kind, orders: [[]] });
        const [alone, next] = await inOrders(tabs, client, { run, op, kind, orders: [[], []] });
        assert.deepEqual([...alone.differs, ...next.differs], [], op);
        const orders = spaced(next.steps, op === 'start' ? START : gaps);
        for (const kind of Object.keys(KINDS).filter((one) => KINDS[one].fits(op)))
          for (let i = 0; i < orders.length; i += AT_ONCE) {
            const some = orders.slice(i, i + AT_ONCE);
            for (const got of await inOrders(tabs, client, { run, op, kind, orders: some })) {
              if (got.reached > 0) ran++;
              if (got.differs.length > 0) differ.push({ op, kind, listed, ...got });
            }
          }
      }
    }
    assert.deepEqual(differ.slice(0, 5), [], `${differ.length} of ${ran} orders`);
    assert.ok(ran > 50, `${ran} orders`);
    t.diagnostic(`${ran} orders`);
  });
