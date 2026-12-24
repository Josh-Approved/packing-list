/**
 * Dragging a row rebuilds the trip from the rows on screen, so anything the
 * screen leaves out would be deleted by the drag. Every item has to survive it.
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
jest.mock('expo-haptics', () => ({
  impactAsync: () => Promise.resolve(),
  selectionAsync: () => Promise.resolve(),
  ImpactFeedbackStyle: { Light: 'light' },
}));

import { useTripDetailHandlers } from '../useTripDetailHandlers';
import { useTripsStore } from '../../../store/trips';
import { qaTrips } from '../../../qa/fixtures';
import type { TripItem } from '../../../data/trip';

test('no item is deleted by a drag, even one in a category this version does not know', async () => {
  const [trip] = qaTrips();
  const later: TripItem = { ...trip.items[0], id: 'c-later', name: 'Kite', category: 'Beach toys' as TripItem['category'] };
  useTripsStore.setState({ trips: [{ ...trip, items: [...trip.items, later] }], hydrated: true });
  const live = () =>
    useTripsStore.getState().getTrip(trip.id)!.items.filter((it) => it.deletedAt == null).map((it) => it.name).sort();
  const before = live();

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { result } = await renderHook(() => useTripDetailHandlers(trip.id, {} as any, {} as any, {} as any));
  await act(async () => result.current.handleReorder({ from: 1, to: 2 }));

  expect(live()).toEqual(before);
});
