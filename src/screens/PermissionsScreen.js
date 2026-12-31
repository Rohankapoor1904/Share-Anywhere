import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  SafeAreaView,
  ScrollView,
  AppState,
  Platform
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import GlassCard from '../components/GlassCard';
import Icon from '../components/Icon';
import AmbientBackground from '../components/AmbientBackground';
import { useTheme } from '../theme';
import {
  requestDiscoveryPermissions,
  requestStoragePermissions,
  ensureNotificationPermission,
  getPermissionStatusSummary,
  openLocationSettings
} from '../utils/permissions';
import { defaultLogger } from '../utils/logger';
import { NativeBridge } from '../native/NativeBridge';

export const ONBOARDING_DONE_KEY = '@localshare:onboarding_done';

export default function PermissionsScreen({ navigation }) {
  const { theme } = useTheme();
  const autoRequestedRef = useRef(false);
  const [showOptional, setShowOptional] = useState(false);
  const [status, setStatus] = useState({
    notifications: Platform.OS !== 'android',
    liveAlerts: Platform.OS !== 'android',
    overlay: Platform.OS !== 'android',
    batteryUnrestricted: Platform.OS !== 'android',
    allFiles: Platform.OS !== 'android',
    nearbyWifi: Platform.OS !== 'android',
    bluetooth: Platform.OS !== 'android',
    locationServiceNeeded: false,
    sdkInt: Number(Platform.Version) || 0
  });

  const refreshStatus = useCallback(async () => {
    try {
      const next = await getPermissionStatusSummary();
      setStatus(next);
    } catch (err) {
      defaultLogger.warn('Failed reading permission statuses:', err.message);
    }
  }, []);

  useEffect(() => {
    // Automatically prompt runtime permissions once on first open of setup screen.
    if (!autoRequestedRef.current) {
      autoRequestedRef.current = true;
      requestDiscoveryPermissions()
        .catch((err) => defaultLogger.warn('Initial permission prompt error:', err.message))
        .finally(() => {
          refreshStatus();
        });
    } else {
      refreshStatus();
    }

    const sub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        refreshStatus();
      }
    });
    return () => {
      sub.remove();
    };
  }, [refreshStatus]);

  const handleGrantRuntime = async () => {
    await requestDiscoveryPermissions();
    await refreshStatus();
  };

  const handleGrantNotifications = async () => {
    await ensureNotificationPermission();
    await refreshStatus();
  };

  const handleOpenLiveAlerts = async () => {
    await NativeBridge.openLiveUpdatesSettings().catch((err) =>
      defaultLogger.warn('Open Live Updates settings failed:', err.message)
    );
  };

  const handleGrantOverlay = async () => {
    await NativeBridge.requestOverlayPermission().catch((err) =>
      defaultLogger.warn('Request overlay permission failed:', err.message)
    );
  };

  const handleGrantBattery = async () => {
    await NativeBridge.requestIgnoreBatteryOptimizations().catch((err) =>
      defaultLogger.warn('Request battery exemption failed:', err.message)
    );
  };

  const handleGrantStorage = async () => {
    await requestStoragePermissions();
    if (Platform.OS === 'android' && Number(Platform.Version) >= 30) {
      const granted = await NativeBridge.hasAllFilesAccess().catch(() => false);
      if (!granted) {
        await NativeBridge.requestAllFilesAccess().catch((err) =>
          defaultLogger.warn('Request all-files access failed:', err.message)
        );
      }
    }
    await refreshStatus();
  };

  const handleOpenLocation = async () => {
    await openLocationSettings();
  };

  const handleContinue = async () => {
    try {
      await AsyncStorage.setItem(ONBOARDING_DONE_KEY, 'true');
    } catch (err) {
      defaultLogger.warn('Failed saving onboarding flag:', err.message);
    }
    if (navigation.canGoBack()) {
      navigation.goBack();
    } else {
      navigation.replace('Main');
    }
  };

  const essentialItems = [
    {
      key: 'nearby',
      icon: 'wifi',
      title: 'Nearby Devices',
      desc: status.sdkInt >= 33
        ? 'Finds phones & PCs nearby via Wi-Fi and Bluetooth — no Location needed.'
        : 'Finds phones & PCs nearby via Wi-Fi, Bluetooth, and Location (Android 12 or older).',
      granted: status.nearbyWifi && status.bluetooth,
      onPress: handleGrantRuntime
    },
    {
      key: 'notifications',
      icon: 'activity',
      title: 'Notifications',
      desc: 'Shows live transfer progress, incoming requests, and quick Cancel controls.',
      granted: status.notifications,
      onPress: handleGrantNotifications
    }
  ];

  const optionalItems = [
    ...(status.sdkInt >= 36
      ? [{
        key: 'liveAlerts',
        icon: 'localsend',
        title: 'Live Alerts / Live Updates',
        desc: 'Android 16+ status-bar capsule during active transfers.',
        granted: status.liveAlerts,
        onPress: handleOpenLiveAlerts
      }]
      : []),
    {
      key: 'overlay',
      icon: 'eye',
      title: 'Dynamic Bar Overlay',
      desc: 'Optional floating camera-side pill over other apps.',
      granted: status.overlay,
      onPress: handleGrantOverlay
    },
    {
      key: 'battery',
      icon: 'shield',
      title: 'Unrestricted Background',
      desc: 'Only needed if Android disconnects background PC sessions.',
      granted: status.batteryUnrestricted,
      onPress: handleGrantBattery
    },
    {
      key: 'storage',
      icon: 'folder',
      title: 'All Files Access (PC Explorer)',
      desc: 'Optional — only needed so a paired PC can browse all phone folders. Normal send/receive works without it.',
      granted: status.allFiles,
      onPress: handleGrantStorage
    }
  ];

  const grantedCount = essentialItems.filter((item) => item.granted).length;
  const allReady = grantedCount === essentialItems.length && !status.locationServiceNeeded;

  return (
    <AmbientBackground intense>
      <SafeAreaView style={styles.safeArea}>
        <ScrollView contentContainerStyle={styles.container}>
          <View style={styles.header}>
            <Text style={[styles.badge, { color: theme.colors.primary }]}>
              QUICK SETUP • {grantedCount}/{essentialItems.length} ESSENTIAL READY
            </Text>
            <Text style={[styles.title, { color: theme.colors.text }]}>Ready in One Tap</Text>
            <Text style={[styles.subtitle, { color: theme.colors.textSecondary }]}>
              Like Quick Share & LocalSend, LocalShare only needs Nearby Devices and Notifications to send and receive files — no Location or Storage permission required.
            </Text>
          </View>

          <GlassCard style={styles.card} variant="interactive">
            {essentialItems.map((item, idx) => (
              <View
                key={item.key}
                style={[
                  styles.permRow,
                  idx > 0 && [styles.borderTop, { borderTopColor: theme.colors.border }]
                ]}
              >
                <View style={[styles.permGlyph, { backgroundColor: theme.colors.primaryGlow, borderColor: 'transparent' }]}>
                  <Icon name={item.icon} size={17} color={theme.colors.primary} strokeWidth={2.1} />
                </View>
                <View style={styles.permInfo}>
                  <Text style={[styles.permTitle, { color: theme.colors.text }]}>{item.title}</Text>
                  <Text style={[styles.permDesc, { color: theme.colors.textSecondary }]}>{item.desc}</Text>
                </View>
                <TouchableOpacity
                  style={[
                    styles.permBtn,
                    item.granted
                      ? { backgroundColor: theme.colors.successGlow }
                      : { backgroundColor: theme.colors.primary }
                  ]}
                  onPress={item.onPress}
                  activeOpacity={0.75}
                >
                  {item.granted ? (
                    <>
                      <Icon name="check" size={11} color={theme.colors.success} strokeWidth={3} />
                      <Text style={[styles.permBtnText, { color: theme.colors.success }]}>On</Text>
                    </>
                  ) : (
                    <Text style={[styles.permBtnText, { color: theme.mode === 'light' ? '#ffffff' : '#000000' }]}>
                      Allow
                    </Text>
                  )}
                </TouchableOpacity>
              </View>
            ))}

            {status.locationServiceNeeded ? (
              <View style={[styles.permRow, styles.borderTop, { borderTopColor: theme.colors.border }]}>
                <View style={[styles.permGlyph, { backgroundColor: theme.colors.warningGlow, borderColor: 'transparent' }]}>
                  <Icon name="alert" size={17} color={theme.colors.warning} strokeWidth={2.1} />
                </View>
                <View style={styles.permInfo}>
                  <Text style={[styles.permTitle, { color: theme.colors.text }]}>Location Service</Text>
                  <Text style={[styles.permDesc, { color: theme.colors.textSecondary }]}>
                    On Android 12 or older, offline sharing needs Location switched on.
                  </Text>
                </View>
                <TouchableOpacity
                  testID="permissions-location-service"
                  style={[styles.permBtn, { backgroundColor: theme.colors.primary }]}
                  onPress={handleOpenLocation}
                >
                  <Text style={[styles.permBtnText, { color: theme.mode === 'light' ? '#ffffff' : '#000000' }]}>
                    Turn on
                  </Text>
                </TouchableOpacity>
              </View>
            ) : null}
          </GlassCard>

          <TouchableOpacity
            style={styles.optionalToggle}
            onPress={() => setShowOptional((prev) => !prev)}
            activeOpacity={0.75}
          >
            <Text style={[styles.optionalToggleText, { color: theme.colors.textSecondary }]}>
              {showOptional ? 'Hide Optional Features' : 'Optional Features (Overlay, PC Explorer, Battery)'}
            </Text>
            <Icon
              name={showOptional ? 'chevron-up' : 'chevron-down'}
              size={15}
              color={theme.colors.textSecondary}
              strokeWidth={2.2}
            />
          </TouchableOpacity>

          {showOptional ? (
            <GlassCard style={styles.card} variant="interactive">
              {optionalItems.map((item, idx) => (
                <View
                  key={item.key}
                  style={[
                    styles.permRow,
                    idx > 0 && [styles.borderTop, { borderTopColor: theme.colors.border }]
                  ]}
                >
                  <View style={[styles.permGlyph, { backgroundColor: theme.colors.fill, borderColor: 'transparent' }]}>
                    <Icon name={item.icon} size={17} color={theme.colors.textSecondary} strokeWidth={2.1} />
                  </View>
                  <View style={styles.permInfo}>
                    <Text style={[styles.permTitle, { color: theme.colors.text }]}>{item.title}</Text>
                    <Text style={[styles.permDesc, { color: theme.colors.textSecondary }]}>{item.desc}</Text>
                  </View>
                  <TouchableOpacity
                    style={[
                      styles.permBtn,
                      item.granted
                        ? { backgroundColor: theme.colors.successGlow }
                        : { backgroundColor: theme.colors.fill }
                    ]}
                    onPress={item.onPress}
                    activeOpacity={0.75}
                  >
                    {item.granted ? (
                      <>
                        <Icon name="check" size={11} color={theme.colors.success} strokeWidth={3} />
                        <Text style={[styles.permBtnText, { color: theme.colors.success }]}>On</Text>
                      </>
                    ) : (
                      <Text style={[styles.permBtnText, { color: theme.colors.text }]}>
                        Set up
                      </Text>
                    )}
                  </TouchableOpacity>
                </View>
              ))}
            </GlassCard>
          ) : null}

          <TouchableOpacity
            style={[styles.continueBtn, { backgroundColor: theme.colors.primary }]}
            onPress={handleContinue}
            activeOpacity={0.85}
          >
            <Text style={[styles.continueBtnText, { color: theme.mode === 'light' ? '#ffffff' : '#000000' }]}>
              {allReady ? 'Start Using LocalShare' : 'Continue to LocalShare'}
            </Text>
            <Icon name="arrow-right" size={15} color={theme.mode === 'light' ? '#ffffff' : '#000000'} strokeWidth={2.4} />
          </TouchableOpacity>
        </ScrollView>
      </SafeAreaView>
    </AmbientBackground>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1
  },
  container: {
    flexGrow: 1,
    padding: 18,
    justifyContent: 'center'
  },
  header: {
    marginBottom: 18,
    alignItems: 'center'
  },
  badge: {
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.5,
    marginBottom: 6,
    fontVariant: ['tabular-nums']
  },
  title: {
    fontSize: 23,
    fontWeight: '700',
    textAlign: 'center',
    marginBottom: 6
  },
  subtitle: {
    fontSize: 13,
    textAlign: 'center',
    lineHeight: 19
  },
  card: {
    marginBottom: 20
  },
  permRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 11
  },
  borderTop: {
    borderTopWidth: StyleSheet.hairlineWidth
  },
  permGlyph: {
    width: 34,
    height: 34,
    borderRadius: 10,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 11
  },
  permInfo: {
    flex: 1,
    marginRight: 10
  },
  permTitle: {
    fontSize: 14,
    fontWeight: '700'
  },
  permDesc: {
    fontSize: 11.5,
    marginTop: 1,
    lineHeight: 15.5
  },
  permBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 13,
    paddingVertical: 7,
    borderRadius: 10,
    borderCurve: 'continuous',
    gap: 3
  },
  permBtnText: {
    fontSize: 12,
    fontWeight: '700'
  },
  continueBtn: {
    flexDirection: 'row',
    justifyContent: 'center',
    paddingVertical: 14,
    borderRadius: 14,
    borderCurve: 'continuous',
    alignItems: 'center',
    gap: 8
  },
  optionalToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 10,
    marginBottom: 10,
    gap: 6
  },
  optionalToggleText: {
    fontSize: 12.5,
    fontWeight: '600'
  },
  continueBtnText: {
    fontSize: 15.5,
    fontWeight: '700'
  }
});
