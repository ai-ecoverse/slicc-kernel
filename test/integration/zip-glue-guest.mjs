import wabtInit from 'wabt';
import { createNodeKernel } from '../../dist/node.js';
import { published } from './published-package.mjs';

const JSPI = typeof WebAssembly.Suspending === 'function';
const NO_JSPI = 'this Node has no WebAssembly.Suspending (JSPI)';
const route = (where, options, skip = false) => ({ where, options, skip, timeout: 180_000 });

export const ROUTES = [
  route('with its glue', { emscripten: 'glue' }),
  route('when the kernel runs it', { emscripten: 'kernel' }),
  route('on the async (JSPI) host', { emscripten: 'kernel', blocking: 'async' }, !JSPI && NO_JSPI),
];

export const wasmZip = () =>
  published('wasm-zip', '3.0.0-13', {
    'package.json': 'a43bcd1fe6d2c4c4cab14e4414945de70c48da6d66282603eb0376744c676757',
    'bin/zip': '997ee8c313c6beb38d7c8cbd45fbe264f05c630ecfd66add5a2b1b7e6a206635',
    'bin/unzip': 'afff289fb50d6c7f30b23520dcb70ad07fa3a8f0cde5c2f96c10b8038a347922',
    'bin/unzip.wasm': 'f60cabfa4b17f28ec2a4358e39f14eed66005be04513cedf8b8873b36b42d59d',
  });

export const wasmMount = () =>
  published('wasm-mount', '1.0.0-6', {
    'package.json': '277edaf6c3d718ea6120a37d0611fe0d0b474752cf9a703da253a6b8848aa82b',
    'bin/mount.wasm': '5af18edbfccd368b956de4869ec340a1f0201d30782526f36913f0940227658a',
    'bin/umount.wasm': 'a561686bdd594379791ec2070c9237845bb1d78b1fd05723949858d6f2bc2a04',
    'bin/mount': 'f8f31463c893b65d821c497e7b868219d177e10b5a5a2c702da02bb955065ec6',
    'bin/umount': 'cb816467d4981c875302e841da8a7a904ce251c3b816c4a4f17be65486de525b',
  });

export async function boot(t, options, install) {
  const kernel = await createNodeKernel({ users: 'off', ...options });
  t.after(() => kernel.terminate());
  await install(kernel);
  return kernel;
}

const DATA = 1024;
const OUT = 32768;

export const i32 = (n) => `(i32.const ${n})`;
export const emit = (value) => `(call $emit ${value})`;

export class Strings {
  chunks = [];
  end = DATA;

  at(name) {
    const bytes = Buffer.concat([Buffer.from(name), Buffer.of(0)]);
    const at = this.end;
    this.chunks.push(bytes);
    this.end += bytes.length;
    return at;
  }

  data() {
    const bytes = [...Buffer.concat(this.chunks)];
    const hex = bytes.map((b) => `\\${b.toString(16).padStart(2, '0')}`).join('');
    return `(data (i32.const ${DATA}) "${hex}")`;
  }
}

const guest = (imports, data, body) => `(module
  ${imports}
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (memory (export "memory") 8)
  (table (export "__indirect_function_table") 1 funcref)
  (global $sp (mut i32) (i32.const 262144))
  (global $out (mut i32) (i32.const ${OUT}))
  ${data}
  (func (export "__wasm_call_ctors"))
  (func (export "__funcs_on_exit"))
  (func (export "emscripten_stack_init"))
  (func (export "slicc_raise") (param i32))
  (func (export "fflush") (param i32) (result i32) (i32.const 0))
  (func (export "strerror") (param i32) (result i32) (i32.const 0))
  (func (export "slicc_sigpipe") (result i32) (i32.const 0))
  (func (export "slicc_sig_mask") (param i32) (result i32) (i32.const 0))
  (func (export "slicc_cred_euid") (result i32) (i32.const 0))
  (func (export "emscripten_stack_get_base") (result i32) (i32.const 262144))
  (func (export "emscripten_stack_get_end") (result i32) (i32.const 131072))
  (func (export "emscripten_stack_get_free") (result i32)
    (i32.sub (global.get $sp) (i32.const 131072)))
  (func (export "emscripten_stack_get_current") (result i32) (global.get $sp))
  (func (export "_emscripten_stack_restore") (param i32) (global.set $sp (local.get 0)))
  (func (export "_emscripten_stack_alloc") (param i32) (result i32)
    (global.set $sp (i32.and (i32.sub (global.get $sp) (local.get 0)) (i32.const -16)))
    (global.get $sp))
  (func $emit (param $value i32)
    (local $left i32) (local $digit i32)
    (local.set $left (i32.const 8))
    (loop $next
      (local.set $value (i32.rotl (local.get $value) (i32.const 4)))
      (local.set $digit (i32.and (local.get $value) (i32.const 15)))
      (i32.store8 (global.get $out)
        (i32.add (local.get $digit)
          (select (i32.const 87) (i32.const 48) (i32.gt_u (local.get $digit) (i32.const 9)))))
      (global.set $out (i32.add (global.get $out) (i32.const 1)))
      (br_if $next (local.tee $left (i32.sub (local.get $left) (i32.const 1))))))
  (func (export "main") (export "__main_argc_argv") (param i32 i32) (result i32)
    ${body}
    (i32.store (i32.const 512) (i32.const ${OUT}))
    (i32.store (i32.const 516) (i32.sub (global.get $out) (i32.const ${OUT})))
    (call $write (i32.const 1) (i32.const 512) (i32.const 1) (i32.const 520))))`;

export async function runGuest(kernel, { imports, data = '', body, glue = 'zip', cwd = '/' }) {
  const wabt = await wabtInit();
  const mod = wabt.parseWat('guest.wat', guest(imports, data, body), { bulk_memory: true });
  await kernel.writeFile('/node_modules/guest/main.wasm', Uint8Array.from(mod.toBinary({}).buffer));
  mod.destroy();
  await kernel.writeFile(
    '/node_modules/guest/main.js',
    typeof glue === 'string'
      ? await kernel.readFile(`/node_modules/@ai-ecoverse/wasm-zip/bin/${glue}`)
      : glue
  );
  const slicc = { abi: 'emscripten', commands: { guest: { glue: 'main.js', wasm: 'main.wasm' } } };
  await kernel.writeFile('/node_modules/guest/package.json', JSON.stringify({ slicc }));
  const { status, stdout, stderr } = await kernel.run(['guest'], { cwd });
  if (status !== 0 || stderr) throw new Error(`guest exited ${status}: ${stderr}`);
  return (stdout.match(/.{8}/g) ?? []).map((hex) => Number.parseInt(hex, 16) | 0);
}
