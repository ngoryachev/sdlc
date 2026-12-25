import type { MessageFrame, SdlcEvent, SseHello } from '@sdlc/shared';
import { api } from './api.js';
import { useStore } from './store.js';
import { notifyHil } from './notify.js';
import { bufferEvent, decideOnHello, shouldNotifyHil } from './eventSync.js';

type MsgListener = (m: MessageFrame) => void;
const msgListeners = new Set<MsgListener>();
export function onMessageFrame(l: MsgListener): () => void { msgListeners.add(l); return () => msgListeners.delete(l); }

const EVENT_TYPES = ['task.created', 'task.status', 'task.updated', 'task.cost', 'task.worktree', 'task.branch', 'task.docker', 'phase.started', 'phase.progress', 'phase.finished', 'phase.paused', 'phase.resumed', 'hil.requested', 'hil.answered', 'hil.expired', 'hil.reminder', 'git.committed', 'git.pushed', 'git.pr_created', 'git.merged', 'notifier.sent', 'notifier.error', 'engine.warning', 'engine.error', 'claude.quota'];

let es: EventSource | null = null;
let started = false;
/** Bumped per connection: a load or frame of an older connection is ignored. */
let generation = 0;
/** False until a snapshot has loaded, and again when a load was cut short or failed: the next connection reloads. */
let synced = false;

/**
 * One EventSource for the whole app.
 *
 * Sync connect (first start, or the state cannot be trusted): open the stream at the current last event id, wait for
 * `hello`, then load the snapshot while buffering events, apply the buffered events past each slice's cut, and go
 * live. The stream delivers every event after the id it opened at, and both cuts are read after `hello`, so the
 * buffer plus the live stream hold every event the snapshot lacks; the cuts keep out every event it already has.
 *
 * Catch-up connect (a reconnect over a loaded state): open at `lastEventId` and apply the replay like live events;
 * the cut and dedupe filters stay on. If `hello.truncated`, the replay leaves events out: reload instead.
 */
export function startEventStream() {
  if (started) return; started = true;
  const store = () => useStore.getState();

  const fail = (gen: number) => {
    if (gen !== generation) return;
    generation++;   // whatever the dead connection still had running is stale now
    store().setConn('offline');
    es?.close(); es = null;
    fetch('/api/health').then(() => fetch('/api/config')).then((r) => { if (r.status === 401) store().setConn('unauthorized'); }).catch(() => {});
    setTimeout(connect, 2000);
  };

  const connect = async () => {
    const gen = ++generation;
    const mustSync = !synced;
    store().setConn('connecting');
    let since: number;
    if (mustSync) {
      // open at the newest event: the snapshot loaded after `hello` has everything up to it, no old replay needed
      try { since = (await api.eventsLast()).id; } catch { fail(gen); return; }
      if (gen !== generation) return;
    } else since = store().lastEventId;

    const src = new EventSource(`/api/events?since=${since}`);
    es = src;
    let mode: 'buffering' | 'live' = 'buffering';
    let buffer: SdlcEvent[] = [];
    let helloLastId = Number.POSITIVE_INFINITY;   // nothing notifies before hello

    const live = (e: SdlcEvent) => {
      const cut = store().cuts.hil;
      if (store().applyEvent(e) && shouldNotifyHil(e, { helloLastId, cut })) notifyHil(e);
    };

    src.onopen = () => { if (gen === generation) store().setConn('live'); };
    src.onerror = () => fail(gen);
    src.addEventListener('hello', (ev) => {
      if (gen !== generation) return;
      const hello = JSON.parse((ev as MessageEvent).data) as SseHello;
      helloLastId = hello.lastId;
      if (decideOnHello(hello, { mustSync }) === 'catchup') {
        mode = 'live';
        const b = buffer; buffer = [];
        for (const e of b) live(e);
        return;
      }
      // sync: this connection's replay (if any) is superseded by the snapshot, which is read after this point
      synced = false;
      store().loadAll(() => {
        if (gen !== generation) return null;
        const b = buffer; buffer = []; mode = 'live';
        return b;
      }).then((res) => {
        if (!res) return;
        synced = true;
        for (const e of res.applied) if (shouldNotifyHil(e, { helloLastId, cut: res.cuts.hil })) notifyHil(e);
      }).catch(() => fail(gen));
    });
    src.addEventListener('message', (ev) => { if (gen !== generation) return; const m = JSON.parse((ev as MessageEvent).data) as MessageFrame; for (const l of msgListeners) l(m); });
    for (const t of EVENT_TYPES) src.addEventListener(t, (ev) => {
      if (gen !== generation) return;
      const e = JSON.parse((ev as MessageEvent).data) as SdlcEvent;
      if (mode === 'buffering') buffer = bufferEvent(buffer, e);
      else live(e);
    });
  };
  void connect();
}
