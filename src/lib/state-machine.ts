import { PreconditionError } from './errors.js';

export type Transitions<S extends string> = Readonly<Record<S, readonly S[]>>;

/** Throws a 409 PreconditionError when `to` is not reachable from `from`. A no-op transition is allowed. */
export function assertTransition<S extends string>(entity: string, transitions: Transitions<S>, from: S, to: S): void {
  if (from === to) return;
  if (!transitions[from].includes(to)) {
    throw new PreconditionError(`${entity} cannot go from ${from} to ${to}`, {
      from,
      to,
      allowed: transitions[from],
    });
  }
}
