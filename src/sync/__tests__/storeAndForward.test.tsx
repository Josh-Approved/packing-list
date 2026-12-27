/**
 * Regression — a shared trip only synced while BOTH phones had the app open at
 * the same moment (the shared-trip port of grocery-list defect
 * grocery-list-20261018-1).
 *
 * As shipped, trip state left the device only as an ephemeral relay event
 * (kind 20001 — relays forward it to whoever is listening right now and keep
 * nothing), and the cold-start "hello" handshake only works if a live partner
 * answers it. So an item packed while the other phone was closed was never
 * delivered: it sat on the packing phone until both apps happened to be open
 * together. Store-and-forward fixes it: the engine now DEPOSITS its latest
 * full state in the drop box as a replaceable event (kind 30078, one slot per
 * channel + author), relays keep the latest copy, and a device that connects
 * later REQUESTS those slots on open — no partner needed.
 *
 * Three layers:
 *   • Engine (fake transport + fake drop box): device A edits with B offline,
 *     A closes, B opens ALONE → B has A's edit. A hello is never deposited (it
 *     would overwrite the trip slot).
 *   • Transport (REAL DropBoxTransport over fake WebSockets): the stored
 *     filter is requested on open, deposits are kind-30078 replaceable events
 *     under a stable per-device author, a replayed slot from the partner is
 *     delivered with its publish time, our own slot is skipped.
 *   • Status bar: "Connected" means the drop boxes are reachable, NOT that the
 *     partner is there — the bar now says when the other phone was last heard
 *     from, so the two can never be confused again.
 */

jest.mock('expo-font', () => ({
  useFonts: () => [true, null],
  isLoaded: () => true,
  loadAsync: () => Promise.resolve(),
}));
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);
jest.mock('../../store/db', () => ({
  loadAllTrips: jest.fn(async () => []),
  saveTrip: jest.fn(async () => {}),
  deleteTripFromDb: jest.fn(async () => {}),
  getAppSetting: jest.fn(async () => null),
  setAppSetting: jest.fn(async () => {}),
}));
jest.mock('../../storage/kv', () => ({
  getSyncMeta: jest.fn(async () => null),
  setSyncMeta: jest.fn(async () => {}),
}));
// @noble/* is pure ESM (jest doesn't transform it). The transport's wire
// protocol IS the SUT here, so stub only the crypto primitives: real sha256
// via node, a pubkey that is a pure function of the private key (so two
// transports built from the same seed share an author and two different seeds
// do not), and an inert signature (fake relays don't verify).
jest.mock('@noble/curves/secp256k1.js', () => ({
  schnorr: {
    getPublicKey: (priv: Uint8Array) => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { createHash } = require('crypto');
      return new Uint8Array(createHash('sha256').update(Buffer.from(priv)).digest());
    },
    sign: () => new Uint8Array(64).fill(9),
  },
}));
jest.mock('@noble/hashes/sha2.js', () => ({
  sha256: (data: Uint8Array) => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { createHash } = require('crypto');
    return new Uint8Array(createHash('sha256').update(Buffer.from(data)).digest());
  },
}));
jest.mock('@noble/hashes/utils.js', () => ({
  bytesToHex: (b: Uint8Array) => Buffer.from(b).toString('hex'),
  utf8ToBytes: (s: string) => new Uint8Array(Buffer.from(s, 'utf8')),
}));

import React from 'react';
import { render, screen, act, cleanup } from '@testing-library/react-native';

import { useTripsStore } from '../../store/trips';
import { channelId, newSecret, seal, open } from '../crypto';
import { DropBoxTransport, STORED_KIND, LIVE_KIND, STORED_WINDOW_S } from '../transport';
import { useSyncStatusStore, markConnected, markReceived } from '../status';
import {
  startSyncEngine,
  stopSyncEngine,
  __setTransportFactory,
  type EngineTransport,
} from '../index';
import { SyncStatusBar } from '../../components/SyncStatusBar';
import type { Trip, TripItem } from '../../data/trip';

const SECRET = newSecret();
const AT = 1_700_000_000_000;

function trip(id: string, items: TripItem[] = []): Trip {
  return {
    id,
    name: 'Greece',
    nameUpdatedAt: AT,
    duration: 5,
    typeIds: [],
    packers: [{ id: 'me', name: 'Me' }],
    items,
    createdAt: AT,
    updatedAt: AT,
    shareIdentity: { secret: SECRET, createdAt: AT },
  };
}
function item(id: string, updatedAt = AT): TripItem {
  return {
    id,
    name: id,
    category: 'Clothing',
    quantity: 1,
    assigneeId: 'shared',
    packed: false,
    source: 'custom',
    addedAt: updatedAt,
    updatedAt,
  };
}

// ---------------------------------------------------------------------------
// Layer 1 — the engine deposits state and merges what the drop box replays
// ---------------------------------------------------------------------------

/** What a relay swarm holds for a channel: the latest deposit per slot per
 *  author. Ephemeral publishes are forwarded to whoever is listening and kept
 *  nowhere — exactly the public-relay contract. */
class FakeDropBox {
  stored = new Map<string, { ct: string; at: number; author: string }>();
}

/** The engine-facing transport, as a device would see it. `author` stands in
 *  for the per-device signing key; `start()` replays the other authors' slots
 *  the way the real transport does after its stored REQ. */
class FakeTransport implements EngineTransport {
  live: string[] = [];
  constructor(
    private box: FakeDropBox,
    public author: string,
    public channel: string,
    public onMessage: (ct: string, at?: number) => void,
    public onReconnect: () => void,
    public onStatus: (openRelays: number) => void
  ) {}
  start() {
    this.onStatus(1);
    for (const [key, rec] of this.box.stored) {
      if (key.startsWith(this.channel + ':') && rec.author !== this.author) {
        this.onMessage(rec.ct, rec.at);
      }
    }
    this.onReconnect();
  }
  publish(ct: string) {
    this.live.push(ct);
  }
  publishStored(ct: string, slot: string) {
    this.box.stored.set(`${this.channel}:${this.author}:${slot}`, {
      ct,
      at: Date.now(),
      author: this.author,
    });
  }
  close() {}
}

describe('engine store-and-forward', () => {
  let box: FakeDropBox;
  let device: string;
  let restore: () => void;
  let transports: FakeTransport[];

  beforeEach(() => {
    jest.useFakeTimers();
    box = new FakeDropBox();
    transports = [];
    restore = __setTransportFactory((channel, onMessage, onReconnect, onStatus) => {
      const t = new FakeTransport(box, device, channel, onMessage, onReconnect, onStatus);
      transports.push(t);
      return t;
    });
    useTripsStore.setState({ trips: [], hydrated: true });
    useSyncStatusStore.setState({ bySecret: {} });
  });
  afterEach(() => {
    stopSyncEngine();
    restore();
    jest.useRealTimers();
  });

  /** One phone's session: boot the engine over this phone's local copy. */
  function openAs(name: string, trips: Trip[]) {
    device = name;
    useTripsStore.setState({ trips, hydrated: true });
    startSyncEngine();
  }
  function closeApp() {
    stopSyncEngine();
    jest.advanceTimersByTime(5000);
  }

  test('A edits while B is closed, A closes, B opens ALONE → B has the edit', () => {
    // Phone A, alone: adds sunscreen. Its debounced publish fires; nobody is listening.
    openAs('A', [trip('a-local', [item('sunscreen', AT + 2000)])]);
    jest.advanceTimersByTime(700);
    closeApp();

    // Hours later, phone B opens — A is closed, no live partner, no hello answer.
    openAs('B', [trip('b-local', [])]);

    const b = useTripsStore.getState().trips[0];
    expect(b.id).toBe('b-local');
    expect(b.items.map((i) => i.id)).toEqual(['sunscreen']);
  });

  /** The trip copies a partner on 1.0.14 or earlier can hear. Those versions
   *  subscribe to kind 20001 only, so a deposit (kind 30078) never reaches them:
   *  whatever is not ALSO sent live does not exist as far as they know. */
  function heardByOldVersion(): Trip[] {
    return transports
      .flatMap((t) => t.live)
      .map((ct) => JSON.parse(open(SECRET, ct) as string))
      .filter((m) => m.shareIdentity && !m._sync);
  }

  test('a partner still on 1.0.14 gets an edit made while both apps are open', () => {
    openAs('A', [trip('a-local', [])]);
    jest.advanceTimersByTime(700);
    transports[0].live = [];

    useTripsStore.setState({ trips: [trip('a-local', [item('sunscreen', AT + 2000)])] });
    jest.advanceTimersByTime(700);

    expect(heardByOldVersion().map((t) => t.items.map((i) => i.id))).toEqual([['sunscreen']]);
  });

  test('a partner still on 1.0.14 that says hello is answered in a form it can hear', () => {
    openAs('A', [trip('a-local', [item('sunscreen')])]);
    jest.advanceTimersByTime(700);
    transports[0].live = [];

    transports[0].onMessage(seal(SECRET, JSON.stringify({ _sync: 'hello' })));

    expect(heardByOldVersion().map((t) => t.items.map((i) => i.id))).toEqual([['sunscreen']]);
  });

  test('the hello handshake is never deposited — it must not overwrite the trip slot', () => {
    openAs('A', [trip('a-local', [item('sunscreen')])]);
    jest.advanceTimersByTime(700);
    // onReconnect (fired by start) sent a hello; it must have gone out LIVE only.
    const decodedLive = transports[0].live.map((ct) => JSON.parse(open(SECRET, ct) as string));
    expect(decodedLive.some((m) => m._sync === 'hello')).toBe(true);
    expect(box.stored.size).toBeGreaterThan(0);
    for (const rec of box.stored.values()) {
      const m = JSON.parse(open(SECRET, rec.ct) as string);
      expect(m._sync === 'hello').toBe(false);
    }
  });

  test('"last heard from the other phone" is the time it deposited, not the time we read it', () => {
    jest.setSystemTime(new Date('2026-10-18T08:00:00Z'));
    openAs('A', [trip('a-local', [item('sunscreen')])]);
    jest.advanceTimersByTime(700);
    closeApp();

    jest.setSystemTime(new Date('2026-10-18T20:00:00Z'));
    openAs('B', [trip('b-local', [])]);

    // A deposited at 08:00 (its connect-time force-publish); B read it at 20:00.
    const at = useSyncStatusStore.getState().bySecret[SECRET]?.lastReceivedAt;
    expect(at).toBe(new Date('2026-10-18T08:00:00Z').getTime());
  });
});

// ---------------------------------------------------------------------------
// Layer 2 — the REAL transport speaks the replaceable-event protocol
// ---------------------------------------------------------------------------

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];
  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  receive(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  frames(): any[] {
    return this.sent.map((s) => JSON.parse(s));
  }
  events(): any[] {
    return this.frames().filter((m) => m[0] === 'EVENT').map((m) => m[1]);
  }
}

const realWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;
beforeAll(() => {
  (globalThis as { WebSocket?: unknown }).WebSocket = FakeWebSocket;
});
afterAll(() => {
  (globalThis as { WebSocket?: unknown }).WebSocket = realWebSocket;
});
beforeEach(() => {
  FakeWebSocket.instances = [];
});

describe('DropBoxTransport replaceable deposits (kind 30078)', () => {
  const seedA = new Uint8Array(32).fill(1);
  const seedB = new Uint8Array(32).fill(2);

  function openTransport(onMessage = jest.fn(), seed: Uint8Array = seedA) {
    const tr = new DropBoxTransport('chan/sf+1=', onMessage, jest.fn(), jest.fn(), jest.fn(), seed);
    tr.start();
    const ws = FakeWebSocket.instances[0];
    ws.open();
    return { tr, ws };
  }

  test('on open it REQs the live window AND the stored slots (wide since)', () => {
    const { tr, ws } = openTransport();
    const req = ws.frames().find((m) => m[0] === 'REQ');
    const filters = req.slice(2);
    const live = filters.find((f: any) => f.kinds?.includes(LIVE_KIND));
    const stored = filters.find((f: any) => f.kinds?.includes(STORED_KIND));
    expect(live?.['#t']).toEqual(['chan/sf+1=']);
    expect(stored?.['#t']).toEqual(['chan/sf+1=']);
    const now = Math.floor(Date.now() / 1000);
    expect(now - stored.since).toBeGreaterThanOrEqual(STORED_WINDOW_S - 5);
    expect(now - stored.since).toBeLessThanOrEqual(STORED_WINDOW_S + 5);
    tr.close();
  });

  test('publishStored emits a replaceable event addressed by channel + slot', () => {
    const { tr, ws } = openTransport();
    tr.publishStored('ct-1', 'trip');
    const ev = ws.events()[0];
    expect(ev.kind).toBe(STORED_KIND);
    expect(ev.tags).toEqual(expect.arrayContaining([['d', 'chan/sf+1=:trip'], ['t', 'chan/sf+1=']]));
    expect(ev.content).toBe('ct-1');
    tr.close();
  });

  test('two deposits in the same second never share a created_at (relays keep the newest)', () => {
    const { tr, ws } = openTransport();
    tr.publishStored('ct-1', 'trip');
    tr.publishStored('ct-2', 'trip');
    const [a, b] = ws.events();
    expect(b.created_at).toBeGreaterThan(a.created_at);
    tr.close();
  });

  test('the author is stable per seed: same seed → same pubkey, different seed → different', () => {
    const { tr: a1, ws: w1 } = openTransport();
    a1.publishStored('x', 'trip');
    a1.close();
    FakeWebSocket.instances = [];
    const { tr: a2, ws: w2 } = openTransport(jest.fn(), seedA);
    a2.publishStored('y', 'trip');
    a2.close();
    FakeWebSocket.instances = [];
    const { tr: b, ws: w3 } = openTransport(jest.fn(), seedB);
    b.publishStored('z', 'trip');
    b.close();
    expect(w1.events()[0].pubkey).toBe(w2.events()[0].pubkey);
    expect(w1.events()[0].pubkey).not.toBe(w3.events()[0].pubkey);
  });

  test('a replayed slot from the partner is delivered with ITS publish time; our own slot is not', () => {
    const onMessage = jest.fn();
    const { tr, ws } = openTransport(onMessage);
    tr.publishStored('mine', 'trip');
    const mine = ws.events()[0];

    // The relay replays our own slot (a cold start forgets its event ids).
    ws.receive(['EVENT', 'sub', { ...mine, id: 'replayed-own-id' }]);
    expect(onMessage).not.toHaveBeenCalled();

    // …and the partner's slot, deposited 3 hours ago.
    const at = Math.floor(Date.now() / 1000) - 3 * 3600;
    ws.receive([
      'EVENT',
      'sub',
      {
        id: 'partner-id',
        pubkey: 'f'.repeat(64),
        created_at: at,
        kind: STORED_KIND,
        tags: [['d', 'chan/sf+1=:trip'], ['t', 'chan/sf+1=']],
        content: 'theirs',
        sig: '',
      },
    ]);
    expect(onMessage).toHaveBeenCalledWith('theirs', at * 1000, undefined);
    tr.close();
  });

  test('a live ephemeral event still arrives (the both-online path is untouched)', () => {
    const onMessage = jest.fn();
    const { tr, ws } = openTransport(onMessage);
    ws.receive([
      'EVENT',
      'sub',
      {
        id: 'live-id',
        pubkey: 'e'.repeat(64),
        created_at: Math.floor(Date.now() / 1000),
        kind: LIVE_KIND,
        tags: [['t', 'chan/sf+1=']],
        content: 'hello-ct',
        sig: '',
      },
    ]);
    expect(onMessage).toHaveBeenCalledWith('hello-ct', expect.any(Number), expect.any(Number));
    tr.close();
  });
});

// ---------------------------------------------------------------------------
// Layer 3 — the status bar tells drop-box reachability and partner apart
// ---------------------------------------------------------------------------

describe('SyncStatusBar: connected ≠ partner present', () => {
  let restore: (() => void) | undefined;
  beforeEach(() => {
    useSyncStatusStore.setState({ bySecret: {} });
  });
  afterEach(() => {
    cleanup();
    stopSyncEngine();
    restore?.();
    restore = undefined;
    useTripsStore.setState({ trips: [], hydrated: true });
    useSyncStatusStore.setState({ bySecret: {} });
  });

  test('connected with nothing from the partner says so, and never claims the partner is there', async () => {
    await render(<SyncStatusBar secret={SECRET} />);
    await act(async () => markConnected(SECRET, true));
    expect(screen.getByText(/^Connected/)).toBeTruthy();
    expect(screen.getByText(/Nothing from the other phone yet/)).toBeTruthy();
  });

  test('a slot the partner deposited two days ago reads "Other phone seen 2 days ago"', async () => {
    // Phone A left its copy in the drop box two days ago and has not been back.
    const box = new FakeDropBox();
    const theirs = trip('a-local', [item('sunscreen', AT + 2000)]);
    box.stored.set(`${channelId(SECRET)}:A:trip`, {
      ct: seal(SECRET, JSON.stringify(theirs)),
      at: Date.now() - 2 * 86_400_000,
      author: 'A',
    });
    restore = __setTransportFactory(
      (channel, onMessage, onReconnect, onStatus) =>
        new FakeTransport(box, 'B', channel, onMessage, onReconnect, onStatus)
    );
    useTripsStore.setState({ trips: [trip('b-local', [])], hydrated: true });

    startSyncEngine();
    await render(<SyncStatusBar secret={SECRET} />);

    expect(useTripsStore.getState().trips[0].items.map((i) => i.id)).toEqual(['sunscreen']);
    expect(screen.getByText(/^Connected · Other phone seen 2 days ago/)).toBeTruthy();
  });

  test('an older replayed slot never rolls "last heard" backwards', () => {
    markReceived('bar-secret', 5000);
    markReceived('bar-secret', 2000);
    expect(useSyncStatusStore.getState().bySecret['bar-secret'].lastReceivedAt).toBe(5000);
  });
});
