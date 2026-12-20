const id = new URL(self.location.href).searchParams.get('id') ?? '';
const control = new BroadcastChannel('pause-control');
const state = {
  pause: undefined,
  watch: undefined,
  held: [],
  freeze: new URL(self.location.href).searchParams.has('freeze'),
  freezeOnly: new URL(self.location.href).searchParams.get('freeze') || undefined,
  frozen: [],
  holdQueries: undefined,
  queries: [],
};
control.onmessage = ({ data }) => {
  if (data?.id !== id) return;
  if (data.set) Object.assign(state, data.set);
  if (data.release) for (const go of state.held.splice(0)) go();
  if (data.thaw) {
    state.freeze = false;
    state.freezeAsk = undefined;
    for (const go of state.frozen.splice(0)) go();
  }
  if (data.queries) {
    state.holdQueries = undefined;
    for (const go of state.queries.splice(0)) go();
  }
  control.postMessage({ id, done: data.seq });
};
const request = LockManager.prototype.request;
let lockDelay = Number(new URL(self.location.href).searchParams.get('lockDelay') ?? 0);
const lockName = new URL(self.location.href).searchParams.get('lockName') ?? ':watch:';
LockManager.prototype.request = function (name, ...rest) {
  if (lockDelay > 0 && String(name).includes(lockName)) {
    const ms = lockDelay;
    lockDelay = 0;
    return new Promise((resolve) => setTimeout(resolve, ms)).then(() =>
      request.call(this, name, ...rest)
    );
  }
  return request.call(this, name, ...rest);
};
const query = LockManager.prototype.query;
LockManager.prototype.query = function () {
  const result = query.call(this);
  const stack = new Error().stack ?? '';
  if (state.watchQueries && stack.includes(state.watchQueries)) {
    result.then(
      ({ held = [] }) =>
        control.postMessage({
          id,
          alive: held.filter((l) => String(l.name).startsWith('slicc-locks-alive:')).length,
        }),
      () => undefined
    );
  }
  if (!state.holdQueries || !stack.includes(state.holdQueries)) return result;
  control.postMessage({ id, queried: state.queries.length + 1 });
  return new Promise((resolve, reject) => state.queries.push(() => result.then(resolve, reject)));
};
const get = IDBObjectStore.prototype.get;
const asked = new WeakMap();
IDBObjectStore.prototype.get = function (key) {
  const keys = asked.get(this.transaction) ?? [];
  keys.push(key);
  asked.set(this.transaction, keys);
  return get.call(this, key);
};
const complete = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, 'oncomplete');
Object.defineProperty(IDBTransaction.prototype, 'oncomplete', {
  ...complete,
  set(listener) {
    complete.set.call(this, (event) => {
      const path = state.pause;
      if (
        path !== undefined &&
        this.mode === 'readonly' &&
        (asked.get(this) ?? []).includes(path)
      ) {
        state.pause = undefined;
        state.held.push(() => listener.call(this, event));
        control.postMessage({ id, held: path });
        return undefined;
      }
      return listener.call(this, event);
    });
  },
});
const handler = Object.getOwnPropertyDescriptor(BroadcastChannel.prototype, 'onmessage');
Object.defineProperty(BroadcastChannel.prototype, 'onmessage', {
  ...handler,
  set(listener) {
    handler.set.call(this, (event) => {
      if (
        (state.freezeAsk !== undefined && event.data?.ask?.op === state.freezeAsk) ||
        (state.freeze &&
          this.name !== 'pause-control' &&
          (!state.freezeOnly || this.name.endsWith(state.freezeOnly)))
      ) {
        state.frozen.push(() => listener.call(this, event));
        if (state.freezeAsk !== undefined && event.data?.ask?.op === state.freezeAsk) {
          control.postMessage({ id, frozenAsk: state.freezeAsk });
        }
        if (event.data?.keeping !== undefined) {
          state.keepings = (state.keepings ?? 0) + 1;
          control.postMessage({ id, keepings: state.keepings });
        }
        return undefined;
      }
      const out = listener.call(this, event);
      const touched = [
        ...(event.data?.paths ?? []),
        ...(event.data?.trees ?? []),
        ...(event.data?.changed ?? []),
      ];
      if (state.watch !== undefined && touched.includes(state.watch)) {
        control.postMessage({ id, seen: state.watch });
      }
      const bound = (event.data?.holds?.add ?? []).some(
        ([path, fid]) => path === state.watch && fid !== undefined
      );
      if (bound) control.postMessage({ id, bound: state.watch });
      return out;
    });
  },
});
