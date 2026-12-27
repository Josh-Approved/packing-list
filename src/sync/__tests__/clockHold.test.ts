/**
 * A phone whose clock is, or was, wrong by more than a day.
 *
 * Two phones, each with its own real store, real clock and a small disk, so that
 * closing and opening the app is the real start-up. What one sends the other is
 * what the engine would send (tripToSend); a live message also carries the
 * sender's time (heardTime), and one kept by a relay does not.
 */

jest.mock('../transport', () => ({ DropBoxTransport: class {}, RELAYS: [] }));
jest.mock('../../store/db', () => {
  const disk = new Map<string, string>();
  return {
    loadAllTrips: async () => [...disk.values()].map((t) => JSON.parse(t)),
    saveTrip: async (t: { id: string }) => void disk.set(t.id, JSON.stringify(t)),
    deleteTripFromDb: async (id: string) => void disk.delete(id),
    wipe: () => disk.clear(),
    getAppSetting: async () => null,
    setAppSetting: async () => {},
  };
});
jest.mock('../../storage/kv', () => {
  const kv = new Map<string, string>();
  return {
    getSyncMeta: async (k: string) => kv.get(k) ?? null,
    setSyncMeta: async (k: string, v: string) => void kv.set(k, v),
    wipe: () => kv.clear(),
  };
});

import type { Trip, TripItem } from '../../data/trip';
import { LogicalClock, MAX_SKEW_MS } from '../clock';
import { holdAtStart, lowered, readHold, settleHold } from '../clockHold';

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const SECRET = 'Q'.repeat(43) + '=';
const T0 = 1_750_000_000_000;

let real = T0;
let offset = 0; // of the phone now in use
beforeEach(() => {
  real = T0;
  offset = 0;
});
// Set before the phones are made: their clocks keep the function they find then.
const trueNow = Date.now;
Date.now = () => real + offset;
afterAll(() => {
  Date.now = trueNow;
});

function loadModules() {
  let mods!: {
    trips: typeof import('../../store/trips');
    clock: typeof import('../clock');
    db: { wipe(): void };
    kv: { wipe(): void };
  };
  jest.isolateModules(() => {
    mods = {
      trips: require('../../store/trips'),
      clock: require('../clock'),
      db: require('../../store/db'),
      kv: require('../../storage/kv'),
    };
  });
  return mods;
}

class Phone {
  offset = 0;
  private mods = loadModules();

  /** Do something on this phone, by its own clock. */
  private as<T>(work: () => T): T {
    offset = this.offset;
    try {
      return work();
    } finally {
      offset = 0;
    }
  }
  private get store() {
    return this.mods.trips.useTripsStore.getState();
  }
  async wipe() {
    this.offset = 0;
    this.mods.db.wipe();
    this.mods.kv.wipe();
    await this.open();
  }
  /** Close the app and open it again: only the disk is kept. */
  async reopen() {
    await this.as(() => this.store.flushPending());
    await this.open();
  }
  private async open() {
    this.mods.clock._resetForTest();
    this.mods.trips.useTripsStore.setState({ trips: [], hydrated: false });
    offset = this.offset;
    await this.store.hydrate();
    offset = 0;
  }
  start(trip: Trip) {
    this.mods.trips.useTripsStore.setState({ trips: [trip] });
  }
  get trip(): Trip {
    return this.store.trips[0];
  }
  item(id: string): TripItem | undefined {
    return this.trip.items.find((it) => it.id === id && it.deletedAt == null);
  }
  quantity(id: string) {
    return this.item(id)?.quantity;
  }
  setQuantity(id: string, quantity: number) {
    this.edit((items) => items.map((it) => (it.id === id ? { ...it, quantity } : it)));
  }
  pack(id: string) {
    this.edit((items) => items.map((it) => (it.id === id ? { ...it, packed: true } : it)));
  }
  remove(id: string) {
    this.edit((items) => items.filter((it) => it.id !== id));
  }
  private edit(change: (items: TripItem[]) => TripItem[]) {
    this.as(() => this.store.updateTrip(this.trip.id, (t) => ({ ...t, items: change(t.items) })));
  }
  send(): Trip {
    return JSON.parse(JSON.stringify(this.mods.trips.tripToSend(this.trip)));
  }
  /** Something a relay kept: it says nothing about the time now. */
  receiveKept(copy: Trip) {
    this.as(() => this.store.mergeRemoteTrip(copy));
  }
  /** Both apps are open: the message carries the sender's time. */
  hearLive(from: Phone) {
    const copy = from.send();
    this.as(() => {
      this.store.heardTime(real + from.offset);
      this.store.mergeRemoteTrip(copy);
    });
  }
}

const item = (id: string, over: Partial<TripItem> = {}): TripItem => ({
  id,
  name: id,
  category: 'Gear',
  quantity: 1,
  assigneeId: 'shared',
  packed: false,
  source: 'custom',
  addedAt: T0 - DAY,
  updatedAt: T0 - DAY,
  ...over,
});
const trip = (id: string, items: TripItem[]): Trip => ({
  id,
  name: 'Greece',
  nameUpdatedAt: T0 - DAY,
  duration: 3,
  typeIds: [],
  packers: [{ id: 'me', name: 'Me' }],
  items,
  shareIdentity: { secret: SECRET, createdAt: T0 - DAY },
  createdAt: T0 - DAY,
  updatedAt: T0 - DAY,
});

const a = new Phone();
const b = new Phone();
const both = () => {
  // Both apps are open, and answer each other until they agree.
  for (let i = 0; i < 3; i++) {
    a.hearLive(b);
    b.hearLive(a);
  }
};
async function begin(ids = ['tent', 'rope', 'lamp']) {
  for (const [name, phone] of [['a', a], ['b', b]] as const) {
    await phone.wipe();
    phone.start(trip(name, ids.map((id) => item(id))));
  }
}

describe('a clock set back', () => {
  test.each([1.5, 3, 40, 20_000])('%s days: nothing done before it is undone', async (days) => {
    await begin();
    const before = b.send();
    real += HOUR;
    a.setQuantity('tent', 5);
    a.pack('lamp');
    a.remove('rope');

    a.offset = -days * DAY;
    await a.reopen();
    a.receiveKept(before);
    const asTheyWere = () => {
      expect(a.quantity('tent')).toBe(5);
      expect(a.item('lamp')?.packed).toBe(true);
      expect(a.item('rope')).toBeUndefined();
    };
    asTheyWere();
    both();
    asTheyWere();

    a.offset = 0;
    await a.reopen();
    a.receiveKept(before);
    both();
    asTheyWere();
    expect(b.quantity('tent')).toBe(5);
    expect(b.item('lamp')?.packed).toBe(true);
    expect(b.item('rope')).toBeUndefined();
  });

  test('an edit made while it is wrong is kept, and reaches the partner', async () => {
    await begin();
    a.setQuantity('tent', 5);
    both();
    a.offset = -3 * DAY;
    await a.reopen();
    a.setQuantity('tent', 7);
    both();
    expect([a.quantity('tent'), b.quantity('tent')]).toEqual([7, 7]);
  });

  test('put right while the app is open, it changes nothing', async () => {
    await begin();
    a.setQuantity('tent', 5);
    a.offset = -3 * DAY;
    await a.reopen();
    const tent = a.item('tent');
    a.offset = 0;
    a.hearLive(b);
    expect(a.item('tent')).toEqual(tent);
  });
});

describe('a clock that was ahead and has been put right', () => {
  test.each([1.5, 40, 20_000])("%s days: the partner's later edits win", async (days) => {
    await begin();
    a.offset = days * DAY;
    a.setQuantity('tent', 5);
    a.offset = 0;
    await a.reopen();
    both();
    expect(b.quantity('tent')).toBe(5);
    for (const quantity of [6, 7]) {
      real += HOUR;
      b.setQuantity('tent', quantity);
      both();
      expect([a.quantity('tent'), b.quantity('tent')]).toEqual([quantity, quantity]);
    }
    real += HOUR;
    a.setQuantity('tent', 8);
    both();
    expect([a.quantity('tent'), b.quantity('tent')]).toEqual([8, 8]);
  });

  test("an edit the partner made between two starts isn't overtaken", async () => {
    await begin();
    a.offset = 40 * DAY;
    a.setQuantity('tent', 5);
    a.offset = 0;
    await a.reopen();
    b.receiveKept(a.send());
    real += HOUR;
    b.setQuantity('tent', 6);
    real += 6 * HOUR;
    await a.reopen(); // again, before hearing from the partner
    both();
    expect([a.quantity('tent'), b.quantity('tent')]).toEqual([6, 6]);
  });

  test("copies it sends meanwhile don't undo what the partner does next", async () => {
    await begin();
    a.offset = 40 * DAY;
    a.setQuantity('tent', 5);
    a.offset = 0;
    await a.reopen();
    b.receiveKept(a.send());
    b.setQuantity('tent', 6);
    real += HOUR;
    b.receiveKept(a.send());
    expect(b.quantity('tent')).toBe(6);
  });
});

describe('any order of events', () => {
  const rng = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  // Each phone edits only its own items, so whatever its owner last did to an
  // item is right, however the messages and the clock behaved.
  test("a clock going back never undoes what an item's owner did", async () => {
    const wrong: string[] = [];
    for (let seed = 1; seed <= 300; seed++) {
      const rand = rng(seed);
      const pick = <T,>(xs: T[]): T => xs[Math.floor(rand() * xs.length)];
      await begin(['a1', 'a2', 'b1', 'b2']);
      const want: Record<string, number> = { a1: 1, a2: 1, b1: 1, b2: 1 };
      const kept = { a: [a.send()], b: [b.send()] };
      for (let step = 0; step < 25; step++) {
        real += Math.floor(rand() * 5 * HOUR);
        const roll = rand();
        if (roll < 0.4) {
          const id = pick(Object.keys(want));
          want[id] = 2 + step;
          (id[0] === 'a' ? a : b).setQuantity(id, want[id]);
        } else if (roll < 0.55) {
          a.offset = pick([0, 0, -1.2, -3, -30, -9000]) * DAY;
          await a.reopen();
        } else if (roll < 0.65) both();
        else if (roll < 0.75) a.receiveKept(pick(kept.b));
        else if (roll < 0.85) b.receiveKept(pick(kept.a));
        else {
          kept.a.push(a.send());
          kept.b.push(b.send());
        }
      }
      a.offset = 0;
      await a.reopen();
      both();
      for (const [id, quantity] of Object.entries(want))
        if (a.quantity(id) !== quantity || b.quantity(id) !== quantity)
          wrong.push(`seed ${seed}: ${id} is ${a.quantity(id)} and ${b.quantity(id)}, not ${quantity}`);
    }
    expect(wrong).toEqual([]);
  });

  test('after a clock that was ahead is put right, the last edit wins', async () => {
    const wrong: string[] = [];
    for (let seed = 1; seed <= 300; seed++) {
      const rand = rng(seed);
      await begin(['tent']);
      a.offset = (1.1 + rand() * 400) * DAY;
      if (rand() < 0.5) await a.reopen();
      a.setQuantity('tent', 50);
      if (rand() < 0.5) both();
      a.offset = 0;
      await a.reopen();
      both();
      let last = 50;
      for (let step = 0; step < 12; step++) {
        real += Math.floor(rand() * 20 * HOUR);
        if (rand() < 0.3) await a.reopen();
        last = 100 + step;
        (rand() < 0.5 ? a : b).setQuantity('tent', last);
        both();
        if (a.quantity('tent') !== last || b.quantity('tent') !== last) {
          wrong.push(`seed ${seed}, step ${step}: ${a.quantity('tent')} and ${b.quantity('tent')}, not ${last}`);
          break;
        }
      }
    }
    expect(wrong).toEqual([]);
  });
});

describe('the rules', () => {
  test('dates up to a day ahead need no hold', () => {
    expect(holdAtStart(T0 + MAX_SKEW_MS, T0, null)).toBeNull();
    expect(holdAtStart(T0 + MAX_SKEW_MS + 1, T0, null)).toEqual({ cap: T0 + MAX_SKEW_MS, mark: T0 + MAX_SKEW_MS + 1 });
  });
  test('only a sender whose time is close to ours can have them lowered', () => {
    const newest = T0 + 3 * DAY;
    expect(settleHold(newest, T0, T0 + 12 * HOUR)).toBe('lower');
    expect(settleHold(newest, T0, T0 - 12 * HOUR)).toBe('lower');
    expect(settleHold(newest, T0, T0 + 12 * HOUR + 1)).toBe('stand');
    expect(settleHold(newest, T0, T0 - 12 * HOUR - 1)).toBe('stand');
    expect(settleHold(newest, T0 + 2 * DAY, T0 + 2 * DAY)).toBe('stand'); // put right since
  });
  test('lowering keeps later edits in order', () => {
    const hold = { cap: 100, mark: 500 };
    expect([50, 100, 101, 500, 501, 510].map((d) => lowered(d, hold))).toEqual([50, 100, 100, 100, 101, 110]);
  });
  test('a hold that cannot be read is none', () => {
    for (const bad of [null, '', 'x', 'null', '{}', '{"cap":5,"mark":5}', '{"cap":"1","mark":2}'])
      expect(readHold(bad)).toBeNull();
    expect(readHold('{"cap":1,"mark":2}')).toEqual({ cap: 1, mark: 2 });
  });
  test('the clock comes down only when told to, and only down', () => {
    const saved: number[] = [];
    const c = new LogicalClock({ physicalNow: () => T0 });
    c.init(T0 + 9 * DAY, (v) => saved.push(v), Infinity);
    expect(c.now()).toBe(T0 + 9 * DAY + 1);
    c.lowerTo(T0 + 10 * DAY);
    expect(c.peek()).toBe(T0 + 9 * DAY + 1);
    c.lowerTo(T0 + DAY);
    expect(c.now()).toBe(T0 + DAY + 1);
    expect(saved).toEqual([T0 + DAY]);
  });
});
