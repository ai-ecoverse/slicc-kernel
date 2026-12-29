import wabtInit from 'wabt';
import { inProcessMount } from '../../dist/driver.js';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';
import { FSA_CAPABILITIES, removableMedium } from '../../src/mount/fsa.ts';
import { diskFolder } from './disk-folder.mjs';
import { install } from './packages.mjs';

export const MOUNT = '/mnt/kb';

export async function savingDisk() {
  const disk = diskFolder({ ignoresCase: false });
  const saves = { started: 0, hold: undefined, fail: undefined, disk };
  await disk.handle.getFileHandle('.probe', { create: true });
  const file = Object.getPrototypeOf(await disk.handle.getFileHandle('.probe'));
  await disk.handle.removeEntry('.probe');
  const { createWritable } = file;
  file.createWritable = async function (options) {
    const writable = await createWritable.call(this, options);
    let wrote = false;
    return {
      ...writable,
      write(data) {
        wrote ||= data?.type !== 'truncate' && (data?.data ?? data).length > 0;
        return writable.write(data);
      },
      async close() {
        if (!wrote) return writable.close();
        saves.started++;
        saves.seen?.(this);
        await saves.hold;
        if (saves.fail) throw new DOMException('no space left', saves.fail);
        return writable.close();
      },
    };
  };
  return saves;
}

export function held(saves) {
  const { promise, resolve } = Promise.withResolvers();
  const started = Promise.withResolvers();
  saves.hold = promise;
  saves.seen = () => started.resolve();
  return {
    started: started.promise,
    end() {
      saves.hold = undefined;
      saves.seen = undefined;
      resolve();
    },
  };
}

export async function picked(t, { packages = ['wasm-bash', 'wasm-coreutils'], ...options } = {}) {
  const saves = await savingDisk();
  const kernel = await createNodeKernel({ root: memoryRoot(), ...options });
  t.after(() => kernel.terminate());
  await install(kernel, ...packages);
  await kernel.writeFile(`${MOUNT}/.keep`, '');
  const medium = removableMedium(() => {});
  medium.insert(saves.disk.handle);
  await kernel.mount(
    inProcessMount(
      { type: 'picked', source: 'none', target: MOUNT },
      { capabilities: FSA_CAPABILITIES, handlers: medium.handlers }
    )
  );
  return { kernel, saves, disk: saves.disk };
}

const open = (rights, flags, at) =>
  `(call $said (call $open (i32.const 3) (i32.const 1) (i32.const 0) (i32.const 1)
    (i32.const ${flags}) (i64.const ${rights}) (i64.const 0) (i32.const 0) (i32.const ${at})))`;
const wasi = ({ reader = false, sync = false, leave = false }) => `(module
  (import "wasi_snapshot_preview1" "path_open"
    (func $open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_sync" (func $sync (param i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_close" (func $close (param i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
  (memory (export "memory") 1)
  (data (i32.const 0) "f")
  (data (i32.const 16) "\\20\\00\\00\\00\\03\\00\\00\\00")
  (data (i32.const 32) "new")
  (data (i32.const 64) "\\50\\00\\00\\00\\06\\00\\00\\00")
  (data (i32.const 80) "synced")
  (func $said (param $err i32)
    (if (local.get $err) (then (call $exit (local.get $err)))))
  (func (export "_start")
    ${open('0x1fffffff', 9, 8)}
    ${reader ? open('2', 0, 12) : ''}
    (call $said (call $write (i32.load (i32.const 8)) (i32.const 16) (i32.const 1) (i32.const 48)))
    ${sync ? '(call $said (call $sync (i32.load (i32.const 8))))' : ''}
    ${sync ? '(drop (call $write (i32.const 1) (i32.const 64) (i32.const 1) (i32.const 48)))' : ''}
    ${leave ? '(call $exit (i32.const 0))' : ''}
    (call $said (call $close (i32.load (i32.const 8))))))`;
export const WASI = {
  wclose: {},
  wreader: { reader: true },
  wsync: { sync: true },
  wleave: { leave: true },
};

export async function wasiPrograms(kernel) {
  const wabt = await wabtInit();
  for (const [name, how] of Object.entries(WASI)) {
    const wasm = wabt.parseWat(`${name}.wat`, wasi(how)).toBinary({}).buffer;
    const commands = { [name]: { abi: 'wasi', wasm: 'main.wasm' } };
    await kernel.writeFile(
      `/node_modules/${name}/package.json`,
      JSON.stringify({ name, slicc: { commands } })
    );
    await kernel.writeFile(`/node_modules/${name}/main.wasm`, new Uint8Array(wasm));
  }
}
