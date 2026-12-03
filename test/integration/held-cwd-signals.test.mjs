import assert from 'node:assert/strict';
import { test } from 'node:test';
import wabtInit from 'wabt';
import { SIG, sigbit } from '../../src/kernel/signals.ts';
import { runEmscriptenProcess } from '../../src/process/emscripten/runtime.ts';
import { SAB_I_SIGNALS } from '../../src/realm/sync-sab-wire.ts';

for (const chdir of [false, true]) {
  for (const restart of [false, true]) {
    test(`an interrupted Emscripten ${chdir ? 'chdir' : 'stat'} of a held parent ${restart ? 'restarts with SA_RESTART' : 'reports EINTR without SA_RESTART'} (#2356)`, async () => {
      const mask = sigbit(SIG.CHLD);
      const wat = (await wabtInit()).parseWat(
        'held-signal.wat',
        `(module
        (import "env" "__syscall_${chdir ? 'chdir' : 'stat64'}" (func $probe (param i32 ${chdir ? '' : 'i32'}) (result i32)))
        (memory (export "memory") 1)
        (global $received (mut i32) (i32.const 0))
        (func (export "_emscripten_stack_alloc") (param i32) (result i32) (i32.const 4096))
        (func (export "slicc_sig_mask") (param $which i32) (result i32)
          (if (result i32) (i32.eqz (local.get $which)) (then (i32.const ${mask}))
          (else (select (i32.const ${restart ? mask : 0}) (i32.const 0) (i32.eq (local.get $which) (i32.const 2))))))
        (func (export "slicc_raise") (param i32) (global.set $received (i32.add (global.get $received) (i32.const 1))))
        (data (i32.const 16) "${chdir ? '..' : '../file'}\\00")
        (func (export "main") (param i32 i32) (result i32) (local $rc i32)
          (local.set $rc (call $probe (i32.const 16) ${chdir ? '' : '(i32.const 128)'}))
          (if (result i32) (i32.eq (global.get $received) (i32.const 1)) (then (local.get $rc)) (else (i32.const 1)))))`
      );
      const module = new WebAssembly.Module(wat.toBinary({}).buffer);
      wat.destroy();
      const sab = new SharedArrayBuffer(65536);
      let attempts = 0;
      const transport = {
        call(req) {
          if (req.op === (chdir ? 'cwd-chdir' : 'cwd-parent')) {
            if (++attempts === 1) {
              Atomics.or(new Int32Array(sab), SAB_I_SIGNALS, mask);
              return { ok: false, errno: 'EINTR' };
            }
            return chdir
              ? { ok: true, kind: 'json', json: { slot: 1, path: '/p' } }
              : { ok: false, errno: 'ENOENT' };
          }
          const json = req.op === 'proc-identity' ? { pid: 5, ppid: 1 } : [];
          return { ok: true, kind: 'json', json };
        },
      };
      const rc = await runEmscriptenProcess(
        {
          sab,
          pid: 5,
          env: {},
          cwd: '/p/d',
          args: [],
          argv0: 'probe',
          program: { module, glue: '' },
          held: { sab: new SharedArrayBuffer(16), slot: 0, seen: 0, dead: true },
        },
        { postMessage() {} },
        { transport: () => transport }
      );
      assert.deepEqual([rc, attempts], restart ? [chdir ? 0 : -44, 2] : [-27, 1]);
    });
  }
}
