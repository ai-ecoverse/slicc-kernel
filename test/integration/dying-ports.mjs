export function dyingPorts(t) {
  const Native = globalThis.MessageChannel;
  let life = { dead: false };
  const mortal = (port, mine) => {
    const { postMessage, close, addEventListener } = port;
    port.postMessage = (...args) => {
      if (!mine.dead) postMessage.apply(port, args);
    };
    port.close = () => {
      if (!mine.dead) close.call(port);
    };
    port.addEventListener = (type, handler, ...rest) => {
      const heard = (event) => {
        if (!mine.dead) handler(event);
      };
      addEventListener.call(port, type, heard, ...rest);
    };
    t.after(() => close.call(port));
    return port;
  };
  class Dying {
    constructor() {
      const { port1, port2 } = new Native();
      this.port1 = mortal(port1, life);
      this.port2 = mortal(port2, life);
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
