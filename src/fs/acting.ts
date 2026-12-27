import { fsError } from './types.ts';
import type { PathMarks } from './unlinked.ts';

export interface Targets {
  readonly names?: readonly string[];
  readonly files?: readonly string[];
  readonly left?: readonly string[];
}

export type Claims = Pick<
  PathMarks,
  'claimed' | 'generation' | 'changedSince' | 'moved' | 'landed' | 'touch'
>;

const TRIES = 8;
const LOOKS = 2;
const MOVED = Symbol('moved');

const codeOf = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;

const lost = (err: unknown): boolean =>
  codeOf(err) === 'ELOOP' || (err as { outdated?: unknown } | null)?.outdated === true;

let warned = false;

function givenUp(path: string, err?: unknown): unknown {
  if (codeOf(err) === 'EBUSY') return err;
  if (!warned) {
    warned = true;
    console.warn(
      `slicc-kernel: ${path} changed at every one of ${TRIES} attempts, so the operation failed with ENOENT; reported once`
    );
  }
  return fsError('ENOENT', path);
}

const pathsOf = ({ names = [], files = [] }: Targets): string[] => [...names, ...files];

function sameTargets(a: Targets, b: Targets): boolean {
  const flat = ({ names = [], files = [] }: Targets) => JSON.stringify([names, files]);
  return flat(a) === flat(b);
}

async function settled(claims: Claims, paths: readonly string[]): Promise<void> {
  for (const path of paths) await claims.landed(path);
}

export async function steady<C>(
  claims: Claims,
  asked: readonly string[],
  check: () => Promise<C>
): Promise<C> {
  for (let tries = 1; ; tries++) {
    const gen = claims.generation();
    try {
      return await check();
    } catch (err) {
      if (tries >= TRIES || !asked.some((path) => claims.moved(path, gen))) throw err;
      await settled(claims, asked);
    }
  }
}

export async function acting<C extends Targets, T>(
  claims: Claims,
  asked: readonly string[],
  check: () => Promise<C>,
  act: (target: C) => Promise<T>,
  done?: (target: C) => void,
  before?: (target: C) => Promise<() => void>
): Promise<T> {
  let known: { target: C; gen: number } | undefined;
  for (let tries = 1; tries <= TRIES; tries++) {
    const gen = claims.generation();
    const first = known ?? { gen, target: await steady(claims, asked, check) };
    known = undefined;
    const { names = [], files = [] } = first.target;
    const release = await before?.(first.target);
    const turn = claims.claimed(names, files, async () => {
      let { target } = first;
      if (pathsOf(target).some((path) => claims.changedSince(path, first.gen))) {
        const now = claims.generation();
        target = await steady(claims, asked, check);
        if (!sameTargets(target, first.target)) {
          known = { target, gen: now };
          return MOVED;
        }
      }
      try {
        return await act(target);
      } catch (err) {
        if (!lost(err)) throw err;
        if (tries < TRIES) return MOVED;
        throw givenUp(asked[0] as string, err);
      } finally {
        for (const name of names) claims.touch(name, target.left?.includes(name));
        done?.(target);
      }
    });
    const result = await turn.finally(release);
    if (result !== MOVED) return result;
  }
  throw givenUp(asked[0] as string);
}

export async function looking<C extends Targets, T, R = T>(
  claims: Claims,
  asked: readonly string[],
  check: () => Promise<C>,
  look: (target: C) => Promise<T>,
  use: (found: T, target: C) => R | Promise<R> = (found) => found as unknown as R
): Promise<R> {
  for (let tries = 0; tries < LOOKS; tries++) {
    const gen = claims.generation();
    const target = await steady(claims, asked, check);
    const paths = pathsOf(target);
    const moved = () => paths.some((path) => claims.moved(path, gen));
    try {
      const found = await look(target);
      if (!moved()) return use(found, target);
    } catch (err) {
      if (!moved() && !lost(err)) throw err;
    }
    await settled(claims, paths);
  }
  return acting(claims, asked, check, async (target) => use(await look(target), target));
}
