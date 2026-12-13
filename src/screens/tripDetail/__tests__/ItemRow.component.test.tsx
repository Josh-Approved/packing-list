/**
 * ItemRow at large text — regression for defect packing-list-20261123-1.
 *
 * At a large Android font scale the quantity stepper and assignee pill grew
 * and squeezed the item name into a column a few characters wide, so names
 * broke mid-word and truncated ("Swimsui/t", "Sunscre/en", "Cover-up / sa..").
 * At large text the row now stacks: the name owns the full first line and the
 * controls wrap onto a second line beneath it. At normal text the single-line
 * row is unchanged.
 *
 * The controls line is a layout container with no visible text of its own, so
 * it is found by testID (the one exception the RNTL exemplar allows); the
 * controls inside it are still found by their accessible names.
 */

import React from 'react';
import { render, screen, within } from '@testing-library/react-native';

jest.mock('expo-font', () => ({
  useFonts: () => [true, null],
  isLoaded: () => true,
  loadAsync: () => Promise.resolve(),
}));
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);
jest.mock('expo-haptics', () => ({
  selectionAsync: () => Promise.resolve(),
  impactAsync: () => Promise.resolve(),
  ImpactFeedbackStyle: { Light: 'light' },
}));
jest.mock('react-native-reorderable-list', () => ({ useReorderableDrag: () => jest.fn() }));

// The OS font scale is the only input under test; everything else stays real.
let mockFontScale = 1;
jest.mock('react-native/Libraries/Utilities/useWindowDimensions', () => ({
  __esModule: true,
  default: () => ({ width: 412, height: 915, scale: 2.625, fontScale: mockFontScale }),
}));

import { ItemRow } from '../ItemRow';
import { makeStyles } from '../styles';
import { useTheme } from '../../../theme';
import type { TripItem } from '../../../data/trip';

const noop = () => {};

const item: TripItem = {
  id: 'swimsuit',
  name: 'Swimsuit',
  category: 'Clothing',
  quantity: 2,
  assigneeId: 'sam',
  packed: false,
  source: 'generated',
  addedAt: 0,
  updatedAt: 0,
};

function Harness() {
  const { c } = useTheme();
  return (
    <ItemRow
      item={item}
      isSoloPacker={false}
      isEditing={false}
      editingName=""
      assigneeLabel="Sam"
      onPackedToggle={noop}
      onQuantityChange={noop}
      onItemRemove={noop}
      onAssigneeCycle={noop}
      onStartEdit={noop}
      onChangeEditingName={noop}
      onFinishEdit={noop}
      onEditFocus={noop}
      c={c}
      s={makeStyles(c)}
    />
  );
}

describe('ItemRow — large text layout', () => {
  afterEach(() => {
    mockFontScale = 1;
  });

  it('at large text, moves the stepper and assignee onto their own line below the name', async () => {
    mockFontScale = 2;
    await render(<Harness />);

    const controls = screen.getByTestId('item-row-controls');
    // The quantity stepper and assignee pill live on the controls line...
    expect(within(controls).getByLabelText('Quantity of Swimsuit')).toBeTruthy();
    expect(within(controls).getByRole('button', { name: 'Sam' })).toBeTruthy();
    // ...and the name does not share it, so it gets the full row width.
    expect(within(controls).queryByText('Swimsuit')).toBeNull();
    expect(screen.getByText('Swimsuit')).toBeTruthy();
  });

  it('at normal text, keeps the single-line row', async () => {
    mockFontScale = 1;
    await render(<Harness />);

    expect(screen.queryByTestId('item-row-controls')).toBeNull();
    expect(screen.getByLabelText('Quantity of Swimsuit')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sam' })).toBeTruthy();
  });
});
