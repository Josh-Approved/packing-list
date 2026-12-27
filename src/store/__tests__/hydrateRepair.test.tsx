/**
 * Opening the app over damaged saved data.
 *
 * Whatever is on disk, the app opens, shows every trip it can read, keeps the
 * other trips syncing, and never deletes or overwrites what it could not read.
 *
 * Real store, real store/db.ts and the real App start-up order, over a small
 * in-memory stand-in for SQLite that keeps what is written, so a second launch
 * can be tested too.
 */

type Row = { [column: string]: unknown };
const mockTables: { [table: string]: Row[] } = {};
const mockDeleted: string[] = [];
const mockDb = {
  execAsync: async () => undefined,
  getFirstAsync: async (sql: string, params: unknown[] = []) => {
    const from = /FROM (\w+) WHERE k = \?/.exec(sql);
    return (from && mockTables[from[1]]?.find((r) => r.k === params[0])) ?? null;
  },
  getAllAsync: async (sql: string) => {
    if (/PRAGMA table_info/.test(sql))
      return ['canDoLaundry', 'laundryIntervalDays', 'thoroughness', 'nameUpdatedAt', 'shareIdentity'].map(
        (name) => ({ name })
      );
    const from = /FROM (\w+)/.exec(sql);
    return from ? (mockTables[from[1]] ?? []).map((r) => ({ ...r })) : [];
  },
  runAsync: async (sql: string, params: unknown[] = []) => {
    const insert = /INSERT OR REPLACE INTO (\w+)\s*\(([^)]+)\)/.exec(sql);
    if (insert) {
      const row: Row = {};
      insert[2].split(',').forEach((c, i) => (row[c.trim()] = params[i]));
      const key = 'id' in row ? 'id' : 'k';
      const table = (mockTables[insert[1]] ??= []);
      const at = table.findIndex((r) => r[key] === row[key]);
      if (at >= 0) table[at] = row;
      else table.push(row);
      return;
    }
    const del = /DELETE FROM (\w+) WHERE id = \?/.exec(sql);
    if (del) {
      mockDeleted.push(String(params[0]));
      mockTables[del[1]] = (mockTables[del[1]] ?? []).filter((r) => r.id !== params[0]);
    }
  },
};
jest.mock('expo-sqlite', () => ({ openDatabaseAsync: jest.fn(async () => mockDb) }));

// Opens WebSockets and pulls in pure-ESM @noble/*; record what gets started.
const mockChannels: string[] = [];
jest.mock('../../sync/transport', () => ({
  RELAYS: [],
  DropBoxTransport: function (channel: unknown) {
    return {
      start: () => mockChannels.push(channel as string),
      publish: () => {},
      publishStored: () => {},
      close: () => {},
    };
  },
}));
// The shell (splash, navigation container, fonts) has no part in this; it is
// reduced to "is the app ready", which App.tsx decides.
jest.mock('../../shell/AppShell', () => {
  const { Text } = require('react-native');
  return { AppShell: ({ ready }: { ready: boolean }) => <Text>{ready ? 'open' : 'loading'}</Text> };
});
jest.mock('expo-font', () => ({
  useFonts: () => [true, null],
  isLoaded: () => true,
  loadAsync: () => Promise.resolve(),
}));
jest.mock('expo-splash-screen', () => ({
  preventAutoHideAsync: () => Promise.resolve(),
  hideAsync: () => Promise.resolve(),
}));
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);
// Screens are never drawn here (the shell above shows only "open"); leaving
// them out keeps their native parts out too.
jest.mock('../../screens/TripsHomeScreen', () => () => null);
jest.mock('../../screens/TripInfoScreen', () => () => null);
jest.mock('../../screens/TripDetailScreen', () => () => null);
jest.mock('../../screens/SettingsScreen', () => () => null);
jest.mock('../../screens/ShareScreen', () => () => null);
jest.mock('../../components/Credits', () => () => null);

import React from 'react';
import { Alert, Linking } from 'react-native';
import { act, cleanup, render, screen } from '@testing-library/react-native';
import App from '../../../App';
import { savedTripIds } from '../db';
import { useTripsStore } from '../trips';
import { useSettingsStore } from '../settings';
import { channelId, newSecret } from '../../sync/crypto';
import { stopSyncEngine } from '../../sync';
import { _resetForTest as resetClock } from '../../sync/clock';
import { clear as clearLog, serializeCurrent } from '../../feedback/log';
import { tripProblems } from '../../qa/wellFormed';
import { applyTripInfo, type Trip, type TripItem } from '../../data/trip';
import { parseTransfer, serializeTrips } from '../../lib/transfer';

const DAY = 24 * 3600 * 1000;
const BAD_KEY = 'this-is-not-a-real-key';

let seq = 0;
function item(name: string, over: Partial<TripItem> = {}): TripItem {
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
    ...over,
  };
}
function trip(name: string, secret?: string): Trip {
  seq += 1;
  const at = Date.now();
  const composed = applyTripInfo({
    name,
    duration: 4,
    typeIds: ['beach'],
    canDoLaundry: true,
    laundryIntervalDays: 3,
    thoroughness: 'thorough',
  });
  return {
    id: `t${seq}`,
    ...composed,
    nameUpdatedAt: at,
    packers: [{ id: 'me', name: 'Me' }, { id: 'p1', name: 'Sam' }],
    items: [item('Tent'), item('Stove', { quantity: 2, assigneeId: 'p1' }), ...composed.items],
    shareIdentity: secret === undefined ? undefined : { secret, createdAt: at },
    createdAt: at,
    updatedAt: at,
  };
}
function row(t: Trip, over: Row = {}): Row {
  return {
    id: t.id,
    name: t.name,
    duration: t.duration,
    typeIds: JSON.stringify(t.typeIds),
    packers: JSON.stringify(t.packers),
    items: JSON.stringify(t.items),
    canDoLaundry: t.canDoLaundry ? 1 : 0,
    laundryIntervalDays: t.laundryIntervalDays,
    thoroughness: t.thoroughness,
    nameUpdatedAt: t.nameUpdatedAt,
    shareIdentity: t.shareIdentity ? JSON.stringify(t.shareIdentity) : null,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    ...over,
  };
}

function closed(): void {
  resetClock();
  useTripsStore.setState({ trips: [], hydrated: false });
  useSettingsStore.setState({ hydrated: false });
}
/** A launch: the store starts empty and reads the disk. */
async function load(): Promise<void> {
  closed();
  await useTripsStore.getState().hydrate();
  await settle();
}
/** Let the background saves land. */
const settle = () => new Promise((r) => setTimeout(r, 5));

const trips = () => useTripsStore.getState().trips;
const names = () => trips().map((t) => t.name).sort();
const byName = (name: string) => trips().find((t) => t.name === name)!;
const saved = (id: string) => mockTables.trips.find((r) => r.id === id)!;

let warn: jest.SpyInstance;
beforeEach(() => {
  for (const t of Object.keys(mockTables)) delete mockTables[t];
  mockTables.trips = [];
  mockDeleted.length = 0;
  mockChannels.length = 0;
  resetClock(); // an earlier test may have moved it a day ahead
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  clearLog();
});
afterEach(async () => {
  await cleanup();
  stopSyncEngine();
  warn.mockRestore();
});
const logged = () => serializeCurrent() + warn.mock.calls.flat().map(String).join('\n');

describe('healthy data is left alone', () => {
  test('every trip loads exactly as saved, and nothing is written back', async () => {
    const shared = trip('Shared', newSecret());
    shared.items.push(item('Gone', { deletedAt: Date.now() }));
    mockTables.trips = [row(shared), row(trip('Camping'))];
    const before = JSON.stringify(mockTables);

    await load();

    expect(names()).toEqual(['Camping', 'Shared']);
    expect(byName('Shared')).toEqual(shared);
    expect(JSON.stringify(mockTables)).toBe(before);
  });

  test('items saved before they had dates of their own take the trip\'s', async () => {
    const t = trip('Old trip');
    const { addedAt: _a, updatedAt: _u, ...old } = item('Map');
    mockTables.trips = [row(t, { items: JSON.stringify([old]) })];
    await load();
    expect(byName('Old trip').items).toEqual([{ ...old, addedAt: t.updatedAt, updatedAt: t.updatedAt }]);
  });

  test('a trip saved before names had their own date still loads', async () => {
    const t = trip('Old trip');
    mockTables.trips = [row(t, { nameUpdatedAt: 0 })];
    await load();
    expect(byName('Old trip').nameUpdatedAt).toBe(t.createdAt);
  });
});

describe('a saved sharing key that works but is not the usual length', () => {
  test('the trip stays shared, connects, and is not written again', async () => {
    const short = newSecret().slice(0, 28);
    mockTables.trips = [row(trip('Camping', short)), row(trip('Greece', newSecret()))];
    const before = JSON.stringify(mockTables);
    closed();

    await render(<App />);
    await act(settle);

    expect(byName('Camping').shareIdentity!.secret).toBe(short);
    expect(mockChannels).toContain(channelId(short));
    expect(JSON.stringify(mockTables)).toBe(before);
    expect(logged()).not.toContain(short);
  });
});

describe('a saved sharing key that is not a real key', () => {
  const cases: [string, string][] = [
    ['words instead of a key', JSON.stringify({ secret: BAD_KEY, createdAt: 1 })],
    ['a number', JSON.stringify({ secret: 5, createdAt: 1 })],
    ['missing', JSON.stringify({ createdAt: 1 })],
    ['text where a record should be', JSON.stringify(BAD_KEY)],
    ['not readable at all', '{"secret":"'],
  ];

  test.each(cases)('the trip and everything in it stays, only the sharing goes: %s', async (_label, identity) => {
    const damaged = trip('Damaged');
    mockTables.trips = [
      row(trip('First', newSecret())),
      row(damaged, { shareIdentity: identity }),
      row(trip('Last')),
    ];

    await load();

    expect(names()).toEqual(['Damaged', 'First', 'Last']);
    expect(byName('Damaged').items).toEqual(damaged.items);
    expect(byName('Damaged').packers).toEqual(damaged.packers);
    expect(byName('Damaged').shareIdentity).toBeUndefined();
    expect(byName('First').shareIdentity).toBeDefined();
    expect(mockDeleted).toEqual([]);
    // The repair is saved, so the next launch starts clean.
    expect(saved(damaged.id).shareIdentity).toBeNull();
    expect(JSON.parse(saved(damaged.id).items as string)).toEqual(damaged.items);
  });

  test('the value is never written to the diagnostic log', async () => {
    mockTables.trips = [row(trip('Damaged', BAD_KEY))];
    await load();
    expect(logged()).not.toContain(BAD_KEY);
  });

  test('the app opens, and the other shared trips connect', async () => {
    const first = newSecret();
    const last = newSecret();
    mockTables.trips = [row(trip('First', first)), row(trip('Damaged', BAD_KEY)), row(trip('Last', last))];
    closed();

    await render(<App />);
    await act(settle);

    expect(screen.getByText('open')).toBeTruthy();
    expect(names()).toEqual(['Damaged', 'First', 'Last']);
    expect([...mockChannels].sort()).toEqual([channelId(first), channelId(last)].sort());
  });

  test('the person can share that trip again, with a working key', async () => {
    const damaged = trip('Damaged', BAD_KEY);
    mockTables.trips = [row(damaged)];
    await load();
    const secret = useTripsStore.getState().shareTrip(damaged.id)!;
    expect(secret).not.toBe(BAD_KEY);
    expect(() => channelId(secret)).not.toThrow();
  });
});

describe('a saved row that cannot be read', () => {
  test.each<[string, Row]>([
    ['its items are cut off', { items: '[{"id":"i1","na' }],
    ['its items are empty text', { items: '' }],
    ['its items are missing', { items: null }],
  ])('the other trips still load, and the row stays on disk: %s', async (_label, over) => {
    const bad = row(trip('Damaged'), over);
    mockTables.trips = [row(trip('First')), bad, row(trip('Last'))];

    await load();
    await useTripsStore.getState().flushPending();

    expect(names()).toEqual(expect.arrayContaining(['First', 'Last']));
    expect(trips().flatMap(tripProblems)).toEqual([]);
    expect(mockDeleted).toEqual([]);
    expect(saved(bad.id as string).items).toBe(over.items);
  });

  test.each(['null', '{}', '5'])('items saved as %s do not hide the other trips', async (items) => {
    const bad = row(trip('Damaged'), { items });
    mockTables.trips = [row(trip('First')), bad, row(trip('Last'))];
    await load();
    expect(names()).toEqual(expect.arrayContaining(['First', 'Last']));
    expect(trips().flatMap(tripProblems)).toEqual([]);
    expect(mockDeleted).toEqual([]);
    expect(saved(bad.id as string)).toBeDefined();
  });

  test.each<[string, string[]]>([
    ['typeIds', ['["bea', 'null', '5', '[null,{"a":1}]']],
    ['packers', ['[{"id":', 'null', '5', '[null,{"a":1}]']],
  ])('unreadable %s cost only themselves, not the trip', async (column, values) => {
    for (const value of values) {
      const t = trip('Greece');
      mockTables.trips = [row(t, { [column]: value }), row(trip('Last'))];
      await load();
      expect(names()).toEqual(['Greece', 'Last']);
      expect(byName('Greece').items).toEqual(t.items);
      expect(trips().flatMap(tripProblems)).toEqual([]);
    }
  });

  test('no item is lost when a trip whose types could not be read is edited', async () => {
    const t = trip('Greece');
    mockTables.trips = [row(t, { typeIds: '["bea' })];
    await load();
    useTripsStore
      .getState()
      .updateTrip(t.id, (x) => ({ ...x, ...applyTripInfo({ ...x, canDoLaundry: true, laundryIntervalDays: 3, thoroughness: 'thorough' }, x.items, 'unspecified', x.typeIds) }));
    const left = byName('Greece').items.filter((it) => it.deletedAt == null).map((it) => it.name);
    expect(left).toEqual(expect.arrayContaining(t.items.map((it) => it.name)));
  });

  test('what it held is not quoted in the diagnostic log', async () => {
    mockTables.trips = [row(trip('Damaged'), { items: 'private words' })];
    await load();
    expect(logged()).not.toContain('private words');
  });
});

describe('saved records that are not usable', () => {
  test('bad items in a trip are repaired or left out, and the good ones stay', async () => {
    // A saved date ahead of the clock stands: the clock may be what is wrong.
    const problems = (x: Trip) => tripProblems(x).filter((p) => !p.endsWith('in the far future'));
    const t = trip('Greece');
    const at = Date.now();
    const base = item('Rope');
    const items = [
      t.items[0],
      null,
      5,
      { ...base, id: 'b1', name: undefined },
      { ...base, id: 'b2', name: { a: 1 } },
      { ...base, id: 'b3', category: { a: 1 } },
      { ...base, id: 'b4', assigneeId: 7 },
      { ...base, id: 'b5', quantity: null },
      { ...base, id: 'b6', updatedAt: 'later' },
      { ...base, id: 'b7', updatedAt: at + 3650 * DAY },
      { ...base, id: 'b8', fromTypeIds: 'beach' },
      ...t.items.slice(1),
    ];
    mockTables.trips = [row(t, { items: JSON.stringify(items) }), row(trip('Camping'))];

    await load();

    expect(names()).toEqual(['Camping', 'Greece']);
    expect(byName('Greece').items).toEqual(expect.arrayContaining(t.items));
    expect(trips().flatMap(problems)).toEqual([]);

    // And the same again on the next launch.
    await load();
    expect(byName('Greece').items).toEqual(expect.arrayContaining(t.items));
    expect(trips().flatMap(problems)).toEqual([]);
  });

  test('a bad packer is repaired or left out, and the good ones stay', async () => {
    const t = trip('Greece');
    const packers = [t.packers[0], null, { id: 'p9', name: { a: 1 } }, { name: 'Maya' }, t.packers[1]];
    mockTables.trips = [row(t, { packers: JSON.stringify(packers) })];
    await load();
    expect(byName('Greece').packers).toEqual(expect.arrayContaining(t.packers));
    expect(byName('Greece').packers.map((p) => p.name)).toContain('Maya');
    expect(trips().flatMap(tripProblems)).toEqual([]);
  });

  test.each<[string, Row]>([
    ['a length that is text', { duration: 'long' }],
    ['a length of zero', { duration: 0 }],
    ['a thoroughness the app does not know', { thoroughness: 'extreme' }],
    ['laundry days out of range', { laundryIntervalDays: 500 }],
    ['a last change that is text', { updatedAt: 'later' }],
    ['a created date that is text', { createdAt: 'earlier' }],
    ['no name', { name: '' }],
  ])('a trip with %s keeps its items', async (_label, over) => {
    const t = trip('Greece');
    mockTables.trips = [row(t, over), row(trip('Last'))];
    await load();
    expect(trips()).toHaveLength(2);
    expect(trips().find((x) => x.id === t.id)!.items).toEqual(t.items);
    expect(trips().flatMap(tripProblems)).toEqual([]);
  });

  test('a trip whose id is a space or nothing is still shown', async () => {
    for (const id of [' ', '']) {
      mockTables.trips = [row(trip('Greece'), { id }), row(trip('Last'))];
      const before = JSON.stringify(mockTables);
      await load();
      expect(names()).toEqual(['Greece', 'Last']);
      expect(JSON.stringify(mockTables)).toBe(before);
    }
  });

  test('far more trips than fit in one function call all load', async () => {
    const t = trip('Greece');
    t.items = [];
    const count = 130_000;
    mockTables.trips = Array.from({ length: count }, (_, i) => row(t, { id: `t${i}` }));
    await load();
    expect(trips()).toHaveLength(count);
  });

  test('the first edit after a start is dated after everything saved, however far ahead that was', async () => {
    const ahead = Date.now() + DAY / 2; // a partner's phone runs half a day fast
    const newest: [string, (t: Trip) => void][] = [
      ['the trip', (t) => (t.updatedAt = ahead)],
      ['its name', (t) => (t.nameUpdatedAt = ahead)],
      ['an item', (t) => (t.items[0].updatedAt = ahead)],
      ['a check mark', (t) => Object.assign(t.items[0], { packed: true, packedUpdatedAt: ahead })],
      ['a deletion', (t) => (t.items[0].deletedAt = ahead)],
    ];
    for (const [what, set] of newest) {
      const t = trip('Greece');
      set(t);
      mockTables.trips = [row(trip('First')), row(t), row(trip('Last'))];
      await load();
      useTripsStore.getState().updateTrip(t.id, (x) => ({ ...x, duration: x.duration + 1 }));
      expect([what, byName('Greece').updatedAt > ahead]).toEqual([what, true]);
      await settle();
    }
  });

  test('a clock that cannot be read does not hide the trips', async () => {
    mockTables.trips = [row(trip('Greece'))];
    const read = jest.spyOn(mockDb, 'getFirstAsync').mockRejectedValue(new Error('unreadable'));
    await load();
    expect(names()).toEqual(['Greece']);
    read.mockRestore();
  });
});

describe('starting up', () => {
  test('a link that cannot work says so, and adds nothing', async () => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    const url = jest.spyOn(Linking, 'getInitialURL').mockResolvedValue('packinglist://join?s=abc');
    mockTables.trips = [row(trip('Greece'))];
    closed();

    await render(<App />);
    await act(settle);

    expect(alert.mock.calls.map(([title]) => title)).toEqual(["This link doesn't work"]);
    expect(names()).toEqual(['Greece']);
    alert.mockRestore();
    url.mockRestore();
  });

  test('a trip joined just before the app closed still takes the name its owner gave it', async () => {
    const secret = newSecret();
    await load();
    const id = useTripsStore.getState().joinShared(secret)!;
    await settle();
    await load(); // closed and opened again before anything arrived

    const theirs = trip('Greece', secret);
    const ago = Date.now() - DAY; // they named it yesterday, before this phone joined
    useTripsStore.getState().mergeRemoteTrip({ ...theirs, nameUpdatedAt: ago, createdAt: ago });
    expect(useTripsStore.getState().getTrip(id)!.name).toBe('Greece');
  });
});

describe('importing never writes over a trip that is on disk but not on screen', () => {
  const bringIn = async (t: Trip) => {
    const file = parseTransfer(serializeTrips([t]));
    const added = useTripsStore.getState().importTrips(file.trips, file.shared, await savedTripIds());
    await settle();
    return added;
  };

  test('one that could not be read stays as it was, beside the copy from the file', async () => {
    const greece = trip('Greece');
    const damaged = row(greece, { items: '[{"name":"Ten' });
    mockTables.trips = [{ ...damaged }, row(trip('Rome'))];
    await load();
    expect(names()).toEqual(['Rome']);

    expect(await bringIn(greece)).toBe(1);
    expect(names()).toEqual(['Greece (imported)', 'Rome']);
    expect(saved(greece.id)).toEqual(damaged);

    await load(); // and after a restart
    expect(names()).toEqual(['Greece (imported)', 'Rome']);
    expect(saved(greece.id)).toEqual(damaged);
  });

  test('nor one from a start-up that could not load any', async () => {
    const greece = trip('Greece');
    const onDisk = row(greece, { name: 'Greece, changed since' });
    mockTables.trips = [{ ...onDisk }];
    closed(); // nothing was read

    expect(await bringIn(greece)).toBe(1);
    expect(saved(greece.id)).toEqual(onDisk);
    expect(mockTables.trips).toHaveLength(2);
  });
});
