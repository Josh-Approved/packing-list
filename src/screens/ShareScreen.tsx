/**
 * Share a trip — the entire pairing UX.
 *
 * Person 1: a QR + a link, sent however they like. Person 2: scan it or tap
 * it. No account, no sign-up, ever. After this one handshake the two devices
 * stay synced forever (the link is just the introduction).
 */

import React, { useCallback, useEffect, useState } from 'react';
import {
  View,
  Text,
  Pressable,
  Share,
  StyleSheet,
  ScrollView,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import QRCode from 'react-native-qrcode-svg';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { X, Share2, ScanLine } from 'lucide-react-native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import type { RootStackParamList } from '../../App';
import { useTripsStore } from '../store/trips';
import { buildShareLink, parseShareLink } from '../sync/share';
import { t } from '../i18n';
import {
  useTheme,
  fontFamily,
  space,
  radius,
  target,
  type as ty,
  hairline,
  boundedContent,
  type Colors,
} from '../theme';

type Props = NativeStackScreenProps<RootStackParamList, 'Share'>;

export default function ShareScreen({ route, navigation }: Props) {
  const { tripId } = route.params;
  const { c } = useTheme();
  const s = makeStyles(c);

  const trip = useTripsStore((st) => st.trips.find((tp) => tp.id === tripId));
  const shareTrip = useTripsStore((st) => st.shareTrip);
  const joinShared = useTripsStore((st) => st.joinShared);

  const [scanning, setScanning] = useState(false);
  const [badCode, setBadCode] = useState(false);
  const [permission, requestPermission] = useCameraPermissions();

  // Mint (or fetch) the share secret in an effect, never during render —
  // shareTrip() routes through the trips store's updateTrip(), and mutating a
  // store while rendering triggers React's "cannot update a component while
  // rendering a different component" warning. shareTrip is idempotent (returns
  // the existing secret once minted), so re-runs are safe and don't loop.
  const hasTrip = !!trip;
  const [secret, setSecret] = useState<string | null>(null);
  useEffect(() => {
    if (!hasTrip) {
      setSecret(null);
      return;
    }
    setSecret(shareTrip(tripId));
  }, [tripId, hasTrip, shareTrip]);
  const link = secret ? buildShareLink(secret) : '';

  const onSend = useCallback(() => {
    if (link) Share.share({ message: link }).catch(() => {});
  }, [link]);

  const onScanned = useCallback(
    ({ data }: { data: string }) => {
      const sec = parseShareLink(data);
      const id = sec && joinShared(sec);
      if (!id) {
        // Say so and keep looking: the right code may be the next one it sees.
        setBadCode(true);
        return;
      }
      setScanning(false);
      navigation.replace('TripDetail', { tripId: id });
    },
    [joinShared, navigation]
  );

  const startScan = useCallback(async () => {
    if (!permission?.granted) {
      const res = await requestPermission();
      if (!res.granted) return;
    }
    setBadCode(false);
    setScanning(true);
  }, [permission, requestPermission]);

  return (
    <SafeAreaView style={s.safe} edges={['top', 'left', 'right', 'bottom']}>
      <View style={s.header}>
        <Text style={s.title} accessibilityRole="header">
          {scanning ? t('share.scanCode') : t('share.shareThis')}
        </Text>
        <Pressable
          onPress={() => (scanning ? setScanning(false) : navigation.goBack())}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={t('common.close')}
          style={({ pressed }) => [s.iconBtn, pressed && s.pressed]}
        >
          <X size={22} color={c.fg} strokeWidth={1.5} />
        </Pressable>
      </View>

      {scanning ? (
        <View style={s.scanWrap}>
          <CameraView
            style={s.camera}
            facing="back"
            barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
            onBarcodeScanned={onScanned}
          />
          <Text style={s.hint} accessibilityLiveRegion="polite">
            {badCode ? t('share.badCode') : t('share.scanHint')}
          </Text>
        </View>
      ) : (
        // Scrolls so the buttons stay reachable at large text sizes.
        <ScrollView contentContainerStyle={s.body}>
          <Text style={s.lead}>
            {t('share.leadBefore')}{' '}
            <Text style={s.leadStrong}>{trip?.name ?? t('share.thisList')}</Text>
            {t('share.leadAfter')}
          </Text>
          {link ? (
            <View style={s.qrCard}>
              <QRCode value={link} size={216} backgroundColor="#FFFFFF" />
            </View>
          ) : null}
          <Pressable
            onPress={onSend}
            accessibilityRole="button"
            accessibilityLabel={t('share.sendLink')}
            style={({ pressed }) => [s.primaryBtn, pressed && s.pressed]}
          >
            <Share2 size={18} color={c.inkButtonText} strokeWidth={1.5} />
            <Text style={s.primaryText}>{t('share.sendLink')}</Text>
          </Pressable>
          <Pressable
            onPress={startScan}
            accessibilityRole="button"
            accessibilityLabel={t('share.scanInstead')}
            style={({ pressed }) => [s.ghostBtn, pressed && s.pressed]}
          >
            <ScanLine size={18} color={c.fg} strokeWidth={1.5} />
            <Text style={s.ghostText}>{t('share.scanInstead')}</Text>
          </Pressable>
        </ScrollView>
      )}
    </SafeAreaView>
  );
}

function makeStyles(c: Colors) {
  return StyleSheet.create({
    safe: { flex: 1, backgroundColor: c.bg },
    pressed: { opacity: 0.6 },
    header: {
      ...boundedContent,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: space.s5,
      paddingVertical: space.s4,
    },
    title: { ...ty.md, fontFamily: fontFamily.sansSemibold, color: c.fg, flex: 1, marginRight: space.s3 },
    iconBtn: {
      flexShrink: 0,
      width: target.min,
      height: target.min,
      alignItems: 'center',
      justifyContent: 'center',
    },
    body: {
      ...boundedContent,
      flexGrow: 1,
      alignItems: 'center',
      paddingHorizontal: space.s7,
      paddingBottom: space.s5,
      gap: space.s6,
    },
    lead: {
      ...ty.base,
      fontFamily: fontFamily.sans,
      color: c.fgMuted,
      textAlign: 'center',
      marginTop: space.s4,
    },
    leadStrong: { fontFamily: fontFamily.sansSemibold, color: c.fg },
    qrCard: {
      padding: space.s6,
      backgroundColor: '#FFFFFF',
      borderRadius: radius.lg,
      borderWidth: hairline,
      borderColor: c.hairline,
    },
    primaryBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: space.s3,
      minHeight: target.min,
      paddingHorizontal: space.s7,
      backgroundColor: c.inkButton,
      borderRadius: radius.md,
      alignSelf: 'stretch',
    },
    primaryText: {
      ...ty.base,
      fontFamily: fontFamily.sansSemibold,
      color: c.inkButtonText,
    },
    ghostBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: space.s3,
      minHeight: target.min,
    },
    ghostText: { ...ty.base, fontFamily: fontFamily.sans, color: c.fg },
    scanWrap: { flex: 1, alignItems: 'center', gap: space.s5 },
    camera: {
      width: '86%',
      aspectRatio: 1,
      borderRadius: radius.lg,
      overflow: 'hidden',
      marginTop: space.s5,
    },
    hint: {
      ...ty.sm,
      fontFamily: fontFamily.sans,
      color: c.fgMuted,
      textAlign: 'center',
      paddingHorizontal: space.s7,
    },
  });
}
