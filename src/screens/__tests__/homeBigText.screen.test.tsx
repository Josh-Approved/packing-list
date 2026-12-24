/**
 * The home screen at the iPhone's accessibility text sizes. The title and the
 * settings button shared one row that never scrolled, so large text could fill
 * the screen, and the empty state couldn't scroll at all.
 */

import React from 'react';
import { Dimensions, StyleSheet } from 'react-native';
import { render, screen, within } from '@testing-library/react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

const METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, left: 0, right: 0, bottom: 34 },
};

jest.mock('expo-haptics', () => ({
  impactAsync: () => Promise.resolve(),
  selectionAsync: () => Promise.resolve(),
  notificationAsync: () => Promise.resolve(),
  ImpactFeedbackStyle: { Light: 'light' },
}));
jest.mock('expo-font', () => ({
  useFonts: () => [true, null],
  isLoaded: () => true,
  loadAsync: () => Promise.resolve(),
}));
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);
// Stub the SQLite persistence layer so the Zustand stores run in node.
jest.mock('../../store/db', () => ({
  loadAllTrips: jest.fn(async () => []),
  saveTrip: jest.fn(async () => {}),
  deleteTripFromDb: jest.fn(async () => {}),
  savedTripIds: jest.fn(async () => []),
  getSyncMeta: jest.fn(async () => null),
  setSyncMeta: jest.fn(async () => {}),
  getAppSetting: jest.fn(async () => null),
  setAppSetting: jest.fn(async () => {}),
}));
// The pull-to-reveal footer is reanimated + gesture-handler worklets; the
// screen's own layout (the thing under test) stays real.
jest.mock('react-native-reanimated', () => {
  const { View } = require('react-native');
  return {
    __esModule: true,
    default: { View },
    useAnimatedStyle: (fn: () => unknown) => fn(),
    interpolate: (v: number, inRange: number[], outRange: number[]) =>
      outRange[0] + (v - inRange[0]) * (outRange[1] - outRange[0]),
  };
});
jest.mock('../../feedback/FeedbackProvider', () => ({ useFeedback: () => ({ open: jest.fn() }) }));
jest.mock('../../components/usePullRevealFooter', () => ({
  usePullRevealFooter: () => ({
    pullToReveal: false,
    reveal: { value: 0 },
    gesture: {},
    onScrollJS: jest.fn(),
    onScrollViewLayout: jest.fn(),
    onContentSizeChange: jest.fn(),
    footerHeight: 0,
    onFooterLayout: jest.fn(),
  }),
}));
jest.mock('react-native-gesture-handler', () => {
  const { View } = require('react-native');
  return {
    GestureDetector: ({ children }: { children: React.ReactNode }) => <View>{children}</View>,
    GestureHandlerRootView: View,
  };
});
jest.mock('../../components/GenderPrompt', () => () => null);

import TripsHomeScreen from '../TripsHomeScreen';
import { useTripsStore } from '../../store/trips';

const window = Dimensions.get('window');

async function renderAt(fontScale: number) {
  Dimensions.set({ window: { ...window, width: 390, height: 844, fontScale } });
  await render(
    <SafeAreaProvider initialMetrics={METRICS}>
      <TripsHomeScreen
        navigation={{ navigate: jest.fn() } as any}
        route={{ params: undefined } as any}
      />
    </SafeAreaProvider>
  );
}

afterEach(() => {
  Dimensions.set({ window });
  useTripsStore.setState({ trips: [] });
});

describe.each([
  ['with a trip', true],
  ['with no trips', false],
])('home %s', (_name, hasTrip) => {
  beforeEach(() => {
    useTripsStore.setState({ trips: [], hydrated: true });
    if (hasTrip) {
      useTripsStore.getState().createTrip({
        name: 'Greece',
        duration: 5,
        typeIds: [],
        canDoLaundry: false,
        laundryIntervalDays: 4,
        thoroughness: 'normal',
      });
    }
  });

  test.each([1.8, 3.6])('at %sx text the title has its own line and scrolls', async (scale) => {
    await renderAt(scale);
    const list = within(screen.getByTestId('home-list'));
    const heading = list.getByText('Packing list');
    expect(list.getByRole('button', { name: 'Settings' })).toBeTruthy();
    expect(StyleSheet.flatten(heading.props.style)).toMatchObject({ width: '100%' });
    if (!hasTrip) expect(list.getByText('No trips yet')).toBeTruthy();
  });

  test.each([1, 1.35])('at %sx text the header stays above the list', async (scale) => {
    await renderAt(scale);
    expect(screen.getByText('Packing list')).toBeTruthy();
    const list = screen.queryByTestId('home-list');
    if (list) expect(within(list).queryByText('Packing list')).toBeNull();
  });
});
