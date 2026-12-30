import { type DriverInit, driverStart, hostDriver } from './mount/host.ts';
import type { LaneSide } from './mount/lanes.ts';
import { lockdown } from './process/js/lockdown.ts';

const side: LaneSide = {
  postMessage: postMessage.bind(globalThis) as LaneSide['postMessage'],
  addEventListener: addEventListener.bind(globalThis) as LaneSide['addEventListener'],
};

addEventListener(
  'message',
  (event) =>
    void hostDriver(driverStart((event as MessageEvent<DriverInit>).data, side), (code) => {
      const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
      lockdown();
      return import(url);
    }),
  { once: true }
);
