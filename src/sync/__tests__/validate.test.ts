/**
 * The rules for what a usable trip, packer and item is (../validate.ts).
 *
 * What a bad message or a bad saved row does to the APP is covered by
 * hostileInput.test.ts and hydrateRepair.test.tsx. This file covers what makes
 * the rules safe to apply on every phone: they leave alone whatever the app
 * made, they depend on nothing but the record, a repair never beats a healthy
 * copy, and phones that meet the same bad record still end up agreeing.
 *
 * The sync simulations (syncSim, intentFuzz) also pass every message they
 * exchange through receivedTrip and fail if it comes back changed.
 */

// Pure ESM, and only signing needs them; this file reads one limit off transport.
jest.mock('@noble/curves/secp256k1.js', () => ({}));
jest.mock('@noble/hashes/sha2.js', () => ({}));
jest.mock('@noble/hashes/utils.js', () => ({}));

import { readFileSync } from 'fs';
import { join } from 'path';
import naclUtil from 'tweetnacl-util';
import { MAX_RECORDS, receivedTrip, usableItem, usableTrip } from '../validate';
import { mergeTrip } from '../merge';
import { MAX_FRAME_CHARS } from '../transport';
import { open, seal } from '../crypto';
import { composeItems, TRIP_TYPES, type Trip, type TripItem } from '../../data/trip';
import { makeId } from '../../lib/id';

const KEY = 'Q'.repeat(43) + '='; // 32 bytes in base64, like every real one
const AT = 1_790_000_000_000;

const json = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
function item(over: object = {}): TripItem {
  return {
    id: 'c1',
    name: 'Kite',
    category: 'Gear',
    quantity: 1,
    assigneeId: 'shared',
    packed: false,
    source: 'custom',
    addedAt: AT,
    updatedAt: AT,
    ...over,
  };
}
function trip(over: object = {}): Trip {
  return {
    id: 't1',
    name: 'Greece',
    nameUpdatedAt: AT,
    duration: 5,
    typeIds: ['beach'],
    packers: [{ id: 'me', name: 'Me' }, { id: 'p1', name: 'Sam' }],
    items: [item()],
    canDoLaundry: true,
    laundryIntervalDays: 3,
    thoroughness: 'thorough',
    shareIdentity: { secret: KEY, createdAt: AT },
    createdAt: AT,
    updatedAt: AT,
    ...over,
  };
}

describe('what the app makes is left exactly alone', () => {
  const { trips } = JSON.parse(
    readFileSync(join(__dirname, '../../../qa/compat/states-1.0.15.json'), 'utf8')
  ) as { trips: Trip[] };

  test('trips made by 1.0.15', () => {
    expect(trips.length).toBeGreaterThan(8);
    const items = trips.flatMap((t) => t.items);
    // The set covers what is easy to get wrong.
    expect(items.some((it) => it.deletedAt != null && it.name === '')).toBe(true);
    expect(trips.some((t) => new Set(t.items.map((it) => it.id)).size < t.items.length)).toBe(true);
    expect(trips.some((t) => t.nameUpdatedAt === 0)).toBe(true);
    for (const t of trips) {
      const before = json(t);
      expect(usableTrip(t)).toBe(t);
      expect(receivedTrip(t)).toBe(t);
      expect(t).toEqual(before);
    }
  });

  test('every item every trip type brings, for any length', () => {
    const typeIds = TRIP_TYPES.map((type) => type.id);
    for (const duration of [1, 7, 60]) {
      const items = composeItems(typeIds, duration);
      const t = trip({ typeIds, duration, items });
      expect(items.length).toBeGreaterThan(50);
      expect(usableTrip(t)).toBe(t);
    }
  });

  test('trips from before the newer fields existed', () => {
    const { canDoLaundry: _c, laundryIntervalDays: _l, thoroughness: _t, nameUpdatedAt: _n, ...old } = trip();
    expect(usableTrip(old)).toBe(old);
  });

  test('fields a later version adds, on any record', () => {
    const later = { later: { deep: ['kept', 1, null] } };
    const t = {
      ...trip({ items: [{ ...item(), ...later }], packers: [{ id: 'me', name: 'Me', ...later }] }),
      ...later,
    };
    expect(usableTrip(t)).toBe(t);
  });

  test('a category or trip type a later version adds', () => {
    const t = trip({ typeIds: ['beach', 'sailing'], items: [item({ category: 'Beach toys', fromTypeIds: ['sailing'] })] });
    expect(usableTrip(t)).toBe(t);
  });

  test('any text as an id, a space or nothing included, since that is how 1.0.15 merges them', () => {
    for (const id of [' ', '', 'x'.repeat(5000), 'toString']) {
      const t = trip({ id, packers: [{ id, name: 'Me' }], items: [item({ id, assigneeId: id }), item({ id, deletedAt: AT })] });
      expect(usableTrip(t)).toBe(t);
    }
  });

  test('text the app would not have written itself but can show', () => {
    const t = trip({ typeIds: [''], packers: [{ id: 'p', name: '' }], items: [item({ name: '', category: ' ' })] });
    expect(usableTrip(t)).toBe(t);
  });

  test('a number outside what the screens allow, since 1.0.15 imports and syncs those', () => {
    for (const n of [12_345_678, 90, 2.4, 0, -3]) {
      const t = trip({ duration: n, laundryIntervalDays: n, items: [item({ quantity: n })] });
      expect(usableTrip(t)).toBe(t);
    }
  });
});

/** One bad thing at a time, on a record that is otherwise fine. */
const BAD_ITEMS: [string, object][] = [
  ['a category that is not text', { category: 7 }],
  ['no quantity', { quantity: undefined }],
  ['a quantity that is text', { quantity: '3' }],
  ['a quantity too large to count with', { quantity: 1e300 }],
  ['a packer that is not text', { assigneeId: 7 }],
  ['a source the app does not know', { source: 'magic' }],
  ['trip types that are text', { fromTypeIds: 'beach' }],
  ['an edited mark that is text', { userModified: 'yes' }],
  ['an original name that is a record', { originName: {} }],
  ['a last change that is text', { updatedAt: 'today' }],
  ['a negative last change', { updatedAt: -5 }],
  ['a deletion date that is text', { deletedAt: 'yes' }],
  ['no id', { id: undefined }],
  ['a field nested past any sense', { extra: JSON.parse('['.repeat(200) + ']'.repeat(200)) }],
];

describe('a repair of an item', () => {
  test.each(BAD_ITEMS)('keeps the item, and is itself fine: %s', (_label, bad) => {
    const raw = item(bad);
    const before = json(raw);
    const fixed = usableItem(raw)!;
    expect(fixed).not.toBe(raw);
    expect(fixed.name).toBe('Kite');
    expect(usableItem(fixed)).toBe(fixed);
    expect(json(raw)).toEqual(before); // what was handed in is not touched
    expect(usableItem(item(bad))).toEqual(fixed); // and the answer never varies
  });

  test.each(BAD_ITEMS.filter(([label]) => !/no id|nested/.test(label)))(
    'never replaces a healthy copy, whichever comes first: %s',
    (_label, bad) => {
      const healthy = trip({ items: [item({ quantity: 4, updatedAt: AT - 1000 })] });
      const damaged = usableTrip(trip({ items: [item(bad)] }))!;
      expect(mergeTrip(healthy, damaged).items).toEqual(healthy.items);
      expect(mergeTrip(damaged, healthy).items).toEqual(healthy.items);
    }
  );

  test('of its source keeps it from being dropped or overwritten when the trip changes', () => {
    const fixed = usableItem(item({ source: undefined }))!;
    expect(composeItems([], 5, [fixed]).map((it) => it.name)).toEqual(['Kite']);
  });

  test('of a packed mark costs only the packed mark', () => {
    const fixed = usableItem(item({ packed: 'yes', packedAt: AT, packedUpdatedAt: AT, quantity: 3 }))!;
    expect(fixed).toEqual(item({ quantity: 3 }));
    expect(Object.keys(fixed)).not.toContain('packedAt');
    expect(usableItem(item({ packed: true, packedAt: 'x', packedUpdatedAt: AT }))).toEqual(
      item({ packed: true, packedUpdatedAt: AT })
    );
  });

  test('of a deletion is still a deletion, with its date', () => {
    const gone = usableItem(item({ name: null, category: null, quantity: 'x', deletedAt: AT, updatedAt: AT }))!;
    expect(gone).toMatchObject({ id: 'c1', name: '', deletedAt: AT, updatedAt: AT });
    const here = trip({ items: [item({ updatedAt: AT - 1000 })] });
    expect(mergeTrip(here, trip({ items: [gone] })).items[0].deletedAt).toBe(AT);
  });

  test('gives rows without an id the same id on every phone, and different rows different ones', () => {
    const rows = ['Kite', 'Rope'].map((name) => ({ ...item({ name }), id: undefined }));
    const [a, b] = [usableTrip(trip({ items: rows }))!, usableTrip(json(trip({ items: rows })))!];
    expect(a.items.map((it) => it.id)).toEqual(b.items.map((it) => it.id));
    expect(new Set(a.items.map((it) => it.id)).size).toBe(2);
  });
});

const BAD_TRIPS: [string, object, Partial<Trip>][] = [
  ['no length', { duration: undefined }, { duration: 3 }],
  ['a length that is text', { duration: '9' }, { duration: 3 }],
  ['a length too large to count with', { duration: 1e300 }, { duration: 3 }],
  ['laundry days that are a record', { laundryIntervalDays: {} }, { laundryIntervalDays: 4 }],
  ['a laundry choice that is text', { canDoLaundry: 'yes' }, { canDoLaundry: false }],
  ['a thoroughness the app does not know', { thoroughness: 'extreme' }, { thoroughness: 'normal' }],
  ['no trip types', { typeIds: undefined }, { typeIds: [] }],
  ['a trip type that is null', { typeIds: [null, 'cold'] }, { typeIds: ['cold'] }],
  ['no packers', { packers: undefined }, { packers: [{ id: 'me', name: 'Me' }] }],
  ['only packers that make no sense', { packers: [null, {}] }, { packers: [{ id: 'me', name: 'Me' }] }],
  ['a packer with no name', { packers: [{ id: 'p1' }] }, { packers: [{ id: 'p1', name: 'Packer' }] }],
  ['a packer with no id', { packers: [{ name: 'Sam' }] }, { packers: [{ id: 'p-Sam', name: 'Sam' }] }],
  ['a last change that is text', { updatedAt: 'today' }, {}],
];

describe('a repair of a trip', () => {
  test.each(BAD_TRIPS)('keeps the trip and everything in it: %s', (_label, bad, fixes) => {
    const raw = trip(bad);
    const before = json(raw);
    const fixed = usableTrip(raw)!;
    expect(fixed).toEqual({ ...trip(), ...fixes, updatedAt: 0 });
    expect(usableTrip(fixed)).toBe(fixed);
    expect(json(raw)).toEqual(before);
  });

  test.each(BAD_TRIPS)('never replaces a healthy copy, whichever comes first: %s', (_label, bad) => {
    const healthy = trip({ duration: 12, typeIds: ['cold'], updatedAt: AT - 1000 });
    const damaged = usableTrip(trip(bad))!;
    for (const merged of [mergeTrip(healthy, damaged), mergeTrip(damaged, healthy)]) {
      expect(merged).toMatchObject({
        duration: 12,
        typeIds: ['cold'],
        packers: healthy.packers,
        canDoLaundry: true,
        laundryIntervalDays: 3,
        thoroughness: 'thorough',
      });
    }
  });

  test('of its types keeps the ones its items came from, so none of them go', () => {
    const items = composeItems(['beach', 'cold'], 5);
    const fixed = usableTrip(trip({ typeIds: 'beach', items }))!;
    expect([...fixed.typeIds].sort()).toEqual(['beach', 'cold']);
    expect(composeItems(fixed.typeIds, 5, fixed.items).length).toBe(items.length);
  });

  test('of its types does not switch back on one whose items were all deleted', () => {
    const items = composeItems(['cold'], 5).map((it) => ({ ...it, deletedAt: AT }));
    expect(usableTrip(trip({ typeIds: null, items }))!.typeIds).toEqual([]);
  });

  test('of a name keeps the trip, and never renames the other phone', () => {
    for (const name of [undefined, 5, '', '  ']) {
      const fixed = usableTrip(trip({ name }))!;
      expect(fixed.name).toBe('Untitled trip');
      expect(fixed.updatedAt).toBe(AT); // the name has a date of its own
      expect(mergeTrip(trip(), fixed).name).toBe('Greece');
      expect(mergeTrip(fixed, trip()).name).toBe('Greece');
    }
  });

  test('of a creation date does not make the trip look older than it is', () => {
    expect(mergeTrip(trip(), usableTrip(trip({ createdAt: 'x' }))!).createdAt).toBe(AT);
  });
});

describe('what is left out', () => {
  test.each<[string, unknown]>([
    ['nothing', null],
    ['text', 'Kite'],
    ['a list', []],
    ['a row with no name', item({ name: undefined })],
    ['a deletion that does not say of what', item({ id: undefined, deletedAt: AT })],
  ])('a row that is %s', (_label, row) => {
    expect(usableItem(row)).toBeNull();
    expect(usableTrip(trip({ items: [row, item()] }))!.items).toEqual([item()]);
  });

  test.each<[string, object]>([
    ['no items', { items: undefined }],
    ['items that are null', { items: null }],
    ['items that are a record', { items: {} }],
    ['no id', { id: undefined }],
  ])('a trip with %s, rather than calling it empty', (_label, bad) => {
    expect(usableTrip(trip(bad))).toBeNull();
  });

  test('comes to no harm when a phone that kept it sends it later', () => {
    const good = trip({ items: [item(), item({ id: 'c2', name: 'Rope' })] });
    const partly = usableTrip(trip({ items: [item(), null] }))!;
    expect(mergeTrip(partly, good).items).toEqual(good.items);
    expect(mergeTrip(good, partly).items).toEqual(good.items);
  });
});

describe('two phones that meet the same bad records', () => {
  test('agree, in whatever order things reach them', () => {
    const bad = [
      ...BAD_ITEMS.map(([, over], i) =>
        trip({ items: [item({ id: `c${i}`, name: `Item ${i}`, ...over })], updatedAt: AT + i })
      ),
      ...BAD_TRIPS.map(([, over]) => trip(over)),
    ];
    const healthy = trip({
      items: BAD_ITEMS.map((_, i) => item({ id: `c${i}`, name: `Item ${i}`, quantity: 2 })),
    });
    const messages = [...bad, healthy];
    const afterwards = (order: Trip[]) => {
      const end = order.map((m) => receivedTrip(json(m))!).reduce(mergeTrip, trip({ items: [], updatedAt: 1 }));
      return { ...end, items: [...end.items].sort((a, b) => a.id.localeCompare(b.id)) };
    };
    const forwards = afterwards(messages);
    expect(afterwards([...messages].reverse())).toEqual(forwards);
    expect(afterwards([...messages, ...messages])).toEqual(forwards);
    for (const it of healthy.items) expect(forwards.items.find((x) => x.id === it.id)).toBeDefined();
  });
});

describe('fields named like something every object has', () => {
  const deep = (levels: number): unknown => JSON.parse('['.repeat(levels) + ']'.repeat(levels));
  /** The record with one more field, as it arrives: read from text, because
   *  copying a field called __proto__ would lose it. */
  const plus = <T extends object>(record: T, key: string, value: unknown): T =>
    JSON.parse(`{${JSON.stringify(key)}:${JSON.stringify(value)},${JSON.stringify(record).slice(1)}`);
  const KEYS = ['constructor', 'toString', 'hasOwnProperty', '__proto__', 'items', 'packers', 'later'];

  test.each(KEYS)('%s is looked into like any other field of an item or a packer', (key) => {
    for (const [levels, kept] of [[20, true], [200, false]] as const) {
      const t = trip({
        items: [plus(item(), key, deep(levels))],
        packers: [plus({ id: 'me', name: 'Me' }, key, deep(levels))],
      });
      const fixed = usableTrip(t)!;
      expect(Object.keys(fixed.items[0]).includes(key)).toBe(kept);
      expect(Object.keys(fixed.packers[0]).includes(key)).toBe(kept);
      expect(usableTrip(fixed)).toBe(fixed);
      if (kept) expect(fixed).toBe(t);
    }
  });

  test.each(KEYS.filter((k) => k !== 'items' && k !== 'packers'))('%s, on a trip', (key) => {
    const fixed = usableTrip(plus(trip(), key, deep(200)))!;
    expect(Object.keys(fixed)).not.toContain(key);
    expect(Object.getPrototypeOf(fixed)).toBe(Object.prototype);
  });
});

describe('sharing keys', () => {
  test('any key 1.0.15 could sync with is kept, whatever its length or spelling', () => {
    const lengths = Array.from({ length: 40 }, (_, i) => naclUtil.encodeBase64(new Uint8Array(i + 1).fill(i + 1)));
    for (const secret of [...lengths, KEY.slice(0, 42) + 'R=']) {
      expect(open(secret, seal(secret, 'hello'))).toBe('hello');
      const t = trip({ shareIdentity: { secret, createdAt: AT } });
      expect(usableTrip(t)).toBe(t);
      expect(receivedTrip(t)).toBe(t);
    }
  });

  test('one that cannot work is dropped, and the trip stays', () => {
    const secrets = ['short', '', ' ', 'n\u00f8t base64!', 5, KEY.slice(0, -1)];
    const bad = secrets.map((secret) => ({ secret, createdAt: AT }));
    for (const shareIdentity of ['x', 5, null, {}, ...bad]) {
      const fixed = usableTrip(trip({ shareIdentity }))!;
      expect(fixed).not.toHaveProperty('shareIdentity');
      expect(fixed.items).toEqual([item()]);
      expect(fixed.updatedAt).toBe(AT);
    }
  });

  test('a good one with a bad date stays usable', () => {
    const fixed = usableTrip(trip({ shareIdentity: { secret: KEY, createdAt: 'x' } }))!;
    expect(fixed.shareIdentity).toEqual({ secret: KEY, createdAt: 0 });
  });
});

describe('how much is accepted', () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => item({ id: `c${i}` }));

  test('a full message is, one more is not', () => {
    const full = trip({ items: many(MAX_RECORDS) });
    expect(receivedTrip(full)).toBe(full);
    expect(receivedTrip(trip({ items: many(MAX_RECORDS + 1) }))).toBeNull();
    expect(receivedTrip(trip({ packers: Array.from({ length: MAX_RECORDS + 1 }, () => ({ id: 'p', name: 'P' })) }))).toBeNull();
    expect(receivedTrip(trip({ typeIds: Array.from({ length: MAX_RECORDS + 1 }, () => 'beach') }))).toBeNull();
  });

  test('the transport stops a trip long before the count does', () => {
    // The smallest items the app can make: one letter, typed in.
    const items = many(MAX_RECORDS).map((it) => ({ ...it, id: makeId('c'), name: 'x', category: 'Food' }));
    expect(seal(KEY, JSON.stringify(trip({ items }))).length).toBeGreaterThan(MAX_FRAME_CHARS);
  });

  test('never applies to what is already saved on the phone', () => {
    const big = trip({ items: many(MAX_RECORDS + 1) });
    expect(usableTrip(big)).toBe(big);
  });
});
