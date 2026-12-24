/**
 * The share screen at the largest text size.
 *
 * The title must give way to the Close button, or the button is pushed off the
 * right edge and cannot be pressed.
 */

import React from 'react';
import { Dimensions, StyleSheet } from 'react-native';
import { cleanup, render, screen } from '@testing-library/react-native';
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
jest.mock('expo-camera', () => ({
  useCameraPermissions: () => [{ granted: true }, jest.fn(async () => ({ granted: true }))],
  CameraView: () => null,
}));

import ShareScreen from '../ShareScreen';
import { useTripsStore } from '../../store/trips';
import { qaTrips } from '../../qa/fixtures';

const navigation = { navigate: jest.fn(), goBack: jest.fn(), replace: jest.fn(), setOptions: jest.fn() };
const window = Dimensions.get('window');

afterEach(() => {
  cleanup();
  Dimensions.set({ window });
});

test('at the largest text size the title shrinks and the Close button keeps its size', async () => {
  Dimensions.set({ window: { ...window, width: 390, height: 844, fontScale: 3.6 } });
  const trip = qaTrips()[0];
  useTripsStore.setState({ trips: [trip], hydrated: true });
  await render(
    <SafeAreaProvider initialMetrics={METRICS}>
      {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
      <ShareScreen route={{ params: { tripId: trip.id } } as any} navigation={navigation as any} />
    </SafeAreaProvider>
  );
  const title = StyleSheet.flatten(screen.getByRole('header').props.style);
  expect(title).toMatchObject({ flex: 1 });
  const close = screen.getByRole('button', { name: 'Close' });
  const style = typeof close.props.style === 'function' ? close.props.style({ pressed: false }) : close.props.style;
  expect(StyleSheet.flatten(style)).toMatchObject({ flexShrink: 0 });
});
