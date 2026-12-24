/**
 * Transfer layer — direct trust-core unit tests (mutation-survivor kill pass).
 *
 * The intent fuzzer (src/store/__tests__/intentFuzz.test.ts) proves the happy
 * round-trip; these tests pin down the truth tables the 2026-07-05 mutation run
 * showed were unobserved: every type guard's false case (what each field comes
 * in as, or what is left out, on a wrong-typed value, one field at a time), the
 * parseTransfer error paths with their EXACT user-facing messages (a mutant
 * that blanks a message must die — .message is surfaced directly in an Alert),
 * the lenient trip-info defaults, and mergeImported's naming and ids.
 *
 * A damaged entry costs only itself (since 2026-12): the rest of the file comes
 * in and `leftOut` is set. Until then one bad field refused the whole file.
 * What the person sees is in src/screens/__tests__/SettingsScreen.transfer.test.tsx.
 *
 * All invalid payloads are built as JSON text (parseTransfer's real input
 * domain). Non-finite numbers are spliced in as raw `1e999` (JSON.parse →
 * Infinity) since JSON.stringify can't emit them.
 */

import { readFileSync } from 'fs';
import { join } from 'path';
import {
  serializeTrips,
  parseTransfer,
  mergeImported,
  TransferError,
  TRANSFER_SCHEMA,
} from '../transfer';
import {
  LAUNDRY_DEFAULT_INTERVAL,
  THOROUGHNESS_DEFAULT,
  type Trip,
  type TripItem,
} from '../../data/trip';
import { tripProblems } from '../../qa/wellFormed';

const DAMAGED = "This export is damaged and can't be imported.";
const NOT_EXPORT = "This file isn't a Packing List export.";
const NEWER =
  'This backup was made by a newer version of the app. Update Packing List and try again.';
const NO_TRIPS = "This export doesn't contain any trips.";

// ---------------------------------------------------------------------------
// Builders — a fully valid envelope, then break exactly one thing per test.
// ---------------------------------------------------------------------------

const packer = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'p1',
  name: 'Sam',
  ...over,
});

const item = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'i1',
  name: 'Socks',
  category: 'Clothing',
  quantity: 2,
  assigneeId: 'shared',
  packed: false,
  source: 'generated',
  ...over,
});

const trip = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'trip-1',
  name: 'Beach',
  duration: 5,
  typeIds: ['essentials', 'beach'],
  packers: [packer()],
  items: [item()],
  canDoLaundry: true,
  laundryIntervalDays: 3,
  thoroughness: 'thorough',
  nameUpdatedAt: 1500,
  createdAt: 1000,
  updatedAt: 2000,
  ...over,
});

function envelopeText(trips: unknown[], over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    app: 'packing-list',
    schema: TRANSFER_SCHEMA,
    exportedAt: 123,
    trips,
    ...over,
  });
}

/** Assert parseTransfer rejects with a TransferError carrying EXACTLY msg. */
function expectRejects(text: string, msg: string): void {
  let err: unknown;
  try {
    parseTransfer(text);
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(TransferError);
  expect((err as Error).message).toBe(msg);
}

const rejectsDamaged = (text: string) => expectRejects(text, DAMAGED);

/** The one trip in a file that holds one. */
const onlyTrip = (text: string): Trip => {
  const { trips } = parseTransfer(text);
  expect(trips).toHaveLength(1);
  return trips[0];
};
/** An item as a person knows it: without the dates the import gave it. */
const withoutDates = ({ addedAt: _a, updatedAt: _u, packedAt: _p, ...rest }: TripItem) => rest;

// ---------------------------------------------------------------------------
// parseTransfer — the four error paths, exact messages
// ---------------------------------------------------------------------------

describe('parseTransfer error paths', () => {
  it('rejects non-JSON text as not-an-export', () => {
    expectRejects('this is not json {', NOT_EXPORT);
  });

  it('rejects a JSON primitive envelope as not-an-export', () => {
    expectRejects('42', NOT_EXPORT);
  });

  it('rejects a JSON array envelope as not-an-export', () => {
    expectRejects('[]', NOT_EXPORT);
  });

  it('rejects a foreign app tag as not-an-export', () => {
    expectRejects(envelopeText([trip()], { app: 'grocery-list' }), NOT_EXPORT);
  });

  it('rejects a newer schema with the update-the-app message', () => {
    expectRejects(envelopeText([trip()], { schema: TRANSFER_SCHEMA + 1 }), NEWER);
  });

  it('calls a schema that is missing or not a number damage, since no newer app wrote it', () => {
    for (const schema of ['1', null, undefined]) rejectsDamaged(envelopeText([trip()], { schema }));
  });

  it('calls one of our own files that was cut short damage, not a file from elsewhere', () => {
    const whole = serializeTrips([trip() as unknown as Trip]);
    for (const text of [whole, envelopeText([trip()]), '\uFEFF' + whole]) {
      for (const keep of [0.2, 0.5, 0.99]) rejectsDamaged(text.slice(0, Math.floor(text.length * keep)));
    }
  });

  it('accepts the current schema (the boundary is strictly greater-than)', () => {
    expect(parseTransfer(envelopeText([trip()], { schema: TRANSFER_SCHEMA })).trips).toHaveLength(1);
  });

  it('accepts an older schema', () => {
    expect(parseTransfer(envelopeText([trip()], { schema: 0 })).trips).toHaveLength(1);
  });

  it('rejects an empty trips array with the no-trips message', () => {
    expectRejects(envelopeText([]), NO_TRIPS);
  });

  it('calls a missing / non-array trips field damage, not a file with no trips', () => {
    rejectsDamaged(envelopeText([], { trips: undefined }));
    rejectsDamaged(envelopeText([], { trips: 'nope' }));
  });
});

// ---------------------------------------------------------------------------
// Trips — one broken field per test (guard truth table)
// ---------------------------------------------------------------------------

describe('a trip with one wrong field', () => {
  it.each<[string, unknown]>([
    ['null trip', null],
    ['array trip', []],
    ['string trip', 'trip'],
    ['non-array items', trip({ items: 'nope' })],
  ])('leaves out a %s, and only that', (_label, bad) => {
    rejectsDamaged(envelopeText([bad])); // nothing else in the file to add
    const read = parseTransfer(envelopeText([bad, trip({ id: 'good' })]));
    expect(read.trips.map((t) => t.id)).toEqual(['good']);
    expect(read.leftOut).toBe(true);
  });

  it.each<[string, Record<string, unknown>, Partial<Trip>]>([
    ['non-string name', { name: 7 }, { name: 'Untitled trip' }],
    ['non-numeric duration', { duration: '5' }, { duration: 3 }],
    ['typeIds with a non-string entry', { typeIds: ['essentials', 7] }, { typeIds: ['essentials'] }],
    ['non-array packers', { packers: 'nope' }, { packers: [{ id: 'me', name: 'Me' }] }],
  ])('keeps a trip with a %s, with a usable value in its place', (_label, over, fixed) => {
    const good = onlyTrip(envelopeText([trip()]));
    const file = parseTransfer(envelopeText([trip(over)]));
    const [read] = file.trips;
    expect(file.leftOut).toBe(true); // a value was lost, so the app says so
    expect({ ...read, items: read.items.map(withoutDates) }).toEqual({
      ...good,
      items: good.items.map(withoutDates),
      nameUpdatedAt: read.nameUpdatedAt,
      updatedAt: read.updatedAt,
      ...fixed,
    });
  });

  it('reads the trip types back from the items when they are not a list', () => {
    const items = [item({ fromTypeIds: ['beach'] }), item({ id: 'i2', name: 'Boots', fromTypeIds: ['hiking'] })];
    expect(onlyTrip(envelopeText([trip({ typeIds: 'nope', items })])).typeIds).toEqual(['beach', 'hiking']);
  });

  it('keeps any id that can be saved, and gives a trip without one a new one', () => {
    for (const id of ['x'.repeat(5000), ' padded ', ' ']) {
      expect(onlyTrip(envelopeText([trip({ id })])).id).toBe(id);
    }
    for (const id of [7, '', undefined, 'a\u0000b']) {
      expect(onlyTrip(envelopeText([trip({ id })])).id).toMatch(/^t[0-9a-z]+-[0-9a-z]+-[0-9a-z]*$/);
    }
  });

  it('two trips with one id come in as two trips', () => {
    const { trips } = parseTransfer(envelopeText([trip({ name: 'A' }), trip({ name: 'B' })]));
    expect(trips.map((t) => t.name)).toEqual(['A', 'B']);
    expect(new Set(trips.map((t) => t.id)).size).toBe(2);
  });

  it('dates a trip from now when the file has no usable creation date, or a future one', () => {
    const before = Date.now();
    for (const createdAt of ['1000', null, 0, -5, before + 1e9]) {
      const read = onlyTrip(envelopeText([trip({ createdAt, updatedAt: createdAt })]));
      expect(read.createdAt).toBeGreaterThanOrEqual(before);
      expect(read.createdAt).toBeLessThanOrEqual(Date.now());
    }
  });

  it('keeps a length the screens would not allow, as 1.0.15 does', () => {
    const read = parseTransfer(envelopeText([trip({ duration: 90 })]));
    expect(read.trips[0].duration).toBe(90);
    expect(read.leftOut).toBe(false);
  });

  it('replaces a non-finite duration', () => {
    const text = envelopeText([trip()]).replace('"duration":5', '"duration":1e999');
    expect(onlyTrip(text).duration).toBe(3);
  });

  it('reads a full trip through to an exact canonical object', () => {
    const before = Date.now();
    const read = parseTransfer(envelopeText([trip()]));
    expect(read.leftOut).toBe(false);
    const [t] = read.trips;
    expect(t.updatedAt).toBeGreaterThanOrEqual(before);
    // An import is a fresh start for merging: the dates it merges by are now.
    expect(t).toEqual({
      id: 'trip-1',
      name: 'Beach',
      duration: 5,
      typeIds: ['essentials', 'beach'],
      packers: [{ id: 'p1', name: 'Sam' }],
      items: [{ ...item(), assigneeId: 'shared', addedAt: t.updatedAt, updatedAt: t.updatedAt }],
      canDoLaundry: true,
      laundryIntervalDays: 3,
      thoroughness: 'thorough',
      nameUpdatedAt: t.updatedAt,
      createdAt: 1000,
      updatedAt: t.updatedAt,
    });
  });

  it('never shortens a name, of a trip, a packer or an item', () => {
    const long = 'Everything for the cabin, '.repeat(4000);
    const file = trip({ name: long, packers: [packer({ name: long })], items: [item({ name: long })] });
    const read = parseTransfer(envelopeText([file]));
    const [t] = read.trips;
    expect([t.name, t.packers[0].name, t.items[0].name]).toEqual([long, long, long]);
    expect(read.leftOut).toBe(false);
  });

  it('takes out of a name only what cannot be saved', () => {
    expect(onlyTrip(envelopeText([trip({ name: ' Oslo\u0000 \ud800' })])).name).toBe(' Oslo ');
    expect(onlyTrip(envelopeText([trip({ name: 'Oslo \ud83d\ude00' })])).name).toBe('Oslo \u{1F600}');
    expect(onlyTrip(envelopeText([trip({ name: '  ' })])).name).toBe('Untitled trip');
  });
});

describe('lenient trip-info defaults', () => {
  it.each<['minimalist' | 'normal' | 'thorough']>([['minimalist'], ['normal'], ['thorough']])(
    'preserves thoroughness %s exactly',
    (level) => {
      const t = onlyTrip(envelopeText([trip({ thoroughness: level })]));
      expect(t.thoroughness).toBe(level);
    }
  );

  it('defaults an unknown thoroughness to THOROUGHNESS_DEFAULT', () => {
    const t = onlyTrip(envelopeText([trip({ thoroughness: 'extreme' })]));
    expect(t.thoroughness).toBe(THOROUGHNESS_DEFAULT);
  });

  it('defaults a missing thoroughness to THOROUGHNESS_DEFAULT', () => {
    const t = onlyTrip(envelopeText([trip({ thoroughness: undefined })]));
    expect(t.thoroughness).toBe(THOROUGHNESS_DEFAULT);
  });

  it('preserves canDoLaundry true and false', () => {
    expect(onlyTrip(envelopeText([trip({ canDoLaundry: true })])).canDoLaundry).toBe(true);
    expect(onlyTrip(envelopeText([trip({ canDoLaundry: false })])).canDoLaundry).toBe(false);
  });

  it('defaults a missing or malformed canDoLaundry to false — never true', () => {
    expect(onlyTrip(envelopeText([trip({ canDoLaundry: undefined })])).canDoLaundry).toBe(false);
    expect(onlyTrip(envelopeText([trip({ canDoLaundry: 'yes' })])).canDoLaundry).toBe(false);
  });

  it('preserves a numeric laundryIntervalDays, defaults a missing/malformed one', () => {
    expect(onlyTrip(envelopeText([trip({ laundryIntervalDays: 7 })])).laundryIntervalDays).toBe(7);
    expect(
      onlyTrip(envelopeText([trip({ laundryIntervalDays: undefined })])).laundryIntervalDays
    ).toBe(LAUNDRY_DEFAULT_INTERVAL);
    expect(
      onlyTrip(envelopeText([trip({ laundryIntervalDays: 'weekly' })])).laundryIntervalDays
    ).toBe(LAUNDRY_DEFAULT_INTERVAL);
  });
});

// ---------------------------------------------------------------------------
// Packers and items — guard truth tables, one field at a time
// ---------------------------------------------------------------------------

describe('packers', () => {
  it.each<[string, unknown]>([
    ['null packer', null],
    ['string packer', 'Sam'],
    ['packer with no usable field', { id: 7, name: {} }],
  ])('leaves out a %s, and only that', (_label, bad) => {
    const read = parseTransfer(envelopeText([trip({ packers: [bad, packer()] })]));
    expect(read.trips[0].packers).toEqual([{ id: 'p1', name: 'Sam' }]);
    expect(read.leftOut).toBe(true);
  });

  it('keeps a packer with a name but no usable id, and one with an id but no usable name', () => {
    const packers = [{ name: 'Sam' }, packer({ id: 7, name: 'Maya' }), packer({ name: 7 })];
    const read = onlyTrip(envelopeText([trip({ packers })]));
    expect(read.packers.map((p) => p.name)).toEqual(['Sam', 'Maya', 'Packer']);
    expect(new Set(read.packers.map((p) => p.id)).size).toBe(3);
  });

  it('gives a repeated or reserved packer id a new one, so nobody is mixed up', () => {
    const packers = [packer(), packer({ name: 'Maya' }), packer({ id: 'shared', name: 'Lee' })];
    const read = onlyTrip(envelopeText([trip({ packers, items: [item({ assigneeId: 'p1' })] })]));
    expect(new Set([...read.packers.map((p) => p.id), 'shared']).size).toBe(4);
    expect(read.packers.find((p) => p.id === read.items[0].assigneeId)!.name).toBe('Sam');
  });

  it('keeps items with their packer when the packer needs a new id', () => {
    const packers = [packer({ id: 'a\u0000b', name: 'Lee' }), packer({ id: '', name: 'Kim' })];
    const items = [item({ assigneeId: 'a\u0000b' }), item({ id: 'i2', assigneeId: '' })];
    const read = onlyTrip(envelopeText([trip({ packers, items })]));
    const whose = (i: number) => read.packers.find((p) => p.id === read.items[i].assigneeId)?.name;
    expect([whose(0), whose(1)]).toEqual(['Lee', 'Kim']);
  });

  it('rebuilds a valid packer to exactly { id, name }', () => {
    const t = onlyTrip(envelopeText([trip({ packers: [packer({ extra: 'dropped' })] })]));
    expect(t.packers).toEqual([{ id: 'p1', name: 'Sam' }]);
  });
});

describe('items', () => {
  it.each<[string, unknown]>([
    ['null item', null],
    ['string item', 'Socks'],
    ['item with a non-string name', item({ name: 7 })],
    ['item with a blank name', item({ name: '  ' })],
  ])('leaves out a %s, and only that', (_label, bad) => {
    const read = parseTransfer(envelopeText([trip({ items: [bad, item({ id: 'i2', name: 'Hat' })] })]));
    expect(read.trips[0].items.map((it) => it.name)).toEqual(['Hat']);
    expect(read.leftOut).toBe(true);
  });

  it.each<[string, Record<string, unknown>]>([
    ['a category this version does not know', { category: 'Beach toys' }],
    ['an amount far past anything sensible', { quantity: 12_345_678 }],
    ['an amount the screens would not allow', { quantity: 0 }],
    ['every optional field left out', { fromTypeIds: undefined, userModified: undefined, originName: undefined }],
  ])('keeps an item with %s as it is', (_label, over) => {
    const read = parseTransfer(envelopeText([trip({ items: [item(over)] })]));
    expect(withoutDates(read.trips[0].items[0])).toEqual({ ...item(), ...over });
    expect(read.leftOut).toBe(false);
  });

  it('gives an item for a packer who is not on the trip to everyone, which is how it already looked', () => {
    const read = parseTransfer(envelopeText([trip({ items: [item({ assigneeId: 'p9' })] })]));
    expect(read.trips[0].items[0].assigneeId).toBe('shared');
    expect(read.leftOut).toBe(false);
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ['non-string category', { category: 7 }, { category: 'Misc' }],
    ['non-numeric quantity', { quantity: '3' }, { quantity: 1 }],
    ['null quantity', { quantity: null }, { quantity: 1 }],
    ['object quantity', { quantity: { n: 3 } }, { quantity: 1 }],
    ['non-string assigneeId', { assigneeId: 7 }, { assigneeId: 'shared' }],
    ['non-boolean packed', { packed: 'yes' }, { packed: false }],
    ['non-string source', { source: 7 }, { source: 'custom' }],
    ['fromTypeIds that are text', { fromTypeIds: 'beach' }, {}],
    ['userModified that is text', { userModified: 'yes' }, {}],
    ['originName that is a record', { originName: {} }, {}],
  ])('keeps an item with a %s, with a usable value in its place, and says so', (_label, over, fixed) => {
    const read = parseTransfer(envelopeText([trip({ items: [item(over)] })]));
    expect(withoutDates(read.trips[0].items[0])).toEqual({ ...item(), ...fixed });
    expect(read.leftOut).toBe(true);
  });

  it('replaces a non-finite quantity', () => {
    const text = envelopeText([trip()]).replace('"quantity":2', '"quantity":1e999');
    expect(onlyTrip(text).items[0].quantity).toBe(1);
  });

  it('gives an item without a usable id, or with a repeated one, a new one', () => {
    const items = [item(), item({ name: 'Hat' }), item({ id: 7, name: 'Map' })];
    const read = onlyTrip(envelopeText([trip({ items })]));
    expect(read.items.map((it) => it.name)).toEqual(['Socks', 'Hat', 'Map']);
    expect(new Set(read.items.map((it) => it.id)).size).toBe(3);
    expect(read.items[0].id).toBe('i1');
  });

  it('keeps where an item came from, and drops fields it does not know', () => {
    const rich = item({ fromTypeIds: ['beach'], userModified: true, originName: 'socks', packed: true });
    const t = onlyTrip(envelopeText([trip({ items: [{ ...rich, extra: 'dropped' }] })]));
    expect(t.items.map(withoutDates)).toEqual([rich]);
    expect(t.items[0].packedAt).toBe(t.updatedAt);
  });

  it('skips the deleted items older files hold, without calling the file damaged', () => {
    const items = [item(), item({ id: 'i2', name: 'Hat', deletedAt: 5 }), item({ id: 'i3', name: '', deletedAt: 5 })];
    const read = parseTransfer(envelopeText([trip({ items })]));
    expect(read.trips[0].items.map((it) => it.name)).toEqual(['Socks']);
    expect(read.leftOut).toBe(false);
  });

  it('says nothing about a key or dates it was never going to use', () => {
    const items = [{ ...item(), addedAt: 'x', updatedAt: null, packedAt: {}, packedUpdatedAt: -1 }];
    const over = { items, updatedAt: 'x', nameUpdatedAt: 'x', shareIdentity: { secret: 7 } };
    expect(parseTransfer(envelopeText([trip(over)])).leftOut).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// serializeTrips round-trip
// ---------------------------------------------------------------------------

describe('serializeTrips', () => {
  const asTrip = (over: Record<string, unknown> = {}) =>
    trip({
      items: [
        { ...item({ assigneeId: 'p1', packed: true, fromTypeIds: ['beach'], originName: 'socks' }), addedAt: 1, updatedAt: 1, packedAt: 1 },
        { ...item({ id: 'c2', name: 'Kite', source: 'custom', userModified: true }), addedAt: 1, updatedAt: 1 },
      ],
      ...over,
    }) as unknown as Trip;

  it('round-trips everything a person would recognise through parseTransfer', () => {
    const t = asTrip();
    const read = parseTransfer(serializeTrips([t]));
    expect(read.leftOut).toBe(false);
    expect(read.shared.size).toBe(0);
    const [back] = read.trips;
    expect({ ...back, items: back.items.map(withoutDates) }).toEqual({
      ...t,
      items: t.items.map(withoutDates),
      nameUpdatedAt: back.nameUpdatedAt,
      updatedAt: back.updatedAt,
    });
  });

  it('says that a trip was shared, and nothing that would let anyone join it', () => {
    const file = serializeTrips([
      asTrip({ shareIdentity: { secret: 'the-key-itself', createdAt: 1 } }),
      asTrip({ id: 'trip-2' }),
    ]);
    expect(file).not.toContain('the-key-itself');
    expect(JSON.parse(file).trips.map((t: { shared?: true }) => t.shared)).toEqual([true, undefined]);
    expect([...parseTransfer(file).shared]).toEqual(['trip-1']);
  });

  it('leaves deleted items out', () => {
    const file = serializeTrips([asTrip({ items: [item(), item({ id: 'i2', name: 'Hat', deletedAt: 5 })] })]);
    expect(file).not.toContain('Hat');
  });

  it('stamps the app tag and current schema', () => {
    const env = JSON.parse(serializeTrips([trip() as unknown as Trip]));
    expect(env.app).toBe('packing-list');
    expect(env.schema).toBe(TRANSFER_SCHEMA);
  });
});

// ---------------------------------------------------------------------------
// Files travel between versions, in both directions
// ---------------------------------------------------------------------------

describe('a phone on 1.0.15 and one on this version', () => {
  const states = JSON.parse(
    readFileSync(join(__dirname, '../../../qa/compat/states-1.0.15.json'), 'utf8')
  ).trips as Trip[];
  /** A trip as its owner knows it. */
  const known = (t: Trip) => ({
    name: t.name,
    duration: t.duration,
    typeIds: t.typeIds,
    packers: t.packers,
    canDoLaundry: t.canDoLaundry,
    laundryIntervalDays: t.laundryIntervalDays,
    thoroughness: t.thoroughness,
    items: t.items.filter((it) => it.deletedAt == null).map(withoutDates).map(({ packedUpdatedAt: _c, ...it }) => it),
  });

  it('a file from this version has everything 1.0.15 asks of one', () => {
    // 1.0.15 refuses a whole file over one missing field, so each is named here.
    const file = JSON.parse(serializeTrips(states));
    expect(file).toMatchObject({ app: 'packing-list', schema: 1 });
    const kinds = (o: Record<string, unknown>, fields: string[]) =>
      Object.fromEntries(fields.map((f) => [f, Array.isArray(o[f]) ? 'list' : typeof o[f]]));
    expect(file.trips).toHaveLength(states.length);
    for (const t of file.trips) {
      expect(kinds(t, ['id', 'name', 'duration', 'typeIds', 'packers', 'items', 'createdAt', 'updatedAt'])).toEqual({
        id: 'string', name: 'string', duration: 'number', typeIds: 'list', packers: 'list', items: 'list', createdAt: 'number', updatedAt: 'number',
      });
      for (const p of t.packers) expect(kinds(p, ['id', 'name'])).toEqual({ id: 'string', name: 'string' });
      for (const it of t.items)
        expect(kinds(it, ['id', 'name', 'category', 'quantity', 'assigneeId', 'packed', 'source'])).toEqual({
          id: 'string', name: 'string', category: 'string', quantity: 'number', assigneeId: 'string', packed: 'boolean', source: 'string',
        });
    }
    expect(file.trips.map(known)).toEqual(JSON.parse(JSON.stringify(states)).map(known));
  });

  it('this version opens a file 1.0.15 wrote, with everything in it but the key', () => {
    const file = readFileSync(join(__dirname, '../../../qa/compat/export-1.0.15.json'), 'utf8');
    const old = JSON.parse(file).trips as Trip[];
    const secrets = old.flatMap((t) => (t.shareIdentity ? [t.shareIdentity.secret] : []));
    expect(secrets.length).toBeGreaterThan(0);
    const read = parseTransfer(file);
    expect(read.leftOut).toBe(false);
    expect(read.trips.map(known)).toEqual(old.map(known));
    expect(read.trips.flatMap(tripProblems)).toEqual([]);
    expect(read.shared.size).toBe(secrets.length);
    for (const secret of secrets) expect(JSON.stringify(read)).not.toContain(secret);
  });
});

// ---------------------------------------------------------------------------
// mergeImported — collision id minting + rename
// ---------------------------------------------------------------------------

describe('mergeImported', () => {
  const asTrip = (over: Record<string, unknown> = {}) => trip(over) as unknown as Trip;

  it('without a collision keeps id and name and prepends imported trips', () => {
    const existing = [asTrip({ id: 'kept-1', name: 'Old' })];
    const imported = [asTrip({ id: 'incoming-1', name: 'New' })];
    const before = Date.now();
    const { trips: all, addedTrips } = mergeImported(existing, imported);
    expect(addedTrips).toHaveLength(1);
    expect(addedTrips[0].id).toBe('incoming-1');
    expect(addedTrips[0].name).toBe('New');
    expect(addedTrips[0].createdAt).toBe(1000); // preserved
    expect(addedTrips[0].updatedAt).toBeGreaterThanOrEqual(before); // reset to now
    expect(all.map((t) => t.id)).toEqual(['incoming-1', 'kept-1']);
    expect(all[1]).toBe(existing[0]); // existing trip untouched, same object
  });

  it('on id collision mints a fresh t-prefixed id and tags the name " (imported)"', () => {
    const existing = [asTrip({ id: 'dup-1', name: 'Beach' })];
    const imported = [asTrip({ id: 'dup-1', name: 'Beach' })];
    const { addedTrips } = mergeImported(existing, imported);
    expect(addedTrips[0].id).not.toBe('dup-1');
    // makeId('t') — the 't' prefix is load-bearing (matches store-minted trip ids).
    expect(addedTrips[0].id).toMatch(/^t[0-9a-z]+-[0-9a-z]+-[0-9a-z]+$/);
    expect(addedTrips[0].name).toBe('Beach (imported)');
  });

  it('a trip that was shared is marked, since the shared one may be rejoined beside it', () => {
    const incoming = [asTrip({ id: 'was-shared', name: 'Beach' }), asTrip({ id: 'private', name: 'Rome' })];
    const { addedTrips } = mergeImported([], incoming, new Set(['was-shared']));
    expect(addedTrips.map((t) => [t.id, t.name])).toEqual([
      ['was-shared', 'Beach (imported)'],
      ['private', 'Rome'],
    ]);
  });

  it('a second colliding import against the freshly minted id also gets a new id', () => {
    const existing = [asTrip({ id: 'dup-1' })];
    const imported = [asTrip({ id: 'dup-1', name: 'A' }), asTrip({ id: 'dup-1', name: 'B' })];
    const { addedTrips } = mergeImported(existing, imported);
    const ids = addedTrips.map((t) => t.id);
    expect(new Set(ids).size).toBe(2);
    expect(ids).not.toContain(undefined);
    expect(addedTrips.map((t) => t.name)).toEqual(['A (imported)', 'B (imported)']);
  });
});

// ---------------------------------------------------------------------------
// A number that only looks like one — never kept in a lenient field either
// ---------------------------------------------------------------------------

describe('numbers in lenient fields', () => {
  it('DEFAULTS a numeric-looking string — never preserves it', () => {
    const t = onlyTrip(envelopeText([trip({ laundryIntervalDays: '7' })]));
    expect(t.laundryIntervalDays).toBe(LAUNDRY_DEFAULT_INTERVAL);
  });

  it('DEFAULTS a non-finite number', () => {
    const text = envelopeText([trip({ laundryIntervalDays: 0 })]).replace(
      '"laundryIntervalDays":0',
      '"laundryIntervalDays":1e999'
    );
    expect(onlyTrip(text).laundryIntervalDays).toBe(LAUNDRY_DEFAULT_INTERVAL);
  });
});

// ---------------------------------------------------------------------------
// Files from versions up to 1.0.15 hold a shared trip's key. An import never
// takes it: the file may come from anyone, and whoever holds the key is in the
// trip. (Until 2026-12 the key was kept, so an import stayed on the trip.)
// ---------------------------------------------------------------------------

describe('a file that holds a sharing identity', () => {
  it.each<[string, unknown]>([
    ['a whole one', { secret: 'sek', createdAt: 42, extra: 'x' }],
    ['one with no date', { secret: 'sek' }],
    ['one with a key that is a number', { secret: 7, createdAt: 1 }],
  ])('%s: the trip comes in unshared, and is known to have been shared', (_label, shareIdentity) => {
    const read = parseTransfer(envelopeText([trip({ shareIdentity })]));
    expect('shareIdentity' in read.trips[0]).toBe(false);
    expect(JSON.stringify(read.trips)).not.toContain('sek');
    expect([...read.shared]).toEqual(['trip-1']);
  });

  it.each<[string, Record<string, unknown>]>([
    ['nothing', {}],
    ['text', { shareIdentity: 'nope' }],
    ['a "shared" that is text', { shared: 'yes' }],
  ])('%s in its place does not make a trip one that was shared', (_label, over) => {
    const read = parseTransfer(envelopeText([trip(over)]));
    expect('shareIdentity' in read.trips[0]).toBe(false);
    expect(read.shared.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// thoroughness — mutation survivor: the `=== 'normal'` clause's
// string literal replaced by `""`. An empty-string thoroughness is NOT a valid
// level, so it must DEFAULT; the mutant would newly match `'' === ''` and
// preserve the empty string.
// ---------------------------------------------------------------------------

describe('thoroughness empty-string', () => {
  it('defaults an empty-string thoroughness to THOROUGHNESS_DEFAULT (never keeps "")', () => {
    const t = onlyTrip(envelopeText([trip({ thoroughness: '' })]));
    expect(t.thoroughness).toBe(THOROUGHNESS_DEFAULT);
  });
});
