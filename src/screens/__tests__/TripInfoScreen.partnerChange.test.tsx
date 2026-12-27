/**
 * Trip information edits a draft copied when the screen opens. Save writes only
 * what the person changed, so a partner's changes that arrive while the screen
 * is open stay.
 */

import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

jest.mock('expo-haptics', () => ({
  impactAsync: () => Promise.resolve(),
  selectionAsync: () => Promise.resolve(),
  ImpactFeedbackStyle: { Light: 'light' },
}));
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);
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

import TripInfoScreen from '../TripInfoScreen';
import { useTripsStore } from '../../store/trips';
import { useSettingsStore } from '../../store/settings';
import { applyTripInfo, type Trip } from '../../data/trip';
import { mergeTrip } from '../../sync/merge';

const METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, left: 0, right: 0, bottom: 34 },
};
const AT = Date.now() - 60_000;
const made = applyTripInfo({
  name: 'Lisbon', duration: 4, typeIds: ['essentials'],
  canDoLaundry: false, laundryIntervalDays: 7, thoroughness: 'normal',
});
const start: Trip = {
  id: 't1',
  ...made,
  items: made.items.map((it) => ({ ...it, addedAt: AT, updatedAt: AT })),
  nameUpdatedAt: AT,
  packers: [{ id: 'me', name: 'Me' }],
  createdAt: AT,
  updatedAt: AT,
};
const mine = () => useTripsStore.getState().getTrip('t1')!;
const live = (t: Trip) => t.items.filter((it) => it.deletedAt == null);

/** The partner renames the trip, makes it longer, turns on Beach and packs the swimsuit. */
function partnerCopy(): Trip {
  const at = AT + 30_000;
  const on = applyTripInfo(
    {
      name: 'Porto', duration: 6, typeIds: ['essentials', 'beach'],
      canDoLaundry: false, laundryIntervalDays: 7, thoroughness: 'normal',
    },
    start.items, 'unspecified', start.typeIds
  );
  return {
    ...start, ...on, nameUpdatedAt: at, updatedAt: at,
    items: on.items.map((it) =>
      it.name === 'Swimsuit'
        ? { ...it, updatedAt: at, packed: true, packedAt: at, packedUpdatedAt: at }
        : { ...it, updatedAt: at }
    ),
  };
}

/* eslint-disable @typescript-eslint/no-explicit-any */
async function openThenHearFromPartner(): Promise<Trip> {
  useTripsStore.setState({ trips: [start], hydrated: true });
  useSettingsStore.setState({ gender: 'unspecified', genderPromptSeen: true, hydrated: true });
  const navigation = { goBack: jest.fn(), replace: jest.fn(), addListener: jest.fn(() => () => {}) } as any;
  const route = { key: 'TripInfo', name: 'TripInfo', params: { tripId: 't1' } } as any;
  await render(
    <SafeAreaProvider initialMetrics={METRICS}>
      <TripInfoScreen navigation={navigation} route={route} />
    </SafeAreaProvider>
  );
  const partner = partnerCopy();
  await act(async () => useTripsStore.setState({ trips: [mergeTrip(mine(), partner)] }));
  return partner;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

test('Save with nothing changed keeps everything the partner did, on both phones', async () => {
  const partner = await openThenHearFromPartner();
  const before = mine();
  await fireEvent.press(screen.getByText('Save'));
  expect(mine()).toBe(before);
  for (const t of [mine(), mergeTrip(partner, mine())]) {
    expect(t).toMatchObject({ name: 'Porto', duration: 6, typeIds: ['essentials', 'beach'] });
    expect(live(t).find((it) => it.name === 'Swimsuit')).toMatchObject({ packed: true });
  }
});

test('Save writes what the person changed and keeps the rest', async () => {
  const partner = await openThenHearFromPartner();
  await fireEvent.changeText(screen.getByDisplayValue('Lisbon'), 'Lisbon with Sam');
  await fireEvent.press(screen.getByText('Hiking'));
  await fireEvent.press(screen.getByText('Save'));
  for (const t of [mine(), mergeTrip(partner, mine())]) {
    expect(t).toMatchObject({ name: 'Lisbon with Sam', duration: 6, typeIds: ['essentials', 'beach', 'hiking'] });
    expect(live(t).find((it) => it.name === 'Swimsuit')).toMatchObject({ packed: true });
  }
});

test('turning a type off still takes its items away', async () => {
  await openThenHearFromPartner();
  await fireEvent.press(screen.getByText('Essentials'));
  await fireEvent.press(screen.getByText('Save'));
  expect(mine().typeIds).toEqual(['beach']);
  expect(live(mine()).some((it) => it.name === 'Toothbrush')).toBe(false);
  expect(live(mine()).some((it) => it.name === 'Swimsuit')).toBe(true);
});
