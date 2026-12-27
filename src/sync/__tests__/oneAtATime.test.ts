/**
 * Two promises the sync engine and the store make to each other: a failure on
 * one trip's channel stays there, and what is done here after a message arrives
 * is dated after everything in it, however fast the sender's clock runs.
 */

jest.mock('../transport', () => ({ DropBoxTransport: class {}, RELAYS: [] }));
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
import { clear as clearLog, serializeCurrent } from '../../feedback/log';
import { channelId, newSecret, open, seal } from '../crypto';
import { MAX_SKEW_MS, _resetForTest as resetClock } from '../clock';
import { __setTransportFactory, flushSyncEngine, startSyncEngine, stopSyncEngine } from '../index';
import type { Trip, TripItem } from '../../data/trip';

const DAY = 24 * 3600 * 1000;
/** The real time: the clock reads it directly, so a pretend one would not reach it. */
const NOW = Date.now();

const item = (name: string, at: number, over: Partial<TripItem> = {}): TripItem => ({
  id: `c-${name}`,
  name,
  category: 'Gear',
  quantity: 1,
  assigneeId: 'shared',
  packed: false,
  source: 'custom',
  addedAt: at,
  updatedAt: at,
  ...over,
});
const trip = (id: string, secret: string, over: Partial<Trip> = {}): Trip => ({
  id,
  name: id,
  nameUpdatedAt: NOW - DAY,
  duration: 3,
  typeIds: [],
  packers: [{ id: 'me', name: 'Me' }],
  items: [item('Tent', NOW - DAY)],
  shareIdentity: { secret, createdAt: NOW - DAY },
  createdAt: NOW - DAY,
  updatedAt: NOW - DAY,
  ...over,
});
const store = () => useTripsStore.getState();
const tent = () => store().trips[0].items.find((it) => it.id === 'c-Tent')!;

/** What each channel was sent, and which one is broken in every way it can be. */
const sent = new Map<string, number>();
const receive = new Map<string, (ct: string) => void>();
const reconnect = new Map<string, () => void>();
/** Everything sent live, still sealed. */
const live: string[] = [];
let broken = '';
let restore: () => void;

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['Date'] });
  resetClock();
  clearLog();
  jest.clearAllMocks();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  for (const m of [sent, receive, reconnect]) m.clear();
  live.length = 0;
  broken = '';
  restore = __setTransportFactory((channel, onMessage, onReconnect) => {
    const work = () => {
      if (channel === broken) throw new Error('private words');
      sent.set(channel, (sent.get(channel) ?? 0) + 1);
    };
    receive.set(channel, onMessage);
    reconnect.set(channel, onReconnect);
    return { start() {}, publish: (ct: string) => (live.push(ct), work()), publishStored: work, close: work };
  });
});
afterEach(() => {
  try {
    stopSyncEngine();
  } finally {
    restore();
    jest.restoreAllMocks();
    jest.useRealTimers();
  }
});

describe('a channel that fails at everything', () => {
  test('costs its own trip some syncing, and nothing else', () => {
    const [bad, good] = [newSecret(), newSecret()];
    broken = channelId(bad);
    useTripsStore.setState({ trips: [trip('Broken', bad), trip('Fine', good)], hydrated: true });

    expect(() => {
      startSyncEngine();
      jest.advanceTimersByTime(700); // the first send
      for (const id of ['Broken', 'Fine']) store().updateTrip(id, (t) => ({ ...t, duration: 9 }));
      jest.advanceTimersByTime(700);
      for (const again of reconnect.values()) again();
      flushSyncEngine();
      store().deleteTrip('Broken'); // closes its channel
    }).not.toThrow();

    expect((saveTrip as jest.Mock).mock.calls.map(([t]) => t.id)).toEqual(['Broken', 'Fine']);
    expect(sent.get(channelId(good))).toBeGreaterThan(3);
    expect(serializeCurrent()).toContain('failed');
    expect(serializeCurrent()).not.toContain('private words');
  });

  test('a message whose saving fails does not reach the socket as an error', () => {
    const secret = newSecret();
    useTripsStore.setState({ trips: [trip('Greece', secret)], hydrated: true });
    startSyncEngine();
    (saveTrip as jest.Mock).mockImplementationOnce(() => {
      throw new Error('private words');
    });
    const theirs = trip('theirs', secret, { items: [item('Kite', NOW)] });
    expect(() => receive.get(channelId(secret))!(seal(secret, JSON.stringify(theirs)))).not.toThrow();
    expect(serializeCurrent()).not.toContain('private words');
  });
});

describe('dates from a phone whose clock runs fast', () => {
  const secret = newSecret();
  beforeEach(() => useTripsStore.setState({ trips: [trip('Greece', secret)], hydrated: true }));

  test.each<[string, (at: number) => Partial<Trip>]>([
    ['the trip', (at) => ({ updatedAt: at })],
    ['its name', (at) => ({ nameUpdatedAt: at })],
    ['an item', (at) => ({ items: [item('Tent', NOW - DAY, { updatedAt: at, quantity: 2 })] })],
    ['a check mark', (at) => ({ items: [item('Tent', NOW - DAY, { packed: true, packedUpdatedAt: at })] })],
    ['a deletion', (at) => ({ items: [item('Rope', NOW - DAY, { deletedAt: at })] })],
  ])('the next edit here is dated after what arrived: %s', (_label, newest) => {
    const at = NOW + DAY / 2;
    store().mergeRemoteTrip(trip('theirs', secret, newest(at)));
    store().updateTrip('Greece', (t) => ({
      ...t,
      items: t.items.map((it) => (it.id === 'c-Tent' ? { ...it, quantity: 5 } : it)),
    }));
    expect(tent().updatedAt).toBeGreaterThan(at);
    // And so it stays when the same message comes round again.
    store().mergeRemoteTrip(trip('theirs', secret, newest(at)));
    expect(tent().quantity).toBe(5);
  });

  test('a date years ahead is taken as one day ahead, as every version does', () => {
    const at = NOW + 400 * DAY;
    store().mergeRemoteTrip(
      trip('theirs', secret, { updatedAt: at, nameUpdatedAt: at, items: [item('Tent', NOW - DAY, { updatedAt: at, quantity: 2 })] })
    );
    expect(tent().quantity).toBe(2);
    for (const date of [tent().updatedAt, store().trips[0].updatedAt, store().trips[0].nameUpdatedAt]) {
      expect(date).toBeGreaterThanOrEqual(NOW + MAX_SKEW_MS);
      expect(date).toBeLessThanOrEqual(Date.now() + MAX_SKEW_MS);
    }
  });
});

describe('the time on the other phone', () => {
  const secret = newSecret();
  const read = () => live.map((ct) => JSON.parse(open(secret, ct)!));
  const hear = (o: object, key = secret) => receive.get(channelId(secret))!(seal(key, JSON.stringify(o)));
  const heard: number[] = [];
  beforeEach(() => {
    heard.length = 0;
    useTripsStore.setState({
      trips: [trip('Greece', secret)],
      hydrated: true,
      heardTime: (at) => heard.push(at),
    });
    startSyncEngine();
  });

  test('is given to a phone that asks', () => {
    hear({ _sync: 'hello', ask: 'q' });
    const answer = read().find((m) => m._sync === 'time');
    expect(answer.ask).toBe('q');
    expect(Math.abs(answer.at - Date.now())).toBeLessThan(1000);
  });

  test.each([[undefined], [''], [7], ['q'.repeat(65)]])('but not to one that asks %p', (ask) => {
    hear({ _sync: 'hello', ask });
    expect(read().filter((m) => m._sync === 'time')).toEqual([]);
    expect(read().length).toBeGreaterThan(0); // it still gets the trip
  });

  test('counts once, and only as the answer to the last question asked', () => {
    hear({ _sync: 'time', ask: '', at: 1 });
    reconnect.get(channelId(secret))!();
    const { ask } = read().find((m) => m._sync === 'hello');
    hear({ _sync: 'time', ask: 'an older question', at: 2 });
    hear({ _sync: 'time', at: 3 });
    hear({ _sync: 'time', ask, at: 4 }, newSecret());
    expect(heard).toEqual([]);
    hear({ _sync: 'time', ask, at: 5 });
    hear({ _sync: 'time', ask, at: 6 });
    expect(heard).toEqual([5]);
  });
});
