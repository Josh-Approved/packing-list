/**
 * Only a real key pairs a trip.
 *
 * A sharing key has always been 32 random bytes written as base64. A link can
 * arrive damaged (cut off by a chat app, retyped, or made up), and a damaged
 * key must stop at the door: no trip is added, nothing already on the phone is
 * touched, and every other shared trip keeps saving and syncing. The same goes
 * for a damaged key that is somehow already in the store.
 */

// The transport opens WebSockets and pulls in pure-ESM @noble/*; the engine
// gets a recording fake through __setTransportFactory instead.
jest.mock('../transport', () => ({
  DropBoxTransport: class {
    start() {}
    publish() {}
    publishStored() {}
    close() {}
  },
  RELAYS: [],
}));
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

import { useTripsStore } from '../../store/trips';
import { saveTrip } from '../../store/db';
import { channelId, newSecret, open, seal } from '../crypto';
import { buildShareLink, makeShareIdentity, parseShareLink } from '../share';
import { serializeCurrent, clear as clearLog } from '../../feedback/log';
import {
  startSyncEngine,
  stopSyncEngine,
  flushSyncEngine,
  __setTransportFactory,
  type EngineTransport,
} from '../index';
import { applyTripInfo, type Trip, type TripItem } from '../../data/trip';

/** Bytes 0..31: a valid key whose text is fixed, so near misses are too. */
const KEY = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=';
/** The same 32 bytes spelled with different spare bits at the end. */
const KEY_OTHER_SPELLING = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh9=';

const base64 = (bytes: number) => Buffer.alloc(bytes, 7).toString('base64');

const DAMAGED: [string, string][] = [
  ['the last character is missing', KEY.slice(0, -1)],
  ['the last four characters are missing', KEY.slice(0, -4)],
  ['only the first half arrived', KEY.slice(0, 20)],
  ['words instead of a key', 'this-is-not-a-real-key'],
  ['a full stop was picked up after it', `${KEY}.`],
  ['a space got into the middle', `${KEY.slice(0, 20)} ${KEY.slice(20)}`],
  ['the web-safe spelling of base64', base64(32).slice(0, 40) + '-_c='],
  ['one byte short', base64(31)],
  ['one byte long', base64(33)],
  ['twice as long', base64(64)],
  ['a second spelling of a real key', KEY_OTHER_SPELLING],
  ['extremely long', 'A'.repeat(6_000)],
];

class FakeTransport implements EngineTransport {
  sent: string[] = [];
  started = false;
  constructor(
    public channel: string,
    public onMessage: (ct: string) => void
  ) {}
  start() {
    this.started = true;
  }
  publish(ct: string) {
    this.sent.push(ct);
  }
  publishStored() {}
  close() {}
}

let created: FakeTransport[];
let restore: () => void;
const transportFor = (secret: string) => created.find((t) => t.channel === channelId(secret));

const savedIds = () => (saveTrip as jest.Mock).mock.calls.map(([t]) => (t as Trip).id);
const tripNamed = (name: string) => useTripsStore.getState().trips.find((t) => t.name === name)!;

let seq = 0;
function item(name: string): TripItem {
  seq += 1;
  const at = Date.now();
  return {
    id: `c${seq}`,
    name,
    category: 'Gear',
    quantity: 1,
    assigneeId: 'shared',
    packed: false,
    source: 'custom',
    addedAt: at,
    updatedAt: at,
  };
}

function shared(name: string, secret: string): Trip {
  const at = Date.now();
  seq += 1;
  return {
    id: `t${seq}`,
    ...applyTripInfo({
      name,
      duration: 3,
      typeIds: [],
      canDoLaundry: false,
      laundryIntervalDays: 4,
      thoroughness: 'normal',
    }),
    nameUpdatedAt: at,
    packers: [{ id: 'me', name: 'Me' }],
    items: [item('Tent')],
    shareIdentity: { secret, createdAt: at },
    createdAt: at,
    updatedAt: at,
  };
}

function add(trip: Trip, name: string): void {
  useTripsStore.getState().updateTrip(trip.id, (t) => ({ ...t, items: [...t.items, item(name)] }));
}

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['Date'] });
  created = [];
  restore = __setTransportFactory((channel, onMessage) => {
    const t = new FakeTransport(channel, onMessage);
    created.push(t);
    return t;
  });
  useTripsStore.setState({ trips: [], hydrated: true });
  (saveTrip as jest.Mock).mockClear();
  clearLog();
});
afterEach(() => {
  try {
    stopSyncEngine();
  } finally {
    restore();
    jest.useRealTimers();
  }
});

describe('every link that ever shipped still pairs', () => {
  // A few keys, so ones containing + / and = are covered.
  const keys = [KEY, ...Array.from({ length: 40 }, () => newSecret())];

  test('app links (every version so far)', () => {
    for (const k of keys)
      expect(parseShareLink(`packinglist://join?s=${encodeURIComponent(k)}`)).toBe(k);
  });

  test('whatever this version sends', () => {
    for (const k of [...keys, makeShareIdentity().secret])
      expect(parseShareLink(buildShareLink(k))).toBe(k);
  });

  test('a link a chat app added its own extras to', () => {
    const s = encodeURIComponent(KEY);
    expect(parseShareLink(`packinglist://join?utm_source=x&s=${s}`)).toBe(KEY);
    expect(parseShareLink(`packinglist://join?s=${s}&utm_source=x`)).toBe(KEY);
  });

  test('joining with a real key adds one shared trip, saves it, and opens its channel', () => {
    startSyncEngine();
    const id = useTripsStore.getState().joinShared(KEY);
    expect(useTripsStore.getState().trips.map((t) => t.id)).toEqual([id]);
    expect(savedIds()).toContain(id);
    expect(transportFor(KEY)?.started).toBe(true);
    // Tapping the same link again opens the same trip.
    expect(useTripsStore.getState().joinShared(KEY)).toBe(id);
    expect(useTripsStore.getState().trips).toHaveLength(1);
  });
});

describe('a damaged link', () => {
  // With a full stop after it the key itself is whole: see share.test.ts.
  test.each(DAMAGED.filter(([, bad]) => !bad.startsWith(KEY)))('is not read as a share link: %s', (_label, bad) => {
    expect(parseShareLink(`packinglist://join?s=${encodeURIComponent(bad)}`)).toBeNull();
  });

  // The store is the last door, whoever calls it.
  test.each(DAMAGED)('adds no trip and saves nothing: %s', (_label, bad) => {
    const mine = shared('Camping', newSecret());
    useTripsStore.setState({ trips: [mine], hydrated: true });
    startSyncEngine();

    let id: unknown;
    expect(() => {
      id = useTripsStore.getState().joinShared(bad);
    }).not.toThrow();

    expect(id).toBeFalsy();
    expect(useTripsStore.getState().trips).toEqual([mine]);
    expect(savedIds()).toEqual([]);
  });

  test('leaves the other trips saving and syncing', () => {
    const secret = newSecret();
    const mine = shared('Camping', secret);
    useTripsStore.setState({ trips: [mine], hydrated: true });
    startSyncEngine();
    try {
      useTripsStore.getState().joinShared('this-is-not-a-real-key');
    } catch {
      /* covered above; what matters here is what happens next */
    }

    // The person carries on: packs something, then the app goes to the background.
    expect(() =>
      useTripsStore.getState().updateTrip(mine.id, (t) => ({
        ...t,
        items: t.items.map((it) => ({ ...it, packed: true })),
      }))
    ).not.toThrow();
    expect(savedIds()).toContain(mine.id);
    jest.advanceTimersByTime(700);
    const last = transportFor(secret)?.sent.at(-1);
    expect(JSON.parse(open(secret, last as string) as string).items[0].packed).toBe(true);
  });
});

describe('a trip already paired with a key this version would not make', () => {
  // Up to 1.0.15 a link cut at the right place still paired two phones, and
  // both have synced with what was left of the key ever since.
  const SHORT = [KEY.slice(0, 40), KEY.slice(0, 20), base64(3), base64(16), base64(31), base64(33), base64(64), KEY_OTHER_SPELLING];

  test.each(SHORT)('keeps saving, sending and receiving: %#', (short) => {
    const mine = shared('Camping', short);
    useTripsStore.setState({ trips: [mine], hydrated: true });
    startSyncEngine();
    const t = transportFor(short)!;
    expect(t.started).toBe(true);

    add(mine, 'Stove');
    jest.advanceTimersByTime(700);
    const sent = JSON.parse(open(short, t.sent.at(-1)!)!) as Trip;
    expect(sent.items.map((it) => it.name)).toEqual(['Tent', 'Stove']);

    t.onMessage(seal(short, JSON.stringify({ ...sent, id: 'theirs', items: [...sent.items, item('Lantern')] })));
    expect(tripNamed('Camping').items.map((it) => it.name)).toEqual(['Tent', 'Stove', 'Lantern']);
    expect(tripNamed('Camping').shareIdentity!.secret).toBe(short);
    expect((saveTrip as jest.Mock).mock.calls.at(-1)![0].shareIdentity.secret).toBe(short);
    expect(serializeCurrent()).not.toContain(short);
  });

  test('is not paired with a new key by its share button', () => {
    const mine = shared('Camping', SHORT[0]);
    useTripsStore.setState({ trips: [mine], hydrated: true });
    expect(useTripsStore.getState().shareTrip(mine.id)).toBe(SHORT[0]);
    expect(useTripsStore.getState().trips).toEqual([mine]);
  });

  test('a new link with a key like that is still refused', () => {
    for (const short of SHORT) {
      expect(parseShareLink(buildShareLink(short))).toBeNull();
      expect(useTripsStore.getState().joinShared(short)).toBeNull();
    }
    expect(useTripsStore.getState().trips).toEqual([]);
  });
});

describe('a damaged key already in the store', () => {
  const first = newSecret();
  const last = newSecret();
  const boot = (bad: string) => {
    useTripsStore.setState({
      trips: [shared('First', first), shared('Damaged', bad), shared('Last', last)],
      hydrated: true,
    });
    startSyncEngine();
  };

  test.each([
    ['not base64', 'this-is-not-a-real-key'],
    ['the last character is missing', KEY.slice(0, -1)],
    ['not text at all', 5 as unknown as string],
  ])('every other shared trip still connects: %s', (_label, bad) => {
    expect(() => boot(bad)).not.toThrow();
    expect(transportFor(first)?.started).toBe(true);
    expect(transportFor(last)?.started).toBe(true);
    expect(serializeCurrent()).not.toContain('failed'); // it was passed over, not tried
  });

  test('edits to the other trips still go out, and messages still come in', () => {
    try {
      boot('this-is-not-a-real-key');
    } catch {
      /* covered above */
    }
    const trip = tripNamed('Last');
    expect(() => add(trip, 'Stove')).not.toThrow();
    jest.advanceTimersByTime(700);
    const t = transportFor(last);
    const sent = (t?.sent ?? []).map((ct) => JSON.parse(open(last, ct) as string));
    expect(sent.some((m) => m.items?.some((it: { name: string }) => it.name === 'Stove'))).toBe(true);

    const remote = { ...trip, id: 'theirs', items: [...trip.items, item('Lantern')] };
    t!.onMessage(seal(last, JSON.stringify(remote)));
    const names = tripNamed('Last').items.map((i) => i.name);
    expect(names).toEqual(expect.arrayContaining(['Stove', 'Lantern']));
  });

  test('that trip itself can still be edited, and shared again with a working key', () => {
    try {
      boot('this-is-not-a-real-key');
    } catch {
      /* covered above */
    }
    const damaged = tripNamed('Damaged');
    expect(() => add(damaged, 'Stove')).not.toThrow();
    expect(savedIds()).toContain(damaged.id);
    const secret = useTripsStore.getState().shareTrip(damaged.id)!;
    expect(parseShareLink(buildShareLink(secret))).toBe(secret);
    expect(transportFor(secret)?.started).toBe(true);
  });

  test('going to the background does not throw', () => {
    try {
      boot('this-is-not-a-real-key');
    } catch {
      /* covered above */
    }
    expect(() => flushSyncEngine()).not.toThrow();
  });

  test('the damaged key is never written to the diagnostic log', () => {
    try {
      boot('this-is-not-a-real-key');
    } catch {
      /* covered above */
    }
    expect(serializeCurrent()).not.toContain('this-is-not-a-real-key');
  });
});
