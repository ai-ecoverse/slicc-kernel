interface Layers {
  base: object;
  owners: ReadonlyMap<string | symbol, Record<string, unknown>>;
}

const views = new WeakMap<object, Layers>();

export function view<T extends object>(target: T, overrides: Record<string, unknown>): T {
  const below = views.get(target);
  const base = (below?.base ?? target) as T;
  const owners = new Map(below?.owners);
  for (const key of Object.keys(overrides)) owners.set(key, overrides);
  const made = new Proxy(base, {
    get(t, prop, receiver) {
      const owner = owners.get(prop);
      return owner ? owner[prop as string] : Reflect.get(t, prop, receiver);
    },
    set(t, prop, value) {
      return Reflect.set(t, prop, value);
    },
  });
  views.set(made, { base, owners });
  return made;
}
