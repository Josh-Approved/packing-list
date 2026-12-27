/** An item name opened and left as it was keeps a rename that arrived meanwhile. */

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

import { useTripDetailHandlers } from '../useTripDetailHandlers';
import { useTripsStore } from '../../../store/trips';
import { qaTrips } from '../../../qa/fixtures';

test.each([
  [undefined, 'Theirs'],
  ['Mine', 'Mine'],
])('typing %s leaves the item called %s', async (typed, expected) => {
  const [trip] = qaTrips();
  const item = trip.items[0];
  useTripsStore.setState({ trips: [trip], hydrated: true });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const none = {} as any;
  const { result } = await renderHook(() => useTripDetailHandlers(trip.id, none, none, none));
  await act(async () => result.current.handleStartEditItem(item));
  await act(async () =>
    useTripsStore.setState({
      trips: [{ ...trip, items: trip.items.map((it) => (it.id === item.id ? { ...it, name: 'Theirs' } : it)) }],
    })
  );
  if (typed) await act(async () => result.current.setEditingName(typed));
  await act(async () => result.current.handleFinishEditItem());
  expect(useTripsStore.getState().getTrip(trip.id)!.items.find((it) => it.id === item.id)!.name).toBe(expected);
});
