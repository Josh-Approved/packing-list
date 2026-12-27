/**
 * What a person deletes stays deleted, however old the copy that turns up later:
 * a phone that was away for months, or a message a relay sends again.
 */
const mockDisk = new Map<string, string>();
const mockKv = new Map<string, string>();
jest.mock('../../sync/transport', () => ({ DropBoxTransport: class {}, RELAYS: [] }));
jest.mock('../db', () => ({
  loadAllTrips: async () => [...mockDisk.values()].map((t) => JSON.parse(t)),
  saveTrip: async (t: { id: string }) => void mockDisk.set(t.id, JSON.stringify(t)),
  deleteTripFromDb: async (id: string) => void mockDisk.delete(id),
  getAppSetting: async () => null,
  setAppSetting: async () => {},
}));
jest.mock('../../storage/kv', () => ({
  getSyncMeta: async (k: string) => mockKv.get(k) ?? null,
  setSyncMeta: async (k: string, v: string) => void mockKv.set(k, v),
}));

import { MAX_DELETIONS, readDeletions, rememberDropped } from '../../data/deletions';
import { MAX_TOMBSTONES, type Trip, type TripItem } from '../../data/trip';
import { mergeTrip } from '../../sync/merge';
import { useTripsStore } from '../trips';

const DAY = 24 * 3600 * 1000;
const SECRET = 'Q'.repeat(43) + '=';
const store = () => useTripsStore.getState();
const trip = () => store().trips[0];
const live = (t: Trip = trip()) => t.items.filter((it) => it.deletedAt == null).map((it) => it.name);
const copy = (): Trip => JSON.parse(JSON.stringify(trip()));
const remove = (...names: string[]) =>
  store().updateTrip('t', (t) => ({ ...t, items: t.items.filter((it) => !names.includes(it.name)) }));

let later = 0;
const trueNow = Date.now;
beforeAll(() => void jest.spyOn(Date, 'now').mockImplementation(() => trueNow() + later));
afterAll(() => jest.restoreAllMocks());

const item = (name: string, at: number): TripItem => ({
  id: `c-${name}`, name, category: 'Gear', quantity: 1, assigneeId: 'shared',
  packed: false, source: 'custom', addedAt: at, updatedAt: at,
});
async function begin(names: string[]) {
  mockDisk.clear();
  mockKv.clear();
  const at = Date.now() - DAY;
  mockDisk.set('t', JSON.stringify({
    id: 't', name: 'Greece', nameUpdatedAt: at, duration: 3, typeIds: [],
    packers: [{ id: 'me', name: 'Me' }], items: names.map((n) => item(n, at)),
    shareIdentity: { secret: SECRET, createdAt: at }, createdAt: at, updatedAt: at,
  }));
  await store().hydrate();
}
const reopen = async () => {
  await store().flushPending();
  await store().hydrate();
};

test('an old copy does not bring back an item deleted months ago', async () => {
  await begin(['Tent', 'Rope']);
  const old = copy();
  remove('Tent');
  later += 90 * DAY;
  await reopen();
  expect(trip().items.map((it) => it.name)).toEqual(['Rope']); // its marker is gone
  await reopen(); // and what remembers it is on the disk

  store().mergeRemoteTrip(old);
  expect(live()).toEqual(['Rope']);
  // The marker is back, so a phone that had only the old copy drops it too.
  expect(live(mergeTrip(old, trip()))).toEqual(['Rope']);
  await reopen();
  store().mergeRemoteTrip(old);
  expect(live()).toEqual(['Rope']);
});

test('nor one of very many deleted at once', async () => {
  const names = Array.from({ length: MAX_TOMBSTONES + 40 }, (_, i) => `Item ${i}`);
  await begin([...names, 'Rope']);
  const old = copy();
  remove(...names);
  expect(trip().items.length).toBeLessThan(names.length);
  store().mergeRemoteTrip(old);
  expect(live()).toEqual(['Rope']);
});

test('an item changed after it was deleted here does come back', async () => {
  await begin(['Tent', 'Rope']);
  const theirs = copy();
  remove('Tent');
  later += 30 * DAY;
  await reopen();
  theirs.items[0] = { ...theirs.items[0], quantity: 4, updatedAt: Date.now() };
  store().mergeRemoteTrip(theirs);
  expect(live().sort()).toEqual(['Rope', 'Tent']);
});

test('the record is not sent, and goes with its trip', async () => {
  await begin(['Tent', 'Rope']);
  remove('Tent');
  later += 30 * DAY;
  await reopen();
  expect(mockKv.get('deletions')).toContain('c-Tent');
  expect(JSON.stringify(trip())).not.toContain('c-Tent');
  store().deleteTrip('t');
  expect(mockKv.get('deletions')).toBe('{}');
});

test('a record that cannot be read costs nothing else', () => {
  for (const bad of [null, '', 'x', 'null', '5', '{"t":null}', '{"t":{"a":"x","b":-1}}'])
    expect(readDeletions(bad).size).toBe(0);
  expect(readDeletions('{"t":{"a":5,"b":null}}').get('t')).toEqual({ a: 5 });
});

test('the newest are kept when there are too many', () => {
  const items = Array.from({ length: MAX_DELETIONS + 1 }, (_, i) => ({ ...item(`${i}`, 1), deletedAt: i + 1 }));
  const before = { items } as unknown as Trip;
  const known = rememberDropped({}, before, { items: [] } as unknown as Trip);
  expect(Object.keys(known)).toHaveLength(MAX_DELETIONS);
  expect(known['c-0']).toBeUndefined();
});
