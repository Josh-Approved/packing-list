/**
 * TripsHomeScreen — root of the app.
 *
 * Empty state on first launch: "No trips yet" + a primary "+ New trip" CTA.
 * Once trips exist: a list of cards (name, duration, type-icon row, packed
 * progress) + a floating "+" button bottom-right.
 *
 * Tapping a card navigates to TripDetail with the trip's id.
 * Tapping "+" creates a new trip with smart defaults and navigates to it.
 */

import React, { useCallback, useState } from 'react';
import {
  View,
  Text,
  ScrollView,
  Pressable,
  Alert,
  useWindowDimensions,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Plus, Settings } from 'lucide-react-native';
import * as Haptics from 'expo-haptics';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useTripsStore } from '../store/trips';
import TipJarSheet from '../components/TipJarSheet';
import GenderPrompt from '../components/GenderPrompt';
import { useActionMenu, usePrompt } from '../components/Dialogs';
import { GestureDetector } from 'react-native-gesture-handler';
import { FundingFooter } from '../components/FundingFooter';
import { usePullRevealFooter } from '../components/usePullRevealFooter';
import { TIP_JAR_ENABLED } from '../lib/links';
import { TIP_PRODUCT_IDS } from '../constants/tipProducts';
import { type Trip } from '../data/trip';
import { t as tr } from '../i18n';
import { useTheme, space } from '../theme';
import type { RootStackParamList } from '../../App';
import { TripCard } from './tripsHome/TripCard';
import { makeStyles } from './tripsHome/styles';

type Props = NativeStackScreenProps<RootStackParamList, 'TripsHome'>;

/** Above the largest ordinary iPhone text size (1.35), below the first
 *  accessibility one (1.8). Android goes up to 2. */
const BIG_TEXT = 1.5;

export default function TripsHomeScreen({ navigation }: Props) {
  const { c } = useTheme();
  const { fontScale } = useWindowDimensions();
  const s = makeStyles(c);

  const trips = useTripsStore((st) => st.trips);
  const duplicateTrip = useTripsStore((st) => st.duplicateTrip);
  const updateTrip = useTripsStore((st) => st.updateTrip);
  const deleteTrip = useTripsStore((st) => st.deleteTrip);

  // The quiet tertiary "Support this app" footer link opens the tip jar.
  const [tipVisible, setTipVisible] = useState(false);

  const menu = useActionMenu();
  const prompt = usePrompt();

  const {
    pullToReveal,
    reveal,
    gesture,
    onScrollJS,
    onScrollViewLayout,
    onContentSizeChange,
    footerHeight,
    onFooterLayout,
  } = usePullRevealFooter();

  const handleNewTrip = useCallback(() => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    // Step 1 is the Trip Information screen. The trip itself is only minted
    // when the user taps Continue there — backing out makes nothing, so
    // there are never orphan drafts to clean up.
    navigation.navigate('TripInfo');
  }, [navigation]);

  const handleTripLongPress = useCallback((trip: Trip) => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    menu.open({
      title: trip.name,
      options: [
        // Duplicate — create a copy and stay on the home screen so the user
        // sees both cards. They can rename or open from there.
        { label: tr('home.duplicate'), onPress: () => duplicateTrip(trip.id) },
        {
          label: tr('common.rename'),
          onPress: () =>
            prompt.open({
              title: tr('home.renameTrip'),
              initialValue: trip.name,
              selectAll: true,
              onSubmit: (name) =>
                // Submitted as it was: keep a rename that arrived meanwhile.
                updateTrip(trip.id, (t) => (name === trip.name ? t : { ...t, name })),
            }),
        },
        {
          label: tr('common.delete'),
          destructive: true,
          // Two-step confirm protects against an accidental long-press on a
          // trip with real data in it. Alert.alert is cross-platform.
          onPress: () =>
            Alert.alert(
              tr('home.deleteTitle', { name: trip.name }),
              tr('home.deleteMessage'),
              [
                { text: tr('common.cancel'), style: 'cancel' },
                {
                  text: tr('common.delete'),
                  style: 'destructive',
                  onPress: () => deleteTrip(trip.id),
                },
              ]
            ),
        },
      ],
    });
  }, [menu, prompt, duplicateTrip, updateTrip, deleteTrip]);

  const handleOpenSettings = useCallback(() => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    navigation.navigate('Settings');
  }, [navigation]);

  const isEmpty = trips.length === 0;

  // At the accessibility text sizes the title and the button don't fit side by
  // side, and a header that stays put would fill the screen. There the title
  // takes its own line and the header scrolls away with the list.
  const bigText = fontScale >= BIG_TEXT;
  const header = (
    <View style={[s.header, bigText && s.headerBig, bigText && !isEmpty && s.headerInList]}>
      <Text style={[s.title, bigText && s.titleBig]} accessibilityRole="header">
        {tr('home.title')}
      </Text>
      <Pressable
        onPress={handleOpenSettings}
        hitSlop={12}
        style={({ pressed }) => [s.menuBtn, pressed && s.menuBtnPressed]}
        accessibilityRole="button"
        accessibilityLabel={tr('settings.title')}
      >
        <Settings size={22} color={c.fg} strokeWidth={1.5} />
      </Pressable>
    </View>
  );

  const empty = (
    <View style={[s.emptyWrap, bigText && s.emptyWrapBig]}>
      <Text style={s.emptyTitle} accessibilityRole="header">{tr('home.emptyTitle')}</Text>
      <Text style={s.emptyHint}>{tr('home.emptyHint')}</Text>
      <Pressable
        onPress={handleNewTrip}
        style={({ pressed }) => [s.primaryBtn, pressed && s.primaryBtnPressed]}
        accessibilityRole="button"
        accessibilityLabel={tr('home.newTrip')}
      >
        <Plus size={18} color={c.inkButtonText} strokeWidth={1.5} />
        <Text style={s.primaryBtnLabel}>{tr('home.newTrip')}</Text>
      </Pressable>
    </View>
  );

  return (
    <SafeAreaView style={s.safe} edges={['top', 'left', 'right']}>
      {!bigText && header}

      {isEmpty && !bigText ? empty : null}

      {isEmpty ? (
        // At the largest sizes the empty state can be taller than the screen,
        // so it scrolls, header included.
        bigText ? (
          <ScrollView testID="home-list" style={s.scroll} contentContainerStyle={{ flexGrow: 1 }}>
            {header}
            {empty}
            <FundingFooter onSupport={() => setTipVisible(true)} />
          </ScrollView>
        ) : (
          <FundingFooter onSupport={() => setTipVisible(true)} />
        )
      ) : (
        <GestureDetector gesture={gesture}>
        <ScrollView
          testID="home-list"
          style={s.scroll}
          contentContainerStyle={[s.scrollContent, { flexGrow: 1 }]}
          onScroll={pullToReveal ? onScrollJS : undefined}
          scrollEventThrottle={16}
          alwaysBounceVertical={pullToReveal}
          overScrollMode={pullToReveal ? 'never' : 'auto'}
          onLayout={onScrollViewLayout}
          onContentSizeChange={(_w, h) => onContentSizeChange(_w, h)}
        >
          {bigText ? header : null}
          {trips.map((t) => (
            <TripCard
              key={t.id}
              trip={t}
              onPress={() => navigation.navigate('TripDetail', { tripId: t.id })}
              onLongPress={() => handleTripLongPress(t)}
              c={c}
            />
          ))}
          <View style={s.footerHolder} onLayout={onFooterLayout}>
            <FundingFooter
              onSupport={() => setTipVisible(true)}
              reveal={reveal}
              pullToReveal={pullToReveal}
            />
          </View>
        </ScrollView>
        </GestureDetector>
      )}

      {!isEmpty && (
        <Pressable
          onPress={handleNewTrip}
          style={({ pressed }) => [
            s.fab,
            { bottom: footerHeight + space.s4 },
            pressed && s.fabPressed,
          ]}
          accessibilityRole="button"
          accessibilityLabel={tr('home.newTrip')}
        >
          <Plus size={24} color={c.inkButtonText} strokeWidth={1.5} />
        </Pressable>
      )}

      {TIP_JAR_ENABLED && tipVisible && (
        <TipJarSheet
          visible
          onDismiss={() => setTipVisible(false)}
          productIds={TIP_PRODUCT_IDS}
        />
      )}

      <GenderPrompt />

      {menu.element}
      {prompt.element}
    </SafeAreaView>
  );
}
