/**
 * Scanning a code that cannot work.
 *
 * A damaged Packing List code must not add a trip, and the person must be told
 * something, since the camera otherwise just sits there.
 */

import React from 'react';
import { act, cleanup, render, screen, userEvent } from '@testing-library/react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

const METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, left: 0, right: 0, bottom: 34 },
};

jest.mock('expo-haptics', () => ({
  selectionAsync: () => Promise.resolve(),
  notificationAsync: () => Promise.resolve(),
  NotificationFeedbackType: { Warning: 'warning' },
}));
jest.mock('expo-font', () => ({
  useFonts: () => [true, null],
  isLoaded: () => true,
  loadAsync: () => Promise.resolve(),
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
jest.mock('react-native-qrcode-svg', () => () => null);
const mockCamera: { scan: null | ((e: { data: string }) => void) } = { scan: null };
jest.mock('expo-camera', () => {
  const { View } = require('react-native');
  return {
    useCameraPermissions: () => [{ granted: true }, jest.fn(async () => ({ granted: true }))],
    CameraView: (props: { onBarcodeScanned: (e: { data: string }) => void }) => {
      mockCamera.scan = props.onBarcodeScanned;
      return <View accessibilityLabel="camera" />;
    },
  };
});

import ShareScreen from '../ShareScreen';
import { useTripsStore } from '../../store/trips';
import { qaTrips } from '../../qa/fixtures';
import { newSecret } from '../../sync/crypto';
import { buildShareLink } from '../../sync/share';

const BAD_CODE = "This code doesn't work. Ask the other person to show you their list's code again.";
const HINT = "Point at the other phone's QR code.";
const navigation = { navigate: jest.fn(), goBack: jest.fn(), replace: jest.fn(), setOptions: jest.fn() };

async function openCamera(): Promise<void> {
  const trip = qaTrips()[0];
  useTripsStore.setState({ trips: [trip], hydrated: true });
  await render(
    <SafeAreaProvider initialMetrics={METRICS}>
      {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
      <ShareScreen route={{ params: { tripId: trip.id } } as any} navigation={navigation as any} />
    </SafeAreaProvider>
  );
  await userEvent.setup().press(screen.getByRole('button', { name: 'Scan a code instead' }));
  await screen.findByLabelText('camera');
}
const scan = (data: string) => act(async () => mockCamera.scan!({ data }));

beforeEach(() => jest.clearAllMocks());
afterEach(cleanup);

test('a good code joins and opens the trip', async () => {
  await openCamera();
  await scan(buildShareLink(newSecret()));
  expect(useTripsStore.getState().trips).toHaveLength(2);
  expect(navigation.replace).toHaveBeenCalledWith('TripDetail', { tripId: useTripsStore.getState().trips[0].id });
});

describe.each([
  ['cut short', buildShareLink(newSecret()).slice(0, -12)],
  ['made up', 'packinglist://join?s=this-is-not-a-real-key'],
  ['from somewhere else', 'https://example.com/menu'],
])('a code that is %s', (_label, code) => {
  test('adds nothing, stays on this screen, and says so', async () => {
    await openCamera();
    expect(screen.queryByText(BAD_CODE)).toBeNull();
    await scan(code);
    expect(useTripsStore.getState().trips).toHaveLength(1);
    expect(navigation.replace).not.toHaveBeenCalled();
    expect(screen.getByText(BAD_CODE)).toBeTruthy();
    expect(screen.getByLabelText('camera')).toBeTruthy();
  });

  test('the right code still works straight after it', async () => {
    await openCamera();
    await scan(code);
    await scan(buildShareLink(newSecret()));
    expect(useTripsStore.getState().trips).toHaveLength(2);
    expect(navigation.replace).toHaveBeenCalledTimes(1);
  });
});

test('opening the camera again starts fresh', async () => {
  await openCamera();
  await scan('packinglist://join?s=abc');
  await userEvent.setup().press(screen.getByRole('button', { name: 'Close' }));
  await userEvent.setup().press(screen.getByRole('button', { name: 'Scan a code instead' }));
  await screen.findByLabelText('camera');
  expect(screen.queryByText(BAD_CODE)).toBeNull();
  expect(screen.getByText(HINT)).toBeTruthy();
});
