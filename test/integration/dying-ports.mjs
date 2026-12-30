export function dyingPorts(t) {
  const Native = globalThis.MessageChannel;
  let life = { dead: false };
  class Dying {
    constructor() {
      const { port1, port2 } = new Native();
      const mine = life;
      const { postMessage, close, addEventListener } = port1;
      port1.postMessage = (...args) => {
        if (!mine.dead) postMessage.apply(port1, args);
      };
      port1.close = () => {
        if (!mine.dead) close.call(port1);
      };
      port1.addEventListener = (type, handler, ...rest) =>
        addEventListener.call(
          port1,
          type,
          (event) => {
            if (!mine.dead) handler(event);
          },
          ...rest
        );
      t.after(() => close.call(port1));
      this.port1 = port1;
      this.port2 = port2;
    }
  }
  globalThis.MessageChannel = Dying;
  t.after(() => {
    globalThis.MessageChannel = Native;
  });
  return () => {
    life.dead = true;
    life = { dead: false };
  };
}
