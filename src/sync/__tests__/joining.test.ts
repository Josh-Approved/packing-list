/**
 * Joining a shared trip. The trip a link opens is only a stand-in until the real
 * one arrives, so nothing about it may reach the people who already have the
 * trip. What the person adds to it in the meantime is theirs, and does.
 *
 * Real stores and clocks, one set per phone (../simHarness).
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
jest.mock('../../qa/qaMode', () => ({ QA_MODE: false }));
jest.mock('../../qa/fixtures', () => ({ qaTrips: () => [] }));

import { applyTripInfo, tripOpts, type Trip, type TripInfo } from '../../data/trip';
import {
  type SimDev,
  type SimWorld,
  addItem,
  converge,
  deliver,
  fingerprint,
  makeDev,
  makeWorld,
  on,
  removeItem,
  setPacked,
  setQuantity,
  sharedTripOf,
  toggleType,
  visible,
} from '../simHarness';

const DAY = 24 * 3600 * 1000;
const world: SimWorld = makeWorld();
let clock: jest.SpyInstance;
beforeAll(() => {
  clock = jest.spyOn(Date, 'now').mockImplementation(() => world.now + (world.active?.skewMs ?? 0));
});
afterAll(() => clock.mockRestore());

const store = (d: SimDev) => d.store.getState();
const join = (d: SimDev, secret: string) => on(d, () => store(d).joinShared(secret))!;
const update = (d: SimDev, secret: string, fn: (t: Trip) => Trip) =>
  on(d, () => store(d).updateTrip(sharedTripOf(d, secret).id, fn));
const rowNamed = (d: SimDev, secret: string, name: string) => visible(d, secret).find((it) => it.name === name)!;

/** Everything about a trip that a person sets, and who has which item. */
function all(d: SimDev, secret: string) {
  const { name, duration, typeIds, packers, canDoLaundry, laundryIntervalDays, thoroughness } = sharedTripOf(d, secret);
  const who = visible(d, secret).map((it) => `${it.name}:${it.assigneeId}`).sort();
  return { name, duration, typeIds, packers, canDoLaundry, laundryIntervalDays, thoroughness, who, items: fingerprint(d, secret) };
}

/** What Save does on the Trip information screen. */
const saveInfo = (d: SimDev, secret: string, change: Partial<TripInfo> = {}) =>
  update(d, secret, (t) => ({
    ...t,
    ...applyTripInfo({ name: t.name, duration: t.duration, typeIds: t.typeIds, ...tripOpts(t), ...change }, t.items, 'unspecified', t.typeIds),
  }));

/** Ten days at the beach for two, with a third of the items given to Anna. */
function owner() {
  const a = makeDev(world, 'a');
  const id = on(a, () =>
    store(a).createTrip({
      name: 'Greece',
      duration: 10,
      typeIds: ['essentials', 'beach'],
      canDoLaundry: true,
      laundryIntervalDays: 5,
      thoroughness: 'thorough',
    })
  );
  on(a, () =>
    store(a).updateTrip(id, (t) => ({
      ...t,
      packers: [{ id: 'me', name: 'Mum' }, { id: 'p-anna', name: 'Anna' }],
      items: t.items.map((it, i) => (i % 3 ? it : { ...it, assigneeId: 'p-anna', userModified: true })),
    }))
  );
  const secret = on(a, () => store(a).shareTrip(id))!;
  world.now += DAY;
  return { a, secret, before: all(a, secret) };
}

describe('joining a shared trip', () => {
  test('changes nothing for the person who shared it, then or at the next save', () => {
    const { a, secret, before } = owner();
    const b = makeDev(world, 'b', 2_000);
    join(b, secret);
    converge([a, b], secret);
    expect(all(a, secret)).toEqual(before);
    expect(all(b, secret)).toEqual(before);

    saveInfo(a, secret, { name: 'Crete' });
    converge([a, b], secret);
    expect(all(a, secret)).toEqual({ ...before, name: 'Crete' });
    expect(all(b, secret)).toEqual({ ...before, name: 'Crete' });
  });

  test('nor when things are added, packed and edited before the real trip arrives', () => {
    const { a, secret, before } = owner();
    const b = makeDev(world, 'b', 2_000);
    join(b, secret);
    addItem(b, secret, 'Kite', 'Misc');
    addItem(b, secret, 'Chess', 'Misc');
    addItem(b, secret, 'Drone', 'Misc');
    setPacked(b, secret, rowNamed(b, secret, 'Kite').id, true);
    setQuantity(b, secret, rowNamed(b, secret, 'Chess').id, 2);
    removeItem(b, secret, rowNamed(b, secret, 'Drone').id);
    converge([a, b], secret);

    for (const d of [a, b]) {
      const { who, items, ...settings } = all(d, secret);
      expect({ ...before, who, items }).toEqual({ ...settings, who, items });
      expect(who).toEqual([...before.who, 'Chess:shared', 'Kite:shared'].sort());
      expect(items.split(';')).toEqual([...before.items.split(';'), 'chess|Misc=2,0', 'kite|Misc=1,1'].sort());
    }
  });

  test('nor when the trip is set up before the real one arrives', () => {
    const { a, secret, before } = owner();
    const b = makeDev(world, 'b', 2_000);
    join(b, secret);
    // Types on, off and on again, then a length: all of it makes and unmakes items.
    toggleType(b, secret, 'essentials');
    toggleType(b, secret, 'beach');
    toggleType(b, secret, 'beach');
    saveInfo(b, secret, { duration: 2 });
    update(b, secret, (t) => ({ ...t, packers: [...t.packers, { id: 'p-ben', name: 'Ben' }] }));
    setPacked(b, secret, rowNamed(b, secret, 'Toothbrush').id, true);
    expect(sharedTripOf(b, secret)).toMatchObject({ duration: 2, typeIds: ['essentials'] }); // it works meanwhile
    const untouched = visible(a, secret).filter((it) => it.name !== 'Toothbrush');
    converge([a, b], secret);

    expect(visible(a, secret).filter((it) => it.name !== 'Toothbrush')).toEqual(untouched);
    for (const d of [a, b]) {
      expect(all(d, secret)).toEqual({ ...before, items: before.items.replace(/(toothbrush[^;]*),0/, '$1,1') });
    }
  });

  test('an item removed before the real trip arrives stays removed when the length changes', () => {
    const { secret } = owner();
    const b = makeDev(world, 'b', 2_000);
    join(b, secret);
    toggleType(b, secret, 'beach');
    removeItem(b, secret, rowNamed(b, secret, 'Sandals').id);
    saveInfo(b, secret, { duration: 2 });
    expect(rowNamed(b, secret, 'Sandals')).toBeUndefined();
    expect(rowNamed(b, secret, 'Sunscreen')).toBeDefined();
  });

  test('once the real trip is here, changing it counts for everyone', () => {
    const { a, secret } = owner();
    const b = makeDev(world, 'b', 2_000);
    join(b, secret);
    addItem(b, secret, 'Kite', 'Misc');
    deliver(a, b, secret);
    saveInfo(b, secret, { duration: 12 });
    converge([a, b], secret);
    expect(sharedTripOf(a, secret).duration).toBe(12);
    expect(all(b, secret)).toEqual(all(a, secret));

    toggleType(b, secret, 'hiking');
    converge([a, b], secret);
    const hiking = (d: SimDev) => visible(d, secret).filter((it) => it.fromTypeIds?.join() === 'hiking');
    expect(hiking(a).length).toBeGreaterThan(0);
    toggleType(b, secret, 'hiking');
    converge([a, b], secret);
    expect(hiking(a)).toEqual([]);
  });

  test('someone who deletes the trip and joins again gets it back as it was', () => {
    const { a, secret, before } = owner();
    const b = makeDev(world, 'b', 2_000);
    join(b, secret);
    converge([a, b], secret);
    on(a, () => store(a).deleteTrip(sharedTripOf(a, secret).id));
    world.now += DAY;
    join(a, secret);
    converge([a, b], secret);
    expect(all(a, secret)).toEqual(before);
    expect(all(b, secret)).toEqual(before);
  });

  test('phones that only have each other still agree, and the latest settings hold', () => {
    // The person who shared it is out of reach: every phone here has a stand-in.
    const { a, secret, before } = owner();
    const b = makeDev(world, 'b', 2_000);
    const c = makeDev(world, 'c', -2_000);
    join(b, secret);
    join(c, secret);
    converge([b, c], secret);
    for (const duration of [9, 5, 7]) {
      update(b, secret, (t) => ({ ...t, duration }));
      addItem(c, secret, 'Kite', 'Misc');
      converge([b, c], secret);
      expect(sharedTripOf(b, secret).duration).toBe(duration);
      expect(all(c, secret)).toEqual(all(b, secret));
    }
    converge([a, b, c], secret);
    for (const d of [a, b, c]) {
      expect(all(d, secret)).toEqual({ ...before, who: [...before.who, 'Kite:shared'].sort(), items: [...before.items.split(';'), 'kite|Misc=3,0'].sort().join(';') });
    }
  });

  test('a trip that is not shared is dated by the clock, whatever date it had', () => {
    const a = makeDev(world, 'a');
    const id = on(a, () =>
      store(a).createTrip({ name: 'Mine', duration: 3, typeIds: [], canDoLaundry: false, laundryIntervalDays: 4, thoroughness: 'normal' })
    );
    a.store.setState({ trips: store(a).trips.map((t) => ({ ...t, updatedAt: 0 })) });
    on(a, () => store(a).updateTrip(id, (t) => ({ ...t, duration: 4 })));
    expect(store(a).getTrip(id)!.updatedAt).toBeGreaterThan(world.now - DAY);
  });
});
