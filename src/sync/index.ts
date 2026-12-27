/**
 * Sync engine — wires the store to the drop-box transport.
 *
 * For every trip that has a share identity it keeps one transport open,
 * publishes the (encrypted) whole trip when it changes locally, and merges
 * anything that arrives. The merge is conflict-free, so this can be
 * best-effort: a missed message re-converges on the next publish.
 *
 * Durable by construction: the channel is derived from the persistent
 * per-trip secret, so a paired trip reconnects forever with nothing from the
 * user ("pair once, synced forever"). Devices have different local trip ids;
 * the shared secret — not the id — is the join key.
 *
 * STORE-AND-FORWARD (ported from defect grocery-list-20261018-1). State is
 * DEPOSITED in the drop box as a replaceable event (transport.publishStored:
 * one slot per device per channel, relays keep the latest copy), so a phone
 * that opens hours or days later receives what its partner left without the
 * partner being online. Before this, state rode an ephemeral event and a shared
 * trip only synced while BOTH apps were open at the same moment. There is one
 * slot: `trip` (this trip's full state). Only the hello stays live-only — it
 * means "I am here now" and must never occupy a slot.
 *
 * PARTNERS STILL ON 1.0.14 OR EARLIER. Those versions subscribe to the live
 * event kind only, so a deposit never reaches them, even with both apps open.
 * Every state send therefore goes out twice: live, then deposited (sendState).
 * Two phones rarely update on the same day, and without the live copy the one
 * that updates first goes silent for the other.
 *
 * COLD-START, BOTH ONLINE. The deposit covers the partner-is-closed case; the
 * "hello" handshake still covers the partner-is-open-right-now case: on each
 * (re)connect a device announces itself; any peer that hears a hello
 * force-republishes its current full state, so the newcomer converges within
 * seconds instead of waiting for an edit. Hello carries no trip data; old app
 * versions ignore it.
 *
 * Merge correctness across skewed device clocks is handled by the logical clock
 * (see ./clock.ts); `mergeRemoteTrip` folds the peer's timestamps in before
 * merging.
 *
 * NOTHING RECEIVED IS TRUSTED. The transport checks the frame, ./validate.ts
 * checks what was inside it, and `contained` keeps a failure in one message or
 * one trip from touching any other trip, or the save that was about to follow.
 *
 * NOT DEVICE-VERIFIED end-to-end (see transport.ts / crypto.ts headers).
 */

import { needsTime, tripToSend, useTripsStore } from '../store/trips';
import { errorKind } from '../store/safety';
import type { Trip } from '../data/trip';
import { authorSeed, channelId, newSecret, seal, open } from './crypto';
import { logEvent, logWarn } from '../feedback/log';
import { canSyncWith } from './share';
import { DropBoxTransport } from './transport';
import { receivedTrip } from './validate';
import {
  markConnected,
  markDelivered,
  markReceived,
  markSent,
  dropStatus,
} from './status';

/** A control message asking peers to re-publish their current state. Encrypted
 *  like everything else; distinguished from a state message by `_sync` (a state
 *  message is a bare Trip, which has `shareIdentity` and no `_sync`).
 *
 *  It also asks the time. The peer answers `{ _sync: 'time', ask, at }`, with
 *  `ask` repeated so that an old answer sent again counts for nothing. Versions
 *  up to 1.0.15 ignore the question, and the answer. */
const hello = (ask: string) => JSON.stringify({ _sync: 'hello', ask });
/** The longest question answered. Ours are 44 characters. */
const MAX_ASK_CHARS = 64;
/** Don't re-announce more than this often per channel (relays may report
 *  several sockets opening near-simultaneously). */
const HELLO_DEBOUNCE_MS = 3000;

/** The slice of DropBoxTransport the engine drives. Named so a test can inject
 *  a fake (see __setTransportFactory) — the production transport is created and
 *  torn down entirely inside this module, so the wiring is otherwise unreachable. */
export interface EngineTransport {
  start(): void;
  /** Live only (forwarded to peers listening now, stored nowhere). */
  publish(ciphertext: string): void;
  /** Deposited: the drop box keeps this device's latest copy of `slot` for
   *  anyone who connects later — and fans it out live too. */
  publishStored(ciphertext: string, slot: string): void;
  close(): void;
}

type TransportFactory = (
  channel: string,
  onMessage: (ciphertext: string, at?: number) => void,
  onReconnect: () => void,
  onStatus: (openRelays: number) => void,
  onPublishResult?: (delivered: boolean, reason: string) => void,
  seed?: Uint8Array
) => EngineTransport;

let makeTransport: TransportFactory = (
  channel,
  onMessage,
  onReconnect,
  onStatus,
  onPublishResult,
  seed
) =>
  new DropBoxTransport(channel, onMessage, onReconnect, onStatus, onPublishResult, seed);

/** TEST-ONLY seam: swap the transport factory (e.g. for a recording fake) and
 *  get back a restore fn. Production never calls this. */
export function __setTransportFactory(factory: TransportFactory): () => void {
  const prev = makeTransport;
  makeTransport = factory;
  return () => {
    makeTransport = prev;
  };
}

interface Channel {
  transport: EngineTransport;
  lastSent: string;
  timer: ReturnType<typeof setTimeout> | null;
  lastHelloAt: number;
  /** The question in our last hello, until it is answered. */
  asked: string;
}

const channels = new Map<string, Channel>();
let unsub: (() => void) | null = null;

/** The trip's key, if it has one that can work. */
function sharedSecret(t: Trip): string | undefined {
  const secret = t.shareIdentity?.secret;
  return canSyncWith(secret) ? secret : undefined;
}

/** Do one step of sync work so that a failure stays inside it. Every way in
 *  from outside (a socket, a timer, the store, a screen) goes through here:
 *  sync is best-effort and the next publish re-converges, but an error thrown
 *  back at the store or a timer could stop a save or close the app. */
function contained(step: string, work: () => void): void {
  try {
    work();
  } catch (err) {
    logWarn('sync', `${step} failed`, { error: errorKind(err) });
  }
}

/** A short handle for a shared trip in the diagnostic log. NEVER the secret —
 *  this is a prefix of the channel id, which is already public on the relay, so
 *  it correlates two paired devices' logs without revealing the key or anything
 *  on the trip. ("Both phones say connected but only one ever received" is the
 *  single hardest shared-trip report to answer without this.) */
function chTag(secret: string): string {
  return channelId(secret).slice(0, 8);
}

/** @param deviceSalt this device's own local id for the trip — devices never
 *  share one, so it makes the relay signing key (and so the stored slot) per
 *  device without persisting anything new. */
function ensureChannel(secret: string, deviceSalt: string): Channel {
  let ch = channels.get(secret);
  if (ch) return ch;
  const transport = makeTransport(
    channelId(secret),
    (ct, at) => contained('reading a message', () => receive(secret, ct, at)),
    () => onReconnect(secret),
    (openRelays) => {
      logEvent('sync', openRelays > 0 ? 'connected' : 'offline', {
        ch: chTag(secret),
        relays: openRelays,
      });
      markConnected(secret, openRelays > 0);
    },
    (delivered) => {
      // A send nobody accepted: the socket is up, but what we just published
      // never left the device — the exact shape of "I packed it and the other
      // phone never saw it", and until now the one sync outcome that left no
      // trace at all. The relay's `reason` is deliberately NOT logged: it is
      // free text from a third party, and every field in this log is a scalar
      // we control.
      if (!delivered) {
        logWarn('sync', 'publish was not delivered', { ch: chTag(secret), delivered: false });
      }
      markDelivered(secret, delivered);
    },
    authorSeed(secret, deviceSalt)
  );
  ch = { transport, lastSent: '', timer: null, lastHelloAt: 0, asked: '' };
  channels.set(secret, ch);
  transport.start();
  return ch;
}

/** Handle one decrypted peer message: a hello (→ re-publish our state) or a
 *  state copy (→ merge it). `at` is when the peer published it — for a slot
 *  replayed from the drop box that can be days ago, and that is what "last
 *  heard from the other phone" must say. */
function receive(secret: string, ct: string, at?: number): void {
  const heardAt = at ?? Date.now();
  const json = open(secret, ct);
  if (!json) {
    // Undecryptable on a channel we hold the key for: a partner on a different
    // build, or a genuinely corrupt frame. Silent until now, and indistinguishable
    // from "nothing ever arrived" — the two need very different answers.
    logWarn('sync', 'could not decrypt a message', { ch: chTag(secret) });
    return;
  }
  let obj: unknown;
  try {
    obj = JSON.parse(json);
  } catch {
    return; // malformed — next publish re-converges
  }
  if (obj && typeof obj === 'object') {
    const sync = (obj as { _sync?: string })._sync;
    if (sync === 'hello') {
      // A newcomer: re-publish our state so they converge.
      answerTime(secret, (obj as { ask?: unknown }).ask);
      forcePublish(secret);
      if (needsTime()) sendHello(secret);
      return;
    }
    if (sync === 'time') {
      const { ask, at: theirTime } = obj as { ask?: unknown; at?: unknown };
      const ch = channels.get(secret);
      if (!ch || !ch.asked || ask !== ch.asked) return;
      ch.asked = '';
      if (typeof theirTime === 'number' && Number.isFinite(theirTime))
        useTripsStore.getState().heardTime(theirTime);
      return;
    }
  }
  const remote = receivedTrip(obj);
  if (remote !== obj) logUnusable(secret);
  if (remote?.shareIdentity?.secret === secret) {
    // mergeRemoteTrip folds the remote clock in before merging (see clock.ts).
    logEvent('sync', 'received trip state', {
      ch: chTag(secret),
      items: remote.items.length,
    });
    useTripsStore.getState().mergeRemoteTrip(remote);
    markReceived(secret, heardAt);
  }
}

/** Some or all of a message was left out or repaired. Says so, never what. */
function logUnusable(secret: string): void {
  logWarn('sync', 'part of a message could not be used', { ch: chTag(secret) });
}

/** On (re)connect, both PUSH our current state (so a peer already online
 *  converges to our latest) and PULL via hello (so peers push us theirs). Both
 *  directions are needed: hello alone only fetches, so a device that reconnects
 *  while its partner is already online would never re-share its own state. */
function onReconnect(secret: string): void {
  contained('sending a trip', () => forcePublish(secret));
  contained('saying hello', () => sendHello(secret));
}

/** Announce ourselves so a peer re-publishes its current state. Debounced. */
function sendHello(secret: string): void {
  const ch = channels.get(secret);
  if (!ch) return;
  const t = Date.now();
  if (t - ch.lastHelloAt < HELLO_DEBOUNCE_MS) return;
  ch.lastHelloAt = t;
  ch.asked = newSecret();
  ch.transport.publish(seal(secret, hello(ch.asked)));
}

/** Tell a peer that asked what time it is here. */
function answerTime(secret: string, ask: unknown): void {
  if (typeof ask !== 'string' || ask === '' || ask.length > MAX_ASK_CHARS) return;
  const answer = JSON.stringify({ _sync: 'time', ask, at: Date.now() });
  channels.get(secret)?.transport.publish(seal(secret, answer));
}

/** Send one copy of our full state both ways: live, for a partner on 1.0.14 or
 *  earlier (they hear nothing else), and deposited, for a partner who opens
 *  later. An up-to-date partner that is online gets both; the second merges to
 *  nothing. The deposit goes last so its accepted/refused answer is normally
 *  the one the status bar ends on. */
function sendState(ch: Channel, secret: string, payload: string): void {
  const ct = seal(secret, payload);
  ch.lastSent = payload;
  ch.transport.publish(ct);
  ch.transport.publishStored(ct, 'trip');
  markSent(secret, Date.now());
}

/** Deposit our current full state immediately, bypassing the change-dedupe —
 *  used to answer a peer's hello (its copy may be empty/stale even though ours
 *  hasn't changed since we last sent) and on every (re)connect, so the drop
 *  box always holds this device's latest copy. */
function forcePublish(secret: string): void {
  const ch = channels.get(secret);
  if (!ch) return;
  const trip = useTripsStore
    .getState()
    .trips.find((t) => sharedSecret(t) === secret);
  if (!trip) return;
  // Cancel any pending debounced publish: it captured an OLDER snapshot.
  if (ch.timer) {
    clearTimeout(ch.timer);
    ch.timer = null;
  }
  sendState(ch, secret, JSON.stringify(tripToSend(trip)));
}

function publish(secret: string, trip: Trip): void {
  const ch = ensureChannel(secret, trip.id);
  const payload = JSON.stringify(tripToSend(trip));
  if (payload === ch.lastSent) return; // nothing changed since last send
  if (ch.timer) clearTimeout(ch.timer);
  ch.timer = setTimeout(() => contained('sending a trip', () => sendState(ch, secret, payload)), 700);
}

/** Force an immediate full exchange for one shared trip (the UI's manual
 *  "resync" affordance): push our state and ask peers for theirs. */
export function resyncNow(secret: string): void {
  onReconnect(secret);
}

function reconcile(trips: Trip[]): void {
  const live = new Set<string>();
  for (const t of trips) {
    const secret = sharedSecret(t);
    if (!secret) continue;
    live.add(secret);
    contained('sending a trip', () => publish(secret, t));
  }
  // Close channels for trips that are gone / no longer shared.
  for (const [secret, ch] of channels) {
    if (!live.has(secret)) {
      if (ch.timer) clearTimeout(ch.timer);
      channels.delete(secret);
      contained('closing a channel', () => ch.transport.close());
      dropStatus(secret);
    }
  }
}

/** Start once after the store has hydrated (App.tsx). Idempotent. */
export function startSyncEngine(): void {
  if (unsub) return;
  reconcile(useTripsStore.getState().trips);
  unsub = useTripsStore.subscribe((state) => reconcile(state.trips));
}

/** Push current state immediately on every channel, skipping the debounce.
 *  Call when the app is about to background: the 700ms publish debounce would
 *  otherwise be suspended mid-wait, so a change made right before switching
 *  apps never leaves the device. Best-effort — sockets may be closing. */
export function flushSyncEngine(): void {
  for (const secret of channels.keys()) {
    const ch = channels.get(secret);
    if (ch?.timer) {
      clearTimeout(ch.timer);
      ch.timer = null;
    }
    contained('sending a trip', () => forcePublish(secret));
  }
}

export function stopSyncEngine(): void {
  if (unsub) {
    unsub();
    unsub = null;
  }
  for (const ch of channels.values()) {
    if (ch.timer) clearTimeout(ch.timer);
    contained('closing a channel', () => ch.transport.close());
  }
  channels.clear();
}
