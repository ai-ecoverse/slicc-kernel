const TRACED = /\bst\d+\b/;
const LIMIT = 40000;
const clock = () => performance.timeOrigin + performance.now();
const events = [];
const names = new WeakMap();
const post = BroadcastChannel.prototype.postMessage;
const text = (bytes) => new TextDecoder().decode(bytes).slice(0, 40);

function note(name, what, detail = '') {
  if (events.length >= LIMIT) events.splice(0, LIMIT / 2);
  events.push([clock(), name, what, detail]);
}

const traced = (name) => typeof name === 'string' && TRACED.test(name);

function wrap(proto, method, make) {
  const real = proto?.[method];
  if (typeof real === 'function') proto[method] = make(real);
}

for (const via of ['createSyncAccessHandle', 'createWritable'])
  wrap(
    self.FileSystemFileHandle?.prototype,
    via,
    (real) =>
      async function (...args) {
        if (!traced(this.name)) return real.apply(this, args);
        note(this.name, `${via} asked`);
        try {
          const made = await real.apply(this, args);
          names.set(made, this.name);
          note(this.name, `${via} open`);
          return made;
        } catch (err) {
          note(this.name, `${via} refused`, err.name);
          throw err;
        }
      }
  );

wrap(
  self.FileSystemFileHandle?.prototype,
  'getFile',
  (real) =>
    async function (...args) {
      const file = await real.apply(this, args);
      if (traced(this.name)) {
        names.set(file, this.name);
        note(this.name, 'getFile', file.size);
      }
      return file;
    }
);

wrap(
  Blob.prototype,
  'slice',
  (real) =>
    function (...args) {
      const part = real.apply(this, args);
      const name = names.get(this);
      if (name) names.set(part, name);
      return part;
    }
);

wrap(
  Blob.prototype,
  'arrayBuffer',
  (real) =>
    async function (...args) {
      const name = names.get(this);
      if (!name) return real.apply(this, args);
      note(name, 'read asked', this.size);
      const bytes = await real.apply(this, args);
      note(name, 'read done', text(bytes));
      return bytes;
    }
);

const access = self.FileSystemSyncAccessHandle?.prototype;
wrap(
  access,
  'write',
  (real) =>
    function (bytes, options) {
      const n = real.call(this, bytes, options);
      const name = names.get(this);
      if (name) note(name, 'handle write', `${options?.at ?? ''}:${text(bytes)}`);
      return n;
    }
);
for (const method of ['truncate', 'flush', 'close'])
  wrap(
    access,
    method,
    (real) =>
      function (...args) {
        const name = names.get(this);
        const out = real.apply(this, args);
        if (name) note(name, `handle ${method}`, args[0] ?? '');
        return out;
      }
  );

const stream = self.FileSystemWritableFileStream?.prototype;
wrap(
  stream,
  'write',
  (real) =>
    function (data) {
      const name = names.get(this);
      const bytes = data?.data ?? data;
      if (name)
        note(
          name,
          'writable write',
          `${data?.position ?? ''}:${typeof bytes === 'string' ? bytes : text(bytes)}`
        );
      return real.call(this, data);
    }
);
wrap(
  self.WritableStream?.prototype,
  'close',
  (real) =>
    async function (...args) {
      const name = names.get(this);
      const out = await real.apply(this, args);
      if (name) note(name, 'writable closed');
      return out;
    }
);

function said(way, channel, data) {
  if (channel === 'write-trace' || data === null || typeof data !== 'object') return;
  const line = JSON.stringify(data);
  const about = line.match(/\bst\d+\b/g);
  if (about) for (const name of new Set(about)) note(name, `${way} ${channel}`, line.slice(0, 300));
  else if (data.holdAnswer || data.holdDone) note('', `${way} ${channel}`, line.slice(0, 200));
}

BroadcastChannel.prototype.postMessage = function (data) {
  said('sent', this.name, data);
  return post.call(this, data);
};
wrap(
  self,
  'BroadcastChannel',
  (Real) =>
    class BroadcastChannel extends Real {
      constructor(name) {
        super(name);
        this.addEventListener('message', ({ data }) => said('heard', name, data));
      }
    }
);

const me = crypto.randomUUID();
const control = new BroadcastChannel('write-trace');
control.onmessage = ({ data }) => {
  if (data.ask === undefined) return;
  post.call(control, {
    id: data.id,
    from: me,
    events: events.filter(([at, name]) => name === data.ask || (name === '' && at >= data.since)),
  });
};
