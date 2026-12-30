import { parentPort } from 'node:worker_threads';
import { type DriverInit, driverStart, hostDriver } from './mount/host.ts';
import type { LaneSide } from './mount/lanes.ts';
import { nodeLockdown } from './node-lockdown.ts';

parentPort?.once('message', (init: DriverInit) => {
  nodeLockdown();
  void hostDriver(
    driverStart(init, parentPort as unknown as LaneSide),
    (code) => import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)
  );
});
