import { create } from 'zustand';
import type { ClaudeQuota, SdlcEvent, TranslateLang } from '@sdlc/shared';
import { TRANSLATE_LANGS } from '@sdlc/shared';
import type { HilRow, TaskRow } from './api.js';
import { api } from './api.js';
import { SLICES, reduceEvent, type LiveState, type Slice } from './eventReducer.js';
import { acceptLive, anyApplies, planFlush, resumeId, slicesFor, type Cuts } from './eventSync.js';

export type Conn = 'connecting' | 'live' | 'offline' | 'unauthorized';

/** What a snapshot load did: the cuts it loaded at and the buffered events it applied over them. */
export interface LoadResult { cuts: Cuts<Slice>; applied: SdlcEvent[] }

interface State {
  conn: Conn;
  tasks: TaskRow[];
  /** How many tasks the server keeps out of `tasks` as archived, as of the last snapshot load. */
  archivedCount: number;
  hil: HilRow[];
  /** Where a reconnect resumes (`since`): every slice holds every event up to it. */
  lastEventId: number;
  /** Cut per slice of the loaded snapshot: events at or below a slice's cut are already in it. Empty before the first load. */
  cuts: Cuts<Slice>;
  /** Highest event id taken from the stream: a later frame with an id at or below it is a duplicate. */
  streamPos: number;
  rawEvents: SdlcEvent[];
  quota: ClaudeQuota | null;
  toasts: { id: number; text: string; kind: 'info' | 'error' }[];
  /** Language the human reads checkpoints in; translation is on demand only, the data stays English. */
  readingLang: TranslateLang;
  setReadingLang(l: TranslateLang): void;
  setConn(c: Conn): void;
  /**
   * Loads the snapshot (tasks and HIL requests with their cuts, plus the quota), then calls `takeBuffered`, in the
   * same synchronous step as it installs the snapshot, for the events that arrived meanwhile and applies those past
   * each slice's cut. `takeBuffered` returning null drops the load (it went stale) and resolves to null.
   */
  loadAll(takeBuffered?: () => SdlcEvent[] | null): Promise<LoadResult | null>;
  /** One live event: applied to the slices whose cut it is past; false when it is a duplicate. */
  applyEvent(e: SdlcEvent): boolean;
  toast(text: string, kind?: 'info' | 'error'): void;
  dismissToast(id: number): void;
}

let toastId = 0;
const LANG_KEY = 'sdlc.readingLang';
function storedLang(): TranslateLang {
  try { const v = localStorage.getItem(LANG_KEY); if (v && (TRANSLATE_LANGS as readonly string[]).includes(v)) return v as TranslateLang; } catch { /* private mode */ }
  return 'ru';
}
const RAW_KEEP = 500;

export const useStore = create<State>((set, get) => ({
  conn: 'connecting', tasks: [], archivedCount: 0, hil: [], lastEventId: 0, cuts: {}, streamPos: 0, rawEvents: [], quota: null, toasts: [],
  readingLang: storedLang(),
  setReadingLang: (readingLang) => { try { localStorage.setItem(LANG_KEY, readingLang); } catch { /* private mode */ } set({ readingLang }); },
  setConn: (conn) => set({ conn }),
  loadAll: async (takeBuffered = () => []) => {
    const [t, h, q] = await Promise.all([api.tasks(), api.hil('open'), api.quota().catch(() => ({ quota: null }))]);
    const buffered = takeBuffered();
    if (buffered === null) return null;
    const cuts: Cuts<Slice> = { tasks: t.eventId, hil: h.eventId };
    // a new snapshot starts a new stream position: the buffer holds this connection's events from before both cuts
    const plan = planFlush(buffered, SLICES, cuts, 0);
    let live: LiveState = { tasks: t.tasks, hil: h.requests, quota: q.quota ?? get().quota };
    for (const { e, applies } of plan.items) live = reduceEvent(live, e, applies);
    const applied = plan.items.map((i) => i.e);
    set((s) => ({ ...live, archivedCount: t.archivedCount ?? 0, cuts, streamPos: plan.pos, lastEventId: plan.lastEventId, rawEvents: [...s.rawEvents.filter((x) => !applied.some((a) => a.id === x.id)), ...applied].slice(-RAW_KEEP) }));
    return { cuts, applied };
  },
  applyEvent: (e) => {
    const s = get();
    if (!acceptLive(e, s.streamPos)) return false;
    const applies = slicesFor(e.id, SLICES, s.cuts);
    const live = anyApplies(applies) ? reduceEvent(s, e, applies) : { tasks: s.tasks, hil: s.hil, quota: s.quota };
    set({ ...live, streamPos: e.id, lastEventId: resumeId(s.cuts, e.id), rawEvents: anyApplies(applies) ? [...s.rawEvents, e].slice(-RAW_KEEP) : s.rawEvents });
    return true;
  },
  // errors stay long enough to be read; a click dismisses any toast
  toast: (text, kind = 'info') => { const id = ++toastId; set((s) => ({ toasts: [...s.toasts, { id, text, kind }] })); setTimeout(() => get().dismissToast(id), kind === 'error' ? 20000 : 5000); },
  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
}));
