/**
 * What arrives over sync is checked before it is used.
 *
 * Two kinds of sender can hand the app a message: a relay, which can send any
 * frame it likes but cannot read or write what is inside, and someone who holds
 * a trip's key, whose app may be a different version or simply broken. Neither
 * may make a socket handler throw, leave an unusable record in the store, or
 * stop later messages from arriving.
 *
 * Everything here goes in at the socket and is read back from the real store:
 * real transport, real decryption, real engine, real merge. Only the socket,
 * the database and the two signing primitives are stand-ins.
 */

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
// @noble/* is pure ESM, which jest doesn't transform (see storeAndForward.test).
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

import { useTripsStore } from '../../store/trips';
import { saveTrip } from '../../store/db';
import { channelId, newSecret, open, seal } from '../crypto';
import { DropBoxTransport, LIVE_KIND, STORED_KIND } from '../transport';
import { _resetForTest as resetClock } from '../clock';
import { startSyncEngine, stopSyncEngine } from '../index';
import { useSyncStatusStore } from '../status';
import { clear as clearLog, entryCount, serializeCurrent } from '../../feedback/log';
import { tripProblems } from '../../qa/wellFormed';
import { addItemToTrip } from '../../screens/tripDetail/addItem';
import { applyTripInfo, applyTypeToggle, type Trip, type TripItem } from '../../data/trip';

class FakeWebSocket {
  static all: FakeWebSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];
  constructor(public url: string) {
    FakeWebSocket.all.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  /** A frame exactly as a relay would put it on the wire. */
  raw(data: unknown) {
    this.onmessage?.({ data });
  }
  receive(frame: unknown) {
    this.raw(JSON.stringify(frame));
  }
  events(): { id: string; kind: number; content: string }[] {
    return this.sent.map((s) => JSON.parse(s)).filter((m) => m[0] === 'EVENT').map((m) => m[1]);
  }
}

const SECRET = newSecret();
const CHANNEL = channelId(SECRET);
const DAY = 24 * 3600 * 1000;
const realWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;

let socket: FakeWebSocket;
let local: Trip;
let warn: jest.SpyInstance;
let seq = 0;

/** One relay event on our channel. `over` replaces fields. */
function event(content: unknown, over: object = {}): unknown[] {
  seq += 1;
  return [
    'EVENT',
    'sub',
    {
      id: `event-${seq}`,
      pubkey: 'f'.repeat(64),
      created_at: Math.floor(Date.now() / 1000),
      kind: STORED_KIND,
      tags: [['d', `${CHANNEL}:trip`], ['t', CHANNEL]],
      content,
      sig: '',
      ...over,
    },
  ];
}

/** A correctly encrypted message from someone who holds the key. Text is sent
 *  as it is, so a case can use JSON that JSON.stringify would never write. */
function fromPartner(payload: unknown, over: object = {}): void {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  socket.receive(event(seal(SECRET, text), over));
}

/** Their copy: newer than ours in every way, so it wins wherever it is let in. */
function partnerTrip(over: object = {}): object {
  return { ...local, id: 'partner-local-id', updatedAt: Date.now(), ...over };
}
function partnerItem(name: string, over: object = {}): TripItem {
  seq += 1;
  const at = Date.now();
  return {
    id: `c-theirs-${seq}`,
    name,
    category: 'Gear',
    quantity: 1,
    assigneeId: 'shared',
    packed: false,
    source: 'custom',
    addedAt: at,
    updatedAt: at,
    ...over,
  } as TripItem;
}

const theTrip = () => useTripsStore.getState().trips.find((t) => t.id === local.id)!;
const itemNames = () => theTrip().items.map((it) => it.name);

/** Everything the app now holds, and everything it wrote to disk, is usable,
 *  and what the person had before is still there. */
function expectHealthy(): void {
  expect(useTripsStore.getState().trips.flatMap(tripProblems)).toEqual([]);
  // What a restart would read back: the same records after a trip through JSON.
  const disk = (saveTrip as jest.Mock).mock.calls.map(([t]) => JSON.parse(JSON.stringify(t)));
  expect(disk.flatMap(tripProblems)).toEqual([]);
  expect(theTrip().name).toBe('Greece');
  expect(itemNames()).toEqual(expect.arrayContaining(['Compass', 'Swimsuit']));
}

/** The channel still works: an ordinary message gets through. */
function expectStillSyncing(): void {
  fromPartner(partnerTrip({ items: [...local.items, partnerItem('Kite')] }));
  expect(itemNames()).toContain('Kite');
}

beforeAll(() => {
  (globalThis as { WebSocket?: unknown }).WebSocket = FakeWebSocket;
});
afterAll(() => {
  (globalThis as { WebSocket?: unknown }).WebSocket = realWebSocket;
});

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['Date'] });
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  FakeWebSocket.all = [];
  useSyncStatusStore.setState({ bySecret: {} });
  // The person's own data is an hour old, so whatever the partner sends "now"
  // is newer and would win the merge if it were let in.
  resetClock();
  const ago = Date.now() - 3_600_000;
  const composed = applyTripInfo({
    name: 'Greece',
    duration: 4,
    typeIds: ['beach'],
    canDoLaundry: true,
    laundryIntervalDays: 3,
    thoroughness: 'thorough',
  });
  local = {
    id: 'mine',
    ...composed,
    nameUpdatedAt: ago,
    packers: [{ id: 'me', name: 'Me' }, { id: 'p-sam', name: 'Sam' }],
    items: [
      { ...partnerItem('Compass'), id: 'c-compass', quantity: 2, assigneeId: 'p-sam' },
      ...composed.items,
    ].map((it) => ({ ...it, addedAt: ago, updatedAt: ago })),
    shareIdentity: { secret: SECRET, createdAt: ago },
    createdAt: ago,
    updatedAt: ago,
  };
  useTripsStore.setState({ trips: [local], hydrated: true });
  startSyncEngine();
  socket = FakeWebSocket.all[0];
  socket.open();
  (saveTrip as jest.Mock).mockClear();
  clearLog();
});
afterEach(() => {
  stopSyncEngine();
  warn.mockRestore();
  jest.useRealTimers();
});

// ---------------------------------------------------------------------------
// What a relay can send: anything, but only on the outside of the envelope
// ---------------------------------------------------------------------------

describe('a relay frame that is not shaped like one', () => {
  test.each<[string, unknown]>([
    ['a number', 5],
    ['true', true],
    ['text', 't'],
    ['a record', { t: 1 }],
    ['a list holding null', [null]],
    ['a list holding null before the real tag', [null, ['t', CHANNEL]]],
  ])('tags that are %s are ignored', (_label, tags) => {
    expect(() => socket.receive(event('x', { tags }))).not.toThrow();
    expectHealthy();
    expectStillSyncing();
  });

  test.each<[string, string]>([
    ['not JSON', 'hello'],
    ['null', 'null'],
    ['a number', '7'],
    ['an empty list', '[]'],
    ['an event with nothing in it', '["EVENT"]'],
    ['an event that is null', '["EVENT","sub",null]'],
    ['an event that is text', '["EVENT","sub","x"]'],
    ['an event that is a list', '["EVENT","sub",[1,2]]'],
    ['an event with no fields', '["EVENT","sub",{}]'],
    ['an event with no tags', `["EVENT","sub",{"id":"a","kind":${STORED_KIND},"content":"x"}]`],
    ['a notice', '["NOTICE",{"a":1}]'],
    ['end of stored events', '["EOSE","sub"]'],
    ['nested far too deep', '['.repeat(100_000) + ']'.repeat(100_000)],
  ])('a frame that is %s is ignored', (_label, data) => {
    expect(() => socket.raw(data)).not.toThrow();
    expectHealthy();
    expectStillSyncing();
  });

  test('a frame that is not text is ignored', () => {
    for (const data of [undefined, null, 5, {}, new ArrayBuffer(8)])
      expect(() => socket.raw(data)).not.toThrow();
    expectStillSyncing();
  });

  test.each<[string, unknown]>([
    ['a record', { toString: 1, valueOf: 1 }],
    ['a list of records', [{ toString: 1, valueOf: 1 }]],
    ['missing', undefined],
  ])('a refusal whose reason is %s is handled', (_label, reason) => {
    const mine = socket.events()[0];
    expect(() => socket.receive(['OK', mine.id, false, reason])).not.toThrow();
    expectStillSyncing();
  });
});

describe('only a complete, sensible event is passed on', () => {
  function openTransport() {
    const onMessage = jest.fn();
    const tr = new DropBoxTransport(CHANNEL, onMessage, undefined, undefined, undefined, new Uint8Array(32).fill(3));
    tr.start();
    const ws = FakeWebSocket.all.at(-1)!;
    ws.open();
    return { tr, ws, onMessage };
  }

  test.each<[string, object]>([
    ['content is a number', { content: 5 }],
    ['content is a record', { content: { a: 1 } }],
    ['content is missing', { content: undefined }],
    ['id is missing', { id: undefined }],
    ['id is a number', { id: 5 }],
    ['id is a record', { id: { a: 1 } }],
  ])('dropped when %s', (_label, over) => {
    const { tr, ws, onMessage } = openTransport();
    ws.receive(event('sealed', over));
    expect(onMessage).not.toHaveBeenCalled();
    ws.receive(event('sealed'));
    expect(onMessage).toHaveBeenCalledTimes(1);
    tr.close();
  });

  test('a message of many megabytes is dropped before anything tries to read it', () => {
    const { tr, ws, onMessage } = openTransport();
    ws.receive(event('A'.repeat(8 * 1024 * 1024)));
    // Counted, so a failure does not print all eight megabytes.
    expect(onMessage.mock.calls.length).toBe(0);
    tr.close();
  });

  test.each<[string, unknown]>([
    ['thousands of years ahead', 1e14],
    ['not a real number', 1e300],
    ['negative', -1e12],
    ['text', 'tomorrow'],
  ])('a publish time that is %s never reaches the "last heard" line', (_label, created_at) => {
    fromPartner(partnerTrip(), { created_at });
    const at = useSyncStatusStore.getState().bySecret[SECRET]?.lastReceivedAt ?? null;
    if (at !== null) {
      expect(Number.isFinite(at)).toBe(true);
      expect(at).toBeGreaterThanOrEqual(0);
      expect(at).toBeLessThanOrEqual(Date.now() + 2 * DAY);
    }
    expectStillSyncing();
  });

  test('a partner whose phone clock is a day fast still syncs', () => {
    const at = Math.floor((Date.now() + DAY) / 1000);
    fromPartner(partnerTrip({ items: [...local.items, partnerItem('Lantern')] }), { created_at: at });
    expect(itemNames()).toContain('Lantern');
  });
});

describe('the diagnostic log stays small and quotes no message', () => {
  /** What a report would hold: the log itself plus anything sent to
   *  console.warn, which the app copies into the log. */
  const logged = () => serializeCurrent() + '\n' + warn.mock.calls.flat().map(String).join('\n');

  test('the wording of a refusal is not copied into it', () => {
    const mine = socket.events()[0];
    socket.receive(['OK', mine.id, false, 'wording of the refusal']);
    expect(logged()).not.toContain('wording of the refusal');
  });

  test('many refusals add only a few lines', () => {
    const mine = socket.events()[0];
    for (let i = 0; i < 2000; i++) socket.receive(['OK', mine.id, false, `refused ${i}`]);
    expect(entryCount() + warn.mock.calls.length).toBeLessThan(50);
  });

  test('many unreadable messages add only a few lines', () => {
    for (let i = 0; i < 2000; i++) socket.receive(event(`junk ${i}`));
    expect(entryCount() + warn.mock.calls.length).toBeLessThan(50);
    expectStillSyncing();
  });

  test('a message that cannot be used is never quoted in it', () => {
    try {
      fromPartner(
        partnerTrip({ name: 5, items: [null, { name: 'private words', updatedAt: 'private words' }] })
      );
    } catch {
      /* throwing is covered below */
    }
    expect(logged()).not.toContain('private words');
    expect(logged()).not.toContain(SECRET);
  });
});

// ---------------------------------------------------------------------------
// What a key holder can send: anything at all
// ---------------------------------------------------------------------------

describe('a message that is not a trip', () => {
  test.each<[string, string]>([
    ['null', 'null'],
    ['a number', '5'],
    ['text', '"Tent"'],
    ['a list', '[1,2]'],
    ['an empty record', '{}'],
    ['not JSON', 'Tent, stove'],
    ['a sharing identity that is text', '{"shareIdentity":"x"}'],
    ['an unknown kind of message', '{"_sync":"something-later","trips":5}'],
  ])('%s is ignored', (_label, text) => {
    expect(() => fromPartner(text)).not.toThrow();
    expect(theTrip()).toEqual(local);
    expectStillSyncing();
  });

  test('a trip that carries nothing but the key changes nothing', () => {
    expect(() => fromPartner({ shareIdentity: { secret: SECRET, createdAt: 1 } })).not.toThrow();
    expect(theTrip()).toEqual(local);
    expectStillSyncing();
  });

  test.each<[string, unknown]>([
    ['missing', undefined],
    ['null', null],
    ['text', 'Tent'],
    ['a number', 5],
    ['a record', { 0: 'Tent' }],
  ])('items that are %s leave this trip as it was', (_label, items) => {
    expect(() => fromPartner(partnerTrip({ items }))).not.toThrow();
    expectHealthy();
    expectStillSyncing();
  });
});

describe('one bad item does not cost the others', () => {
  test.each<[string, unknown]>([
    ['null', null],
    ['a number', 5],
    ['text', 'Stove'],
    ['a list', []],
    ['an empty record', {}],
    ['missing its name', partnerItem('x', { id: 'bad', name: undefined })],
    ['named with a number', partnerItem('x', { id: 'bad', name: 5 })],
    ['named with a record', partnerItem('x', { id: 'bad', name: { a: 1 } })],
    ['missing its id', partnerItem('Stove', { id: undefined })],
    ['given a record for an id', partnerItem('Stove', { id: { a: 1 } })],
  ])('an item that is %s', (_label, bad) => {
    expect(() =>
      fromPartner(partnerTrip({ items: [bad, ...local.items, partnerItem('Lantern')] }))
    ).not.toThrow();
    expect(itemNames()).toContain('Lantern');
    expectHealthy();
    expectStillSyncing();
  });

  // Sent as text: 1e999 is valid JSON and reads back as Infinity.
  test.each<[string, string, string]>([
    ['amount is infinite', 'quantity', '1e999'],
    ['amount is beyond counting', 'quantity', '1e308'],
    ['amount is zero', 'quantity', '0'],
    ['amount is negative', 'quantity', '-3'],
    ['amount is a fraction', 'quantity', '1.5'],
    ['amount is text', 'quantity', '"2"'],
    ['amount is null', 'quantity', 'null'],
    ['category is a record', 'category', '{"a":1}'],
    ['category is a number', 'category', '5'],
    ['category is null', 'category', 'null'],
    ['packer is a record', 'assigneeId', '{"a":1}'],
    ['packer is null', 'assigneeId', 'null'],
    ['packed mark is text', 'packed', '"no"'],
    ['packed mark is a number', 'packed', '1'],
    ['source is a number', 'source', '5'],
    ['source is null', 'source', 'null'],
    ['trip types are null', 'fromTypeIds', 'null'],
    ['trip types are text', 'fromTypeIds', '"beach"'],
    ['trip types hold a record', 'fromTypeIds', '[{"a":1}]'],
    ['edited mark is text', 'userModified', '"yes"'],
    ['original name is a record', 'originName', '{"a":1}'],
    ['last change is text', 'updatedAt', '"later"'],
    ['last change is null', 'updatedAt', 'null'],
    ['last change is infinite', 'updatedAt', '1e999'],
    ['last change is negative', 'updatedAt', '-1e999'],
    ['added date is text', 'addedAt', '"earlier"'],
    ['added date is negative', 'addedAt', '-5'],
    ['packed date is text', 'packedAt', '"later"'],
    ['packed clock is a record', 'packedUpdatedAt', '{}'],
    ['deleted date is text', 'deletedAt', '"later"'],
    ['deleted date is false', 'deletedAt', 'false'],
  ])('an item whose %s', (_label, field, value) => {
    const bad = JSON.stringify(partnerItem('Stove', { id: 'bad', [field]: '@@' })).replace('"@@"', value);
    const text = JSON.stringify(
      partnerTrip({ items: ['@@bad', ...local.items, partnerItem('Lantern')] })
    ).replace('"@@bad"', bad);
    expect(() => fromPartner(text)).not.toThrow();
    expect(itemNames()).toContain('Lantern');
    expectHealthy();
    expectStillSyncing();
  });

  test('a damaged copy of an item the person already has does not replace it', () => {
    const compass = local.items[0];
    for (const over of [
      { name: 5 },
      { name: null },
      { category: {} },
      { quantity: 'x' },
      { assigneeId: {} },
      { source: 5 },
    ]) {
      try {
        fromPartner(partnerTrip({ items: [{ ...compass, updatedAt: Date.now(), ...over }] }));
      } catch {
        /* throwing is covered above */
      }
    }
    expect(theTrip().items.find((it) => it.id === compass.id)).toEqual(compass);
    expectHealthy();
  });
});

describe('damaged trip-level fields', () => {
  const FIELDS: [string, string, string][] = [
    ['trip types are null', 'typeIds', 'null'],
    ['trip types are text', 'typeIds', '"beach"'],
    ['trip types are a record', 'typeIds', '{}'],
    ['trip types hold things that are not types', 'typeIds', '["beach",null,5,{"a":1}]'],
    ['packers are null', 'packers', 'null'],
    ['packers are text', 'packers', '"Sam"'],
    ['packers are a record', 'packers', '{}'],
    ['packers hold null', 'packers', '[null]'],
    ['packers hold text', 'packers', '["Sam"]'],
    ['a packer has no name', 'packers', '[{"id":"me"}]'],
    ['a packer is named with a record', 'packers', '[{"id":"me","name":{"a":1}}]'],
    ['a packer has no id', 'packers', '[{"name":"Sam"}]'],
    ['length is a record', 'duration', '{"a":1}'],
    ['length is null', 'duration', 'null'],
    ['length is text', 'duration', '"4"'],
    ['length is infinite', 'duration', '1e999'],
    ['length is enormous', 'duration', '1e9'],
    ['length is negative', 'duration', '-4'],
    ['length is a fraction', 'duration', '4.5'],
    ['laundry is text', 'canDoLaundry', '"yes"'],
    ['laundry days are a record', 'laundryIntervalDays', '{"a":1}'],
    ['laundry days are enormous', 'laundryIntervalDays', '1e9'],
    ['laundry days are zero', 'laundryIntervalDays', '0'],
    ['thoroughness is a record', 'thoroughness', '{"a":1}'],
    ['thoroughness is a word the app does not know', 'thoroughness', '"extreme"'],
    ['name is a number', 'name', '5'],
    ['name is a record', 'name', '{"a":1}'],
    ['name is null', 'name', 'null'],
    ['name is empty', 'name', '""'],
    ['name clock is text', 'nameUpdatedAt', '"later"'],
    ['last change is text', 'updatedAt', '"later"'],
    ['last change is infinite', 'updatedAt', '1e999'],
    ['last change is negative infinity', 'updatedAt', '-1e999'],
    ['created date is text', 'createdAt', '"earlier"'],
    ['created date is negative infinity', 'createdAt', '-1e999'],
    ['created date is null', 'createdAt', 'null'],
  ];
  const withField = (field: string, value: string) =>
    JSON.stringify(
      partnerTrip({
        // A later name clock too, so a damaged name would win if it were let in.
        nameUpdatedAt: Date.now(),
        items: [...local.items, partnerItem('Lantern')],
        [field]: '@@',
      })
    ).replace('"@@"', value);

  test.each(FIELDS)('%s: the rest of the trip still arrives', (_label, field, value) => {
    expect(() => fromPartner(withField(field, value))).not.toThrow();
    expect(itemNames()).toContain('Lantern');
    expectHealthy();
    expectStillSyncing();
  });

  test('a damaged part never replaces this phone\'s own', () => {
    for (const [, field, value] of FIELDS.filter(([, f]) => f !== 'updatedAt')) {
      if (/^(-?1e9|0|-4|4\.5)$/.test(value)) continue; // a number is taken as it was sent
      try {
        fromPartner(withField(field, value));
      } catch {
        /* throwing is covered above */
      }
      const { typeIds, packers, duration, canDoLaundry, laundryIntervalDays, thoroughness, name } = theTrip();
      expect({ field, typeIds, packers, duration, canDoLaundry, laundryIntervalDays, thoroughness, name }).toEqual({
        field,
        typeIds: local.typeIds,
        packers: local.packers,
        duration: local.duration,
        canDoLaundry: local.canDoLaundry,
        laundryIntervalDays: local.laundryIntervalDays,
        thoroughness: local.thoroughness,
        name: local.name,
      });
    }
  });

  test('the trip can still be edited and recomposed afterwards', () => {
    for (const [, field, value] of FIELDS) {
      try {
        fromPartner(withField(field, value));
      } catch {
        /* throwing is covered above */
      }
    }
    const before = itemNames();
    expect(() =>
      useTripsStore.getState().updateTrip(local.id, (t) => ({ ...t, ...applyTypeToggle(t, 'hiking') }))
    ).not.toThrow();
    expect(itemNames()).toEqual(expect.arrayContaining(before));
    expectHealthy();
  });
});

describe('amounts no trip could reach', () => {
  test('tens of thousands of items are not taken in', () => {
    const at = Date.now();
    const items = Array.from({ length: 60_000 }, (_, i) => ({
      id: `x${i}`,
      name: `x${i}`,
      category: 'Misc',
      quantity: 1,
      assigneeId: 'shared',
      packed: false,
      source: 'custom',
      addedAt: at,
      updatedAt: at,
    }));
    expect(() => fromPartner(partnerTrip({ items }))).not.toThrow();
    expect(theTrip().items.length).toBeLessThan(10_000);
    expectHealthy();
    expectStillSyncing();
  });

  test('a deeply nested item does not stop the trip syncing', () => {
    const deep = '['.repeat(50_000) + ']'.repeat(50_000);
    const odd = partnerItem('Stove', { later: '@@' });
    const send = (...items: TripItem[]) =>
      fromPartner(
        JSON.stringify(partnerTrip({ items: [...local.items, odd, ...items] })).replace('"@@"', deep)
      );
    expect(() => {
      send();
      send();
      send(partnerItem('Lantern'));
    }).not.toThrow();
    expect(itemNames()).toContain('Lantern');
  });
});

describe('what a later version adds', () => {
  test('a field this version does not know stays on the item, and goes back out with it', () => {
    fromPartner(
      partnerTrip({ items: [...local.items, partnerItem('Lantern', { id: 'c-lantern', later: { a: [1] } })] })
    );
    socket.sent = [];
    useTripsStore.getState().updateTrip(local.id, (t) => ({
      ...t,
      items: t.items.map((it) => (it.id === 'c-lantern' ? { ...it, quantity: 3 } : it)),
    }));
    jest.advanceTimersByTime(700);
    const sent = JSON.parse(open(SECRET, socket.events()[0].content) as string) as Trip;
    expect(sent.items.find((it) => it.id === 'c-lantern')).toMatchObject({ quantity: 3, later: { a: [1] } });
  });
});

describe('sending', () => {
  test('after a bad message, this phone still sends its own edits in the usual form', () => {
    try {
      fromPartner(partnerTrip({ items: [null] }));
    } catch {
      /* throwing is covered above */
    }
    socket.sent = [];
    useTripsStore.getState().updateTrip(local.id, (t) => addItemToTrip(t, 'Bananas', 'Food'));
    jest.advanceTimersByTime(700);
    const events = socket.events();
    expect(events.map((e) => e.kind)).toEqual([LIVE_KIND, STORED_KIND]);
    const sent = JSON.parse(open(SECRET, events[1].content) as string) as Trip;
    expect(sent.items.map((it) => it.name)).toEqual(expect.arrayContaining(['Compass', 'Bananas']));
  });
});

describe('a second copy of a healthy item, with something wrong', () => {
  // A phone on 1.0.15 doesn't check what arrives: of two rows with one name it
  // keeps the newer, odd one and retires the healthy one. The item has to stay
  // on this phone too, though this phone had already settled it the other way.
  test.each<[string, object]>([
    ['an amount that is text', { quantity: '3' }],
    ['a packer that is a number', { assigneeId: 7 }],
    ['a source the app does not know', { source: 'magic' }],
    ['a space as its id', { id: ' ' }],
    ['nothing as its id', { id: '' }],
  ])('does not make the item disappear once a partner keeps the other copy: %s', (_label, over) => {
    const live = () => theTrip().items.filter((it) => it.deletedAt == null && it.name === 'Compass');
    const healthy = local.items[0];
    const odd = { ...healthy, id: 'c-odd', addedAt: Date.now(), updatedAt: Date.now(), ...over };
    const rest = local.items.slice(1);

    fromPartner(partnerTrip({ items: [healthy, odd, ...rest] }));
    expect(live()).toHaveLength(1);
    const kept = { ...healthy, deletedAt: healthy.updatedAt };
    for (let i = 0; i < 2; i++) {
      fromPartner(partnerTrip({ items: [kept, odd, ...rest] }));
      expect(live()).toHaveLength(1);
    }
    expectHealthy();
  });
});
