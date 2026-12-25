/**
 * Keeping client state in step with the server's event stream: pure functions, no React or store imports, so any
 * slice of state (the task list, HIL requests, ...) can reuse them.
 *
 * The contract they build on: a snapshot endpoint returns its state with `eventId`, the cut (see the server's
 * `EventBus.withEventCut`). Every event with `id <= cut` is already in that state, and none with a larger id is. So a
 * slice applies exactly the events with `id > cut`, in id order, once each.
 *
 * Words used below:
 * - slice: one independently loaded piece of state with its own cut (`tasks`, `hil`, ...);
 * - stream position (`pos`): the highest event id the client has taken from the stream. Within one connection events
 *   arrive in id order, so an event with `id <= pos` is a duplicate;
 * - resume id: the `since` to reconnect with so that no slice misses an event.
 */

import type { SseHello } from '@sdlc/shared';

export interface EventLike { id: number; type: string }
/** Cut per slice; a slice missing here has no cut of its own. */
export type Cuts<S extends string = string> = Partial<Record<S, number>>;
export type Applies<S extends string = string> = Record<S, boolean>;

const cutValues = <S extends string>(cuts: Cuts<S>): number[] => Object.values(cuts).filter((v): v is number => typeof v === 'number');

/** The lowest cut, or null when no slice has one. */
function minCut<S extends string>(cuts: Cuts<S>): number | null {
  const vals = cutValues(cuts);
  return vals.length ? Math.min(...vals) : null;
}

/**
 * Which slices an event still has to change: a slice applies it iff `id > its cut`. A slice without a cut of its own
 * (the quota, loaded with no cut) follows the lowest known cut: it takes every event that some slice still needs;
 * with no cuts at all, everything applies.
 */
export function slicesFor<S extends string>(id: number, slices: readonly S[], cuts: Cuts<S>): Applies<S> {
  const floor = minCut(cuts);
  const out = {} as Applies<S>;
  for (const s of slices) {
    const cut = cuts[s] ?? floor;
    out[s] = cut === null || id > cut;
  }
  return out;
}

export const anyApplies = <S extends string>(a: Applies<S>): boolean => Object.values(a).some(Boolean);

/** Adds an event to a pre-load buffer: kept in id order, an id already there is not added twice. */
export function bufferEvent<E extends EventLike>(buffer: readonly E[], e: E): E[] {
  const last = buffer[buffer.length - 1];
  if (!last || e.id > last.id) return [...buffer, e];
  if (buffer.some((x) => x.id === e.id)) return [...buffer];
  return [...buffer, e].sort((a, b) => a.id - b.id);
}

/** Live-path dedupe: only an event past the stream position is new. */
export const acceptLive = (e: EventLike, pos: number): boolean => e.id > pos;

/**
 * The `since` to reconnect with: for each slice with a cut, everything up to `max(cut, pos)` is in it (the snapshot
 * holds the events up to the cut, the stream delivered the rest up to `pos`); the lowest of these is safe for all.
 * Once the stream has passed every cut this is simply `pos`. A replay from here still goes through `slicesFor`, so a
 * slice whose cut is higher skips the events it already has.
 */
export function resumeId<S extends string>(cuts: Cuts<S>, pos: number): number {
  const vals = cutValues(cuts);
  return vals.length ? Math.min(...vals.map((c) => Math.max(c, pos))) : pos;
}

/**
 * What to do with events buffered while a snapshot loaded: each one, deduplicated and in id order, with the slices it
 * still changes. Events every slice already holds are left out; they only advance the stream position.
 */
export function planFlush<E extends EventLike, S extends string>(buffer: readonly E[], slices: readonly S[], cuts: Cuts<S>, pos = 0): { items: { e: E; applies: Applies<S> }[]; pos: number; lastEventId: number } {
  const items: { e: E; applies: Applies<S> }[] = [];
  const sorted = [...buffer].sort((a, b) => a.id - b.id);
  for (const e of sorted) {
    if (!acceptLive(e, pos)) continue;
    pos = e.id;
    const applies = slicesFor(e.id, slices, cuts);
    if (anyApplies(applies)) items.push({ e, applies });
  }
  return { items, pos, lastEventId: resumeId(cuts, pos) };
}

/**
 * On `hello`: `sync` reloads the snapshot (and treats this connection's replay as superseded), `catchup` applies the
 * replay. Sync when the client has no state it can trust (first start, an interrupted or failed load), when the
 * replay is truncated (the events it leaves out are `<= hello.lastId`, and a snapshot loaded after `hello` has them),
 * or when the server's last id is below the `since` asked for: its event ids started over (a reset database), so the
 * client's cuts and stream position mean nothing there and would hide every new event.
 */
export function decideOnHello(hello: Pick<SseHello, 'truncated' | 'since' | 'lastId'>, o: { mustSync: boolean }): 'sync' | 'catchup' {
  return o.mustSync || hello.truncated || hello.lastId < hello.since ? 'sync' : 'catchup';
}

/**
 * Notify about a HIL request only when it is news: a live event of this connection (`id > hello.lastId`, so not
 * replayed catch-up) that the loaded HIL list did not already hold (`id > cut`).
 */
export function shouldNotifyHil(e: EventLike, o: { helloLastId: number; cut: number | undefined }): boolean {
  return e.type === 'hil.requested' && e.id > o.helloLastId && e.id > (o.cut ?? 0);
}
