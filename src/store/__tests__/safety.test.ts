/**
 * One failure stays one failure (../safety.ts): a listener that throws must not
 * stop the store from saving or keep the other listeners from hearing, and one
 * unreadable record must not hide the rest.
 */

jest.mock('../db', () => ({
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

import { useTripsStore } from '../trips';
import { readSaved } from '../safety';
import { saveTrip } from '../db';
import { clear as clearLog, serializeCurrent } from '../../feedback/log';
import type { TripInfo } from '../../data/trip';

const PRIVATE = 'private words';
const info = (name: string): TripInfo => ({
  name,
  duration: 3,
  typeIds: [],
  canDoLaundry: false,
  laundryIntervalDays: 4,
  thoroughness: 'normal',
});

beforeEach(() => {
  jest.clearAllMocks();
  clearLog();
});

test('a listener that throws does not stop a trip from being saved', () => {
  const heard = jest.fn();
  const stop = [
    useTripsStore.subscribe(() => {
      throw new Error(PRIVATE);
    }),
    useTripsStore.subscribe(heard),
  ];
  const id = useTripsStore.getState().createTrip(info('Greece'));
  useTripsStore.getState().updateTrip(id, (t) => ({ ...t, name: 'Crete' }));
  stop.forEach((s) => s());

  expect(heard).toHaveBeenCalledTimes(2);
  expect((saveTrip as jest.Mock).mock.calls.map(([t]) => t.name)).toEqual(['Greece', 'Crete']);
  expect(serializeCurrent()).not.toContain(PRIVATE);
});

test('a listener that has stopped listening hears nothing more', () => {
  const heard = jest.fn();
  useTripsStore.subscribe(heard)();
  useTripsStore.getState().createTrip(info('Greece'));
  expect(heard).not.toHaveBeenCalled();
});

describe('reading saved records', () => {
  test('sorts out what is fine, what was repaired and what cannot be read', () => {
    const fine = { n: 1 };
    const repaired = { n: 2 };
    const { records, changed } = readSaved<{ n: number }>('test', [fine, 'repair', 'no', 'throw'], (raw) => {
      if (raw === 'throw') throw new Error(PRIVATE);
      if (raw === 'no') return null;
      return raw === 'repair' ? repaired : (raw as { n: number });
    });
    expect(records).toEqual([fine, repaired]);
    expect(changed).toEqual([repaired]);
    expect(serializeCurrent()).toContain('count=2');
    expect(serializeCurrent()).not.toContain(PRIVATE);
  });
});
