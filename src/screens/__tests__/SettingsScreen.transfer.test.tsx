/**
 * Export and import, from the person's side: what is in the file, what an
 * import adds, and what it says afterwards.
 *
 * Real Settings screen, real store, real file format. The file system, the
 * share sheet and the file picker are small stand-ins.
 */

import React from 'react';
import { Alert } from 'react-native';
import { cleanup, render, screen, userEvent, waitFor } from '@testing-library/react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

const METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, left: 0, right: 0, bottom: 34 },
};

const mockFiles: { [uri: string]: string } = {};
const mockSizes: { [uri: string]: number } = {};
const mockReads: string[] = [];
jest.mock('expo-file-system', () => ({
  Paths: { cache: 'cache' },
  File: class {
    uri: string;
    constructor(...parts: string[]) {
      this.uri = parts.join('/');
    }
    get exists() {
      return this.uri in mockFiles;
    }
    get size() {
      return mockSizes[this.uri] ?? mockFiles[this.uri]?.length ?? 0;
    }
    create() {
      mockFiles[this.uri] = '';
    }
    delete() {
      delete mockFiles[this.uri];
    }
    write(text: string) {
      mockFiles[this.uri] = text;
    }
    async text() {
      mockReads.push(this.uri);
      return mockFiles[this.uri];
    }
  },
}));
const mockShared: string[] = [];
jest.mock('expo-sharing', () => ({
  isAvailableAsync: async () => true,
  shareAsync: async (uri: string) => {
    mockShared.push(uri);
  },
}));
jest.mock('expo-document-picker', () => ({
  getDocumentAsync: async () => ({ canceled: false, assets: [{ uri: 'picked.json' }] }),
}));
jest.mock('../../sync/transport', () => ({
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
  savedTripIds: jest.fn(async () => []),
  saveTrip: jest.fn(async () => {}),
  deleteTripFromDb: jest.fn(async () => {}),
  getAppSetting: jest.fn(async () => null),
  setAppSetting: jest.fn(async () => {}),
}));
jest.mock('../../storage/kv', () => ({
  getSyncMeta: jest.fn(async () => null),
  setSyncMeta: jest.fn(async () => {}),
}));
jest.mock('expo-haptics', () => ({
  selectionAsync: () => Promise.resolve(),
  impactAsync: () => Promise.resolve(),
  notificationAsync: () => Promise.resolve(),
  ImpactFeedbackStyle: { Light: 'light' },
  NotificationFeedbackType: { Success: 'success', Warning: 'warning' },
}));
jest.mock('expo-font', () => ({
  useFonts: () => [true, null],
  isLoaded: () => true,
  loadAsync: () => Promise.resolve(),
}));
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);
jest.mock('../../lib/tipJar', () => ({
  isStoreKnownUnavailable: () => true,
  useTipJar: () => ({ status: 'unavailable', products: [] }),
}));
jest.mock('../../feedback/FeedbackProvider', () => ({ useFeedback: () => ({ open: jest.fn() }) }));

import SettingsScreen from '../SettingsScreen';
import { useTripsStore } from '../../store/trips';
import { useSettingsStore } from '../../store/settings';
import { savedTripIds, saveTrip } from '../../store/db';
import { newSecret, open, seal } from '../../sync/crypto';
import { startSyncEngine, stopSyncEngine, __setTransportFactory } from '../../sync';
import { qaTrips } from '../../qa/fixtures';
import { tripProblems } from '../../qa/wellFormed';
import type { Trip, TripItem } from '../../data/trip';

const PARTLY_READ = "Part of the file couldn't be read, so it was left out.";
const REJOIN =
  'Shared trips come back as your own copy. To pack together again, open the trip\'s newest share link.';
const DAMAGED = "This export is damaged and can't be imported.";

/* eslint-disable @typescript-eslint/no-explicit-any */
const navigation = { navigate: jest.fn(), goBack: jest.fn() } as any;
const route = { key: 'Settings', name: 'Settings' } as any;
/* eslint-enable @typescript-eslint/no-explicit-any */

const trips = () => useTripsStore.getState().trips;
const visible = (t: Trip) => t.items.filter((it) => it.deletedAt == null);
const item = (over: Partial<TripItem>): TripItem => ({ ...qaTrips()[0].items[0], ...over });
function greece(over: Partial<Trip> = {}): Trip {
  const [t] = qaTrips();
  return {
    ...t,
    canDoLaundry: true,
    laundryIntervalDays: 3,
    thoroughness: 'thorough',
    items: t.items.map((it, i) => (i === 0 ? { ...it, packed: true, packedAt: 5, packedUpdatedAt: 5 } : it)),
    ...over,
  };
}

let alert: jest.SpyInstance;
beforeEach(() => {
  for (const files of [mockFiles, mockSizes]) for (const uri of Object.keys(files)) delete files[uri];
  mockShared.length = 0;
  mockReads.length = 0;
  jest.clearAllMocks();
  alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  useTripsStore.setState({ trips: [], hydrated: true });
  useSettingsStore.setState({ gender: 'unspecified', genderPromptSeen: true, hydrated: true });
});
afterEach(async () => {
  await cleanup();
  alert.mockRestore();
});

async function press(row: string): Promise<void> {
  await render(
    <SafeAreaProvider initialMetrics={METRICS}>
      <SettingsScreen navigation={navigation} route={route} />
    </SafeAreaProvider>
  );
  await userEvent.setup().press(screen.getByText(row));
}
/** Export what is on this phone; the text of the file. */
async function exported(...onPhone: Trip[]): Promise<string> {
  useTripsStore.setState({ trips: onPhone });
  await press('Export all trips');
  await waitFor(() => expect(mockShared).toHaveLength(1));
  await cleanup();
  return mockFiles[mockShared[0]];
}
/** Import a file; what the app said. */
async function imported(file: unknown): Promise<{ title: string; body: string }> {
  mockFiles['picked.json'] = typeof file === 'string' ? file : JSON.stringify(file);
  await press('Import trips…');
  await waitFor(() => expect(alert).toHaveBeenCalledTimes(1));
  const [title, body] = alert.mock.calls[0];
  return { title, body };
}
const envelope = (...inFile: unknown[]) => ({ app: 'packing-list', schema: 1, exportedAt: 1, trips: inFile });

/** What a person would recognise as theirs. */
const recognisable = (t: Trip) => ({
  name: t.name,
  duration: t.duration,
  typeIds: t.typeIds,
  packers: t.packers,
  canDoLaundry: t.canDoLaundry,
  laundryIntervalDays: t.laundryIntervalDays,
  thoroughness: t.thoroughness,
  items: visible(t).map((it) => ({
    name: it.name,
    category: it.category,
    quantity: it.quantity,
    assigneeId: it.assigneeId,
    packed: it.packed,
    source: it.source,
    userModified: !!it.userModified,
    originName: it.originName,
    fromTypeIds: it.fromTypeIds,
  })),
});

describe('a trip that is on disk but not on screen', () => {
  test('keeps its id: the one from the file gets another', async () => {
    (savedTripIds as jest.Mock).mockResolvedValueOnce([greece().id]);
    await imported(envelope(greece()));
    expect(trips().map((t) => t.name)).toEqual(['Greece (imported)']);
    expect(trips()[0].id).not.toBe(greece().id);
    expect((saveTrip as jest.Mock).mock.calls.map(([t]) => t.id)).toEqual([trips()[0].id]);
  });

  test('nothing is added when what is on disk cannot be told', async () => {
    (savedTripIds as jest.Mock).mockRejectedValueOnce(new Error('disk'));
    expect((await imported(envelope(greece()))).title).toBe("Couldn't import");
    expect(trips()).toEqual([]);
    expect(saveTrip).not.toHaveBeenCalled();
  });
});

describe('what is in an exported file', () => {
  test('a shared trip goes in without its sharing key', async () => {
    const secret = newSecret();
    const file = await exported(greece({ shareIdentity: { secret, createdAt: 1 } }), greece({ id: 't2', name: 'Rome' }));
    expect(file).not.toContain(secret);
    expect(file).not.toContain(encodeURIComponent(secret));
    expect(file).not.toMatch(/secret|shareIdentity/i);
    expect(JSON.parse(file).trips.map((t: Trip) => t.name)).toEqual(['Greece', 'Rome']);
  });

  test('deleted items are not in it', async () => {
    const gone = item({ id: 'c-gone', name: 'Surprise present', deletedAt: Date.now() });
    const file = await exported(greece({ items: [...greece().items, gone] }));
    expect(file).not.toContain('Surprise present');
  });

  test('it holds the named fields only, so a new field stays out until someone adds it', async () => {
    const extra = { ...greece({ shareIdentity: { secret: newSecret(), createdAt: 1 } }), somethingNew: 'private' };
    extra.items = [{ ...item({ userModified: true, originName: 'swimsuit' }), somethingNew: 'private' } as TripItem];
    extra.packers = [{ id: 'me', name: 'Me', somethingNew: 'private' } as Trip['packers'][number]];
    const file = JSON.parse(await exported(extra));
    expect(Object.keys(file).sort()).toEqual(['app', 'exportedAt', 'schema', 'trips']);
    expect(Object.keys(file.trips[0]).sort()).toEqual([
      'canDoLaundry', 'createdAt', 'duration', 'id', 'items', 'laundryIntervalDays', 'name',
      'packers', 'shared', 'thoroughness', 'typeIds', 'updatedAt',
    ]);
    expect(Object.keys(file.trips[0].items[0]).sort()).toEqual([
      'assigneeId', 'category', 'fromTypeIds', 'id', 'name', 'originName', 'packed', 'quantity', 'source', 'userModified',
    ]);
    expect(Object.keys(file.trips[0].packers[0]).sort()).toEqual(['id', 'name']);
  });
});

describe('importing', () => {
  test('a trip exported from one phone is the same trip on another', async () => {
    const original = greece();
    const file = await exported(original);
    useTripsStore.setState({ trips: [] });
    const said = await imported(file);
    expect(said).toEqual({ title: 'Import complete', body: 'Added 1 trip.' });
    expect(recognisable(trips()[0])).toEqual(recognisable(original));
    expect(tripProblems(trips()[0])).toEqual([]);
    expect(saveTrip).toHaveBeenCalledWith(trips()[0]);
  });

  test('adds beside the trips already here, and changes none of them', async () => {
    const original = greece({ shareIdentity: { secret: newSecret(), createdAt: 1 } });
    const file = await exported(original);
    const before = JSON.stringify(original);
    const said = await imported(file);
    expect(trips().map((t) => t.name)).toEqual(['Greece (imported)', 'Greece']);
    expect(JSON.stringify(trips()[1])).toBe(before);
    expect(trips()[0].id).not.toBe(original.id);
    // The shared one is still here and still shared, so there is nothing to rejoin.
    expect(said.body).toBe('Added 1 trip.');
  });

  test('a file from an older version that holds a key adds a trip that is not shared', async () => {
    const secret = newSecret();
    const old = greece({
      shareIdentity: { secret, createdAt: 1 },
      items: [...greece().items, item({ id: 'c-gone', name: 'Old hat', deletedAt: 5 })],
    });
    const said = await imported(envelope(old));
    expect(JSON.stringify(trips())).not.toContain(secret);
    expect(trips()[0].shareIdentity).toBeUndefined();
    expect(trips()[0].name).toBe('Greece (imported)');
    expect(trips()[0].items.map((it) => it.name)).not.toContain('Old hat');
    expect(said).toEqual({ title: 'Import complete', body: `Added 1 trip.\n\n${REJOIN}` });
  });

  test('a new file says the same about a trip that was shared', async () => {
    const file = await exported(greece({ shareIdentity: { secret: newSecret(), createdAt: 1 } }), greece({ id: 't2', name: 'Rome' }));
    useTripsStore.setState({ trips: [] });
    const said = await imported(file);
    expect(trips().map((t) => [t.name, t.shareIdentity])).toEqual([['Greece (imported)', undefined], ['Rome', undefined]]);
    expect(said.body).toBe(`Added 2 trips.\n\n${REJOIN}`);
  });

  test('names a sharing key anywhere in the file, and it still goes nowhere', async () => {
    const secret = newSecret();
    const identity = { secret, createdAt: 1 };
    await imported(
      envelope({
        ...greece(),
        shareIdentity: identity,
        secret,
        items: [{ ...item({}), shareIdentity: identity }],
        packers: [{ id: 'me', name: 'Me', shareIdentity: identity }],
      })
    );
    expect(trips()).toHaveLength(1);
    expect(JSON.stringify(trips())).not.toContain(secret);
    expect(JSON.stringify((saveTrip as jest.Mock).mock.calls)).not.toContain(secret);
  });
});

describe('rejoining beside a restored copy', () => {
  test('the shared trip fills from the other phone, and the copy stays as it was', async () => {
    const secret = newSecret();
    const theirs = greece({ id: 'theirs', shareIdentity: { secret, createdAt: 1 }, nameUpdatedAt: 50 });
    theirs.items = [...theirs.items, item({ id: 'c-kite', name: 'Kite', source: 'custom', originName: undefined })];
    const channels: { receive: (ct: string) => void; sent: string[] }[] = [];
    const restoreFactory = __setTransportFactory((_channel, receive) => {
      const ch = { receive, sent: [] as string[] };
      channels.push(ch);
      return {
        start() {},
        publish: (ct) => ch.sent.push(ct),
        publishStored: (ct) => ch.sent.push(ct),
        close() {},
      };
    });
    try {
      await imported(envelope(greece({ shareIdentity: { secret, createdAt: 1 } })));
      const copy = trips()[0];
      const before = JSON.stringify(copy);
      startSyncEngine();
      expect(channels).toHaveLength(0); // the copy connects to nothing

      const id = useTripsStore.getState().joinShared(secret)!;
      expect(id).not.toBe(copy.id);
      expect(channels).toHaveLength(1);
      channels[0].receive(seal(secret, JSON.stringify(theirs)));

      expect(trips().map((t) => t.name)).toEqual(['Greece', 'Greece (imported)']);
      expect(visible(useTripsStore.getState().getTrip(id)!).map((it) => it.name)).toContain('Kite');
      expect(JSON.stringify(useTripsStore.getState().getTrip(copy.id))).toBe(before);

      // Changing the copy tells nobody; changing the shared one does.
      useTripsStore.getState().updateTrip(copy.id, (t) => ({ ...t, name: 'Just mine' }));
      useTripsStore.getState().updateTrip(id, (t) => ({ ...t, name: 'Ours' }));
      await new Promise((r) => setTimeout(r, 800));
      const sent = channels[0].sent.map((ct) => open(secret, ct)).join();
      expect(sent).toContain('Ours');
      expect(sent).not.toContain('Just mine');
    } finally {
      stopSyncEngine();
      restoreFactory();
    }
  });
});

describe('damaged files', () => {
  test('one bad item is left out, the rest comes in, and the app says so', async () => {
    const [good, bad] = greece().items;
    const said = await imported(envelope(greece({ items: [good, { ...bad, name: undefined as unknown as string }] })));
    expect(trips()[0].items.map((it) => it.name)).toEqual([good.name]);
    expect(said).toEqual({ title: 'Import complete', body: `Added 1 trip.\n\n${PARTLY_READ}` });
  });

  test('one bad trip is left out, the rest comes in, and the app says so', async () => {
    const said = await imported(envelope(null, greece({ items: 'gone' as unknown as TripItem[] }), greece({ id: 't2', name: 'Rome' })));
    expect(trips().map((t) => t.name)).toEqual(['Rome']);
    expect(said.body).toBe(`Added 1 trip.\n\n${PARTLY_READ}`);
  });

  test('one amount that cannot be read is said too', async () => {
    const said = await imported(envelope(greece({ items: [item({ quantity: '6' as unknown as number })] })));
    expect(trips()[0].items[0].quantity).toBe(1);
    expect(said.body).toBe(`Added 1 trip.\n\n${PARTLY_READ}`);
  });

  test('a deleted item in an older file is not called damage', async () => {
    const gone = item({ id: 'gone', name: '', deletedAt: 5 });
    const said = await imported(envelope(greece({ items: [item({}), gone] })));
    expect(trips()[0].items).toHaveLength(1);
    expect(said.body).toBe('Added 1 trip.');
  });

  test('a long name comes in whole', async () => {
    const name = 'Everything for the cabin, '.repeat(500);
    const said = await imported(envelope(greece({ name, items: [item({ name })] })));
    expect([trips()[0].name, trips()[0].items[0].name]).toEqual([name, name]);
    expect(said.body).toBe('Added 1 trip.');
  });

  test.each<[string, object]>([
    ['a length that is a record', { duration: { a: 1 } }],
    ['a length far out of range', { duration: 1e9 }],
    ['types that are not a list', { typeIds: 'beach' }],
    ['a type that is a number', { typeIds: ['beach', 7] }],
    ['packers that are not a list', { packers: 'Sam' }],
    ['a packer that is null', { packers: [null, { id: 'p1', name: 'Sam' }] }],
    ['laundry days that are text', { laundryIntervalDays: 'weekly' }],
    ['a thoroughness that is a record', { thoroughness: { a: 1 } }],
    ['dates that are text', { createdAt: 'then', updatedAt: 'now' }],
    ['no id', { id: undefined }],
    ['a name that is a record', { name: { a: 1 } }],
    ['an item amount that is a record', { items: [item({ quantity: { a: 1 } as unknown as number })] }],
    ['an item in a category that is a record', { items: [item({ category: { a: 1 } as never })] }],
    ['an item for a packer who is not there', { items: [item({ assigneeId: 'nobody' })] }],
    ['two items with one id', { items: [item({ id: 'same' }), item({ id: 'same', name: 'Hat' })] }],
  ])('a trip with %s comes in as one the app can use', async (_label, over) => {
    const said = await imported(envelope({ ...greece(), ...over }));
    expect(said.title).toBe('Import complete');
    expect(trips()).toHaveLength(1);
    expect(trips().flatMap(tripProblems)).toEqual([]);
    expect(new Set(trips()[0].items.map((it) => it.id)).size).toBe(trips()[0].items.length);
    expect(trips()[0].items.length).toBe((over as Partial<Trip>).items?.length ?? greece().items.length);
  });

  test.each<[string, unknown, string]>([
    ['nothing but damaged trips', envelope(null, 5, { name: 'x' }), DAMAGED],
    ['a trip nested far too deep', `{"app":"packing-list","schema":1,"trips":[${'['.repeat(5000)}${']'.repeat(5000)}]}`, DAMAGED],
    ['text', 'not an export', "This file isn't a Packing List export."],
    ['only the first half of an export', JSON.stringify(envelope(greece())).slice(0, 900), DAMAGED],
    ['no format number', { ...envelope(greece()), schema: undefined }, DAMAGED],
    ['another app', { app: 'grocery-list', schema: 1, trips: [greece()] }, "This file isn't a Packing List export."],
    ['no trips', envelope(), "This export doesn't contain any trips."],
    ['trips that are not a list', { ...envelope(), trips: { a: greece() } }, DAMAGED],
    ['no trips section at all', { ...envelope(), trips: undefined }, DAMAGED],
    [
      'a later format',
      { ...envelope(greece()), schema: 2 },
      'This backup was made by a newer version of the app. Update Packing List and try again.',
    ],
  ])('a file holding %s adds nothing and says why', async (_label, file, why) => {
    useTripsStore.setState({ trips: [greece({ name: 'Mine' })] });
    const said = await imported(file);
    expect(said).toEqual({ title: "Couldn't import", body: why });
    expect(trips().map((t) => t.name)).toEqual(['Mine']);
  });

  test('a file far bigger than any real one is refused before it is read', async () => {
    mockSizes['picked.json'] = 200 * 1024 * 1024;
    const said = await imported(envelope(greece()));
    expect(said.title).toBe("Couldn't import");
    expect(mockReads).toEqual([]);
    expect(trips()).toEqual([]);
  });

  test('a file with far more items than any real one is refused whole', async () => {
    const many = Array.from({ length: 100_001 }, (_, i) => ({ id: `c${i}`, name: 'x' }));
    const said = await imported(envelope({ ...greece(), items: many }));
    expect(said.title).toBe("Couldn't import");
    expect(trips()).toEqual([]);
  });

  test('a byte-order mark some editors put in front does no harm', async () => {
    const said = await imported('\uFEFF' + JSON.stringify(envelope(greece())));
    expect(said.title).toBe('Import complete');
    expect(trips()).toHaveLength(1);
  });
});
