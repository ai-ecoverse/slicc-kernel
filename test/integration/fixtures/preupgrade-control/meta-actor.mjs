import { replacing, writeMetadata } from '/release/meta.js';

self.onconnect = ({ ports }) => {
  const port = ports[0];
  let resume;
  port.onmessage = async ({ data }) => {
    if (data.op === 'resume') {
      resume?.();
      return;
    }
    if (data.op !== 'start') return;
    const { scope, observe } = data;
    if (!scope.startsWith('cutover-fixture-')) throw Error('disposable origin only');
    const gate = new Promise((resolve) => {
      resume = resolve;
    });
    try {
      const root = await (await navigator.storage.getDirectory()).getDirectoryHandle(scope);
      let result;
      if (observe === 'replace') {
        await replacing(
          ['/pkg'],
          async () => {
            const handle = await root.getFileHandle('probe'),
              w = await handle.createWritable();
            await w.write('after');
            port.postMessage({ held: 'issued-OPFS-write' });
            await gate;
            await w.close();
            try {
              await writeMetadata(root, [{ path: '/probe', mode: 0o777 }], { metadata: scope });
              result = 'wrote';
            } catch (e) {
              result = e.name;
            }
          },
          { metadata: scope }
        );
      } else {
        const original = IDBObjectStore.prototype.put;
        const open = IDBFactory.prototype.open;
        IDBFactory.prototype.open = function (name, ...args) {
          const req = open.call(this, name, ...args);
          if (name === scope)
            req.addEventListener('success', () =>
              req.result.addEventListener('versionchange', () =>
                port.postMessage({ versionChange: true })
              )
            );
          return req;
        };
        let request;
        IDBObjectStore.prototype.put = function (value, ...args) {
          const req = original.call(this, value, ...args);
          if (this.transaction.db.name === scope && value?.path === '/probe' && !request) {
            request = req;
            port.postMessage({ held: 'issued-IDB-put' });
            const live = () => {
              const q = this.get('/probe');
              q.onsuccess = () => {
                if (request) live();
              };
            };
            live();
          }
          return req;
        };
        const updating = writeMetadata(root, [{ path: '/probe', mode: 0o711 }], {
          metadata: scope,
        });
        await gate;
        request = undefined;
        try {
          await updating;
          result = 'wrote';
        } finally {
          IDBObjectStore.prototype.put = original;
          IDBFactory.prototype.open = open;
        }
      }
      port.postMessage({ result });
    } catch (err) {
      port.postMessage({ error: err.name + ': ' + err.message });
    }
  };
  port.start();
};
