import type { EmContext, EmExports } from './context.ts';
import type { WasmExport } from './reentry.ts';

export const FIND_CATCH = '__cxa_find_matching_catch_';

const HEADER = 24;
const TYPE = 4;
const NAME = 4;
const DESTRUCTOR = 8;
const CAUGHT = 12;
const RETHROWN = 13;
const ADJUSTED = 16;

const ADD_REF = '__cxa_increment_exception_refcount';
const DROP_REF = '__cxa_decrement_exception_refcount';
const CAN_CATCH = '__cxa_can_catch';
const CAUGHT_POINTER = '__cxa_get_exception_ptr';
const SET_RESULT = '_emscripten_tempret_set';

const NEEDS: Record<string, readonly string[]> = {
  __cxa_throw: [ADD_REF],
  __cxa_rethrow: [ADD_REF],
  __cxa_begin_catch: [CAUGHT_POINTER],
  __cxa_end_catch: [DROP_REF, 'setThrew'],
  __cxa_current_primary_exception: [ADD_REF],
  __cxa_rethrow_primary_exception: [ADD_REF],
};

export class CxxException {
  readonly ptr: number;
  private readonly type: () => string;

  constructor(ptr: number, type: () => string) {
    this.ptr = ptr;
    this.type = type;
  }

  toString(): string {
    return `uncaught C++ exception of type ${this.type()}`;
  }
}

export function missingExceptionExports(module: WebAssembly.Module): string[] {
  const exported = new Set(WebAssembly.Module.exports(module).map((e) => e.name));
  const missing = new Set<string>();
  for (const { module: from, name } of WebAssembly.Module.imports(module)) {
    if (from !== 'env') continue;
    const needs = name.startsWith(FIND_CATCH) ? [CAN_CATCH, SET_RESULT] : (NEEDS[name] ?? []);
    for (const need of needs) if (!exported.has(need)) missing.add(need);
  }
  return [...missing];
}

type Numeric = (...args: number[]) => number;

const helper = (ex: EmExports, name: string): Numeric => ex[name] as Numeric;

export function exceptionImports(
  ctx: EmContext,
  module: WebAssembly.Module
): WebAssembly.ModuleImports {
  const { mem } = ctx;
  const handling: number[] = [];
  let last: CxxException | undefined;
  let uncaught = 0;

  const typeOf = (ptr: number) => mem.view().getUint32(ptr - HEADER + TYPE, true);
  const mark = (ptr: number, at: number, on: boolean) =>
    mem.view().setUint8(ptr - HEADER + at, on ? 1 : 0);
  const typeName = (ptr: number): string => {
    try {
      return mem.cString(mem.view().getUint32(typeOf(ptr) + NAME, true)) || 'unknown';
    } catch {
      return 'unknown';
    }
  };
  const thrownAt = (ptr: number) => new CxxException(ptr, () => typeName(ptr));
  const raise = (ptr: number): never => {
    uncaught++;
    helper(ctx.exports(), ADD_REF)(ptr);
    last = thrownAt(ptr);
    throw last;
  };
  const again = (ptr: number): never => {
    mark(ptr, RETHROWN, true);
    mark(ptr, CAUGHT, false);
    return raise(ptr);
  };

  const find = (types: readonly number[]): number => {
    const ex = ctx.exports();
    const matched = (type: number) => void helper(ex, SET_RESULT)(type);
    if (!last) {
      matched(0);
      return 0;
    }
    const { ptr } = last;
    const adjusted = ptr - HEADER + ADJUSTED;
    mem.view().setUint32(adjusted, ptr, true);
    const thrown = typeOf(ptr);
    if (!thrown) {
      matched(0);
      return ptr;
    }
    for (const type of types) {
      if (!type || type === thrown) break;
      if (helper(ex, CAN_CATCH)(type, thrown, adjusted)) {
        matched(type);
        return ptr;
      }
    }
    matched(thrown);
    return ptr;
  };

  const out: WebAssembly.ModuleImports = {
    __cxa_throw: (ptr: number, type: number, destructor: number) => {
      const view = mem.view();
      view.setUint32(ptr - HEADER + ADJUSTED, 0, true);
      view.setUint32(ptr - HEADER + TYPE, type, true);
      view.setUint32(ptr - HEADER + DESTRUCTOR, destructor, true);
      raise(ptr);
    },
    __cxa_rethrow: () => {
      const ptr = handling.at(-1);
      if (ptr === undefined) ctx.abort('no exception to throw');
      again(ptr);
    },
    __cxa_rethrow_primary_exception: (ptr: number) => {
      if (ptr) again(ptr);
    },
    __cxa_current_primary_exception: () => {
      const ptr = handling.at(-1);
      if (ptr === undefined) return 0;
      helper(ctx.exports(), ADD_REF)(ptr);
      return ptr;
    },
    __cxa_begin_catch: (ptr: number) => {
      if (!mem.view().getUint8(ptr - HEADER + CAUGHT)) {
        mark(ptr, CAUGHT, true);
        uncaught--;
      }
      mark(ptr, RETHROWN, false);
      handling.push(ptr);
      return helper(ctx.exports(), CAUGHT_POINTER)(ptr);
    },
    __cxa_end_catch: () => {
      const ex = ctx.exports();
      helper(ex, 'setThrew')(0, 0);
      const ptr = handling.pop();
      if (ptr === undefined) ctx.abort('no exception to end');
      ctx.enter(DROP_REF, ex[DROP_REF] as WasmExport, [ptr]);
      last = undefined;
    },
    __cxa_uncaught_exceptions: () => uncaught,
    __resumeException: (ptr: number) => {
      last ??= thrownAt(ptr);
      throw last;
    },
    llvm_eh_typeid_for: (type: number) => type,
  };
  for (const { module: from, name } of WebAssembly.Module.imports(module)) {
    if (from === 'env' && name.startsWith(FIND_CATCH))
      out[name] = (...types: number[]) => find(types);
  }
  return out;
}
