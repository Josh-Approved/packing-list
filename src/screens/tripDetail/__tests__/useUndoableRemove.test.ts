/**
 * Undo has to hold on a shared trip too: an item brought back stays, on both
 * phones, when a copy the partner sent earlier arrives afterwards.
 */

import { act, renderHook } from '@testing-library/react-native';

jest.mock('../../../store/db', () => ({
  loadAllTrips: jest.fn(async () => []),
  saveTrip: jest.fn(async () => {}),
  deleteTripFromDb: jest.fn(async () => {}),
  getAppSetting: jest.fn(async () => null),
  setAppSetting: jest.fn(async () => {}),
}));
jest.mock('../../../storage/kv', () => ({
  getSyncMeta: jest.fn(async () => null),
  setSyncMeta: jest.fn(async () => {}),
}));
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);
jest.mock('expo-haptics', () => ({ selectionAsync: () => Promise.resolve() }));

import { useUndoableRemove } from '../useUndoableRemove';
import { useTripsStore } from '../../../store/trips';
import { mergeTrip } from '../../../sync/merge';
import { qaTrips } from '../../../qa/fixtures';
import type { Trip } from '../../../data/trip';

const names = (t: Trip) => t.items.filter((it) => it.deletedAt == null).map((it) => it.name);
const trip = (id: string) => useTripsStore.getState().getTrip(id)!;

test('an item brought back with Undo stays when an earlier copy arrives from the partner', async () => {
  const [seed] = qaTrips();
  useTripsStore.setState({ trips: [seed], hydrated: true });
  const partner: Trip = JSON.parse(JSON.stringify(seed));
  const before = names(seed);
  const removed = seed.items[1];

  const { result } = await renderHook(() => useUndoableRemove(seed.id));
  await act(async () => result.current.handleItemRemove(removed.id));
  // The partner hears about the removal before the Undo.
  const partnerAfterRemove = mergeTrip(partner, trip(seed.id));
  expect(names(partnerAfterRemove)).not.toContain(removed.name);
  await act(async () => result.current.handleUndoRemove());

  // Back in its place, once.
  expect(names(trip(seed.id))).toEqual(before);
  expect(trip(seed.id).items.filter((it) => it.id === removed.id)).toHaveLength(1);

  for (const theirs of [partner, partnerAfterRemove]) {
    expect(names(mergeTrip(trip(seed.id), theirs))).toContain(removed.name);
    expect(names(mergeTrip(theirs, trip(seed.id)))).toContain(removed.name);
  }
});
