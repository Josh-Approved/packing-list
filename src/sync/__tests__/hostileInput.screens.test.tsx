/**
 * Every screen still opens after a bad message.
 *
 * Each test sends a message in through the real sync engine and then opens a
 * real screen over whatever the store holds.
 */

import React from 'react';
import { cleanup, render, screen } from '@testing-library/react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

const METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, left: 0, right: 0, bottom: 34 },
};

jest.mock('../transport', () => ({
  DropBoxTransport: class {
    start() {}
    publish() {}
    publishStored() {}
    close() {}
  },
  RELAYS: [],
}));
jest.mock('../../store/db', () => ({
  loadAllTrips: async () => [],
  saveTrip: async () => {},
  deleteTripFromDb: async () => {},
  getAppSetting: async () => null,
  setAppSetting: async () => {},
}));
jest.mock('../../storage/kv', () => ({
  getSyncMeta: async () => null,
  setSyncMeta: async () => {},
}));
jest.mock('expo-haptics', () => ({
  selectionAsync: () => Promise.resolve(),
  impactAsync: () => Promise.resolve(),
  notificationAsync: () => Promise.resolve(),
  ImpactFeedbackStyle: { Light: 'light' },
  NotificationFeedbackType: { Success: 'success', Warning: 'warning' },
}));
jest.mock('expo-font', () => ({
  useFonts: () => [true, null],
  isLoaded: () => true,
  loadAsync: () => Promise.resolve(),
}));
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);
jest.mock('../../lib/tipJar', () => ({
  isStoreKnownUnavailable: () => true,
  useTipJar: () => ({ status: 'unavailable', products: [] }),
}));
jest.mock('../../feedback/FeedbackProvider', () => ({ useFeedback: () => ({ open: jest.fn() }) }));
jest.mock('react-native-qrcode-svg', () => () => null);
jest.mock('expo-camera', () => ({
  useCameraPermissions: () => [{ granted: true }, async () => ({ granted: true })],
  CameraView: () => null,
}));
// Gestures and animation are native machinery with no part in this.
jest.mock('react-native-reanimated', () => {
  const { View } = require('react-native');
  return {
    __esModule: true,
    default: { View },
    useAnimatedStyle: (fn: () => unknown) => fn(),
    interpolate: () => 0,
  };
});
jest.mock('../../components/usePullRevealFooter', () => ({
  usePullRevealFooter: () => ({
    pullToReveal: false,
    reveal: { value: 0 },
    gesture: {},
    onScroll: undefined,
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
jest.mock('react-native-reorderable-list', () => {
  const R = require('react');
  const { View, ScrollView } = require('react-native');
  return {
    ScrollViewContainer: R.forwardRef((props: object, ref: unknown) => <ScrollView ref={ref} {...props} />),
    NestedReorderableList: ({ data, renderItem, keyExtractor }: {
      data: unknown[];
      renderItem: (a: { item: unknown; index: number }) => React.ReactNode;
      keyExtractor: (item: unknown, index: number) => string;
    }) => (
      <View>
        {data.map((item, index) => (
          <R.Fragment key={keyExtractor(item, index)}>{renderItem({ item, index })}</R.Fragment>
        ))}
      </View>
    ),
    useReorderableDrag: () => jest.fn(),
  };
});

import TripsHomeScreen from '../../screens/TripsHomeScreen';
import TripDetailScreen from '../../screens/TripDetailScreen';
import TripInfoScreen from '../../screens/TripInfoScreen';
import ShareScreen from '../../screens/ShareScreen';
import { useTripsStore } from '../../store/trips';
import { useSettingsStore } from '../../store/settings';
import { newSecret, seal } from '../crypto';
import { startSyncEngine, stopSyncEngine, __setTransportFactory } from '../index';
import { qaTrips } from '../../qa/fixtures';
import type { Trip } from '../../data/trip';

const SECRET = newSecret();
let receive: (ciphertext: string) => void;
let restore: () => void;
let trip: Trip;

/** A message from someone who holds the key. A throw is another test's
 *  business (hostileInput.test.ts); here it must not hide what was let in. */
function fromPartner(payload: unknown): void {
  try {
    receive(seal(SECRET, JSON.stringify(payload)));
  } catch {
    /* see above */
  }
}

beforeEach(() => {
  restore = __setTransportFactory((_channel, onMessage) => {
    receive = onMessage;
    return { start() {}, publish() {}, publishStored() {}, close() {} };
  });
  trip = { ...qaTrips()[0], shareIdentity: { secret: SECRET, createdAt: 1 } };
  useTripsStore.setState({ trips: [trip], hydrated: true });
  useSettingsStore.setState({ gender: 'unspecified', genderPromptSeen: true, hydrated: true });
  startSyncEngine();
});
afterEach(async () => {
  await cleanup();
  stopSyncEngine();
  restore();
});

/* eslint-disable @typescript-eslint/no-explicit-any */
const navigation = {
  navigate: jest.fn(),
  goBack: jest.fn(),
  replace: jest.fn(),
  setOptions: jest.fn(),
  addListener: jest.fn(() => () => {}),
} as any;
const route = (name: string, params?: object) => ({ key: name, name, params }) as any;
/* eslint-enable @typescript-eslint/no-explicit-any */

async function expectOpens(ui: React.ReactElement, showing: () => Promise<unknown[]>): Promise<void> {
  // React reports the error it hit while drawing; the thrown one is enough.
  const quiet = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await render(<SafeAreaProvider initialMetrics={METRICS}>{ui}</SafeAreaProvider>);
    expect((await showing()).length).toBeGreaterThan(0);
    await cleanup();
  } finally {
    quiet.mockRestore();
  }
}
const text = (t: string | RegExp) => () => screen.findAllByText(t);

const everyScreen: [string, () => Promise<void>][] = [
  ['Trips', () => expectOpens(<TripsHomeScreen navigation={navigation} route={route('TripsHome')} />, text('Greece'))],
  [
    'Trip detail',
    () => expectOpens(<TripDetailScreen navigation={navigation} route={route('TripDetail', { tripId: trip.id })} />, text('Sunscreen')),
  ],
  [
    'Trip information',
    () =>
      expectOpens(<TripInfoScreen navigation={navigation} route={route('TripInfo', { tripId: trip.id })} />, () =>
        screen.findAllByDisplayValue('Greece')
      ),
  ],
  ['Share', () => expectOpens(<ShareScreen navigation={navigation} route={route('Share', { tripId: trip.id })} />, text('Greece'))],
];

const now = () => Date.now();
const theirs = (over: object) => ({ ...trip, id: 'theirs', updatedAt: now(), nameUpdatedAt: now(), ...over });
const withItem = (over: object) =>
  theirs({ items: [...trip.items, { ...trip.items[0], id: 'c-theirs', name: 'Kite', addedAt: now(), updatedAt: now(), ...over }] });

const messages: [string, () => unknown][] = [
  ['an ordinary message (every screen opens to begin with)', () => withItem({})],
  ['trip types of null', () => theirs({ typeIds: null })],
  ['trip types that are text', () => theirs({ typeIds: 'beach' })],
  ['a trip type that is null', () => theirs({ typeIds: [null] })],
  ['packers of null', () => theirs({ packers: null })],
  ['a packer that is null', () => theirs({ packers: [null] })],
  ['a packer named with a record', () => theirs({ packers: [{ id: 'me', name: { a: 1 } }] })],
  ['a trip named with a record', () => theirs({ name: { a: 1 } })],
  ['a length that is a record', () => theirs({ duration: { a: 1 } })],
  ['laundry days that are a record', () => theirs({ canDoLaundry: true, laundryIntervalDays: { a: 1 } })],
  ['a thoroughness that is a record', () => theirs({ thoroughness: { a: 1 } })],
  ['a thoroughness that is a number', () => theirs({ thoroughness: 5 })],
  ['an item named with a record', () => withItem({ name: { a: 1 } })],
  ['an item whose category is a record', () => withItem({ category: { a: 1 } })],
  ['an item whose amount is a record', () => withItem({ quantity: { a: 1 } })],
  ['an item whose packer is a record', () => withItem({ assigneeId: { a: 1 } })],
];

describe.each(messages)('after %s', (_label, message) => {
  test.each(everyScreen)('%s opens', async (_name, open) => {
    fromPartner(message());
    await open();
  });
});

test('an item in a category this version does not know can still be seen', async () => {
  fromPartner(withItem({ name: 'Kite', category: 'Beach toys' }));
  await expectOpens(
    <TripDetailScreen navigation={navigation} route={route('TripDetail', { tripId: trip.id })} />,
    text('Kite')
  );
});
