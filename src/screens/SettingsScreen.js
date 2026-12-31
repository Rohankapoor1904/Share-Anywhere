import React, { useState, useEffect } from 'react';
import {
  View,
  Text,
  TextInput,
  Switch,
  TouchableOpacity,
  StyleSheet,
  SafeAreaView,
  ScrollView,
  AppState,
  Platform
} from 'react-native';
import { useLocalShare } from '../engine/providers';
import { NativeBridge } from '../native/NativeBridge';
import Icon from '../components/Icon';
import { useTheme } from '../theme';
import GlassCard from '../components/GlassCard';
import AmbientBackground from '../components/AmbientBackground';

export default function SettingsScreen({ navigation }) {
  const {
    settings,
    updateSettings,
    selfDevice,
    setDisplayName,
    autoReconnect,
    toggleAutoReconnect,
    liveClipboardEnabled,
    toggleLiveClipboard,
    nearbyState,
    setNearbyEnabled,
    telemetryHudEnabled,
    toggleTelemetryHud,
    dynamicIslandMode,
    liveUpdateDiagnostics,
    setDynamicIslandMode,
    openLiveUpdatesSettings,
    requestOverlayPermission,
    refreshNetworkDiagnostics
  } = useLocalShare();
  const { theme, themeId, setThemeId, availableThemes } = useTheme();
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [deviceNameInput, setDeviceNameInput] = useState(selfDevice.displayName || '');
  const [savingName, setSavingName] = useState(false);
  const [bgStatus, setBgStatus] = useState({
    companionEnabled: true,
    batteryUnrestricted: Platform.OS !== 'android',
    allFiles: Platform.OS !== 'android'
  });

  const refreshBgStatus = async () => {
    if (!NativeBridge.isAvailable()) return;
    const [companionEnabled, batteryUnrestricted, allFiles] = await Promise.all([
      NativeBridge.isCompanionModeEnabled().catch(() => true),
      NativeBridge.isIgnoringBatteryOptimizations().catch(() => false),
      NativeBridge.hasAllFilesAccess().catch(() => false)
    ]);
    setBgStatus({
      companionEnabled: Boolean(companionEnabled),
      batteryUnrestricted: Boolean(batteryUnrestricted),
      allFiles: Boolean(allFiles)
    });
  };

  useEffect(() => {
    refreshBgStatus();
    const sub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') refreshBgStatus();
    });
    return () => { sub.remove(); };
  }, []);

  const handleToggleCompanion = async (val) => {
    setBgStatus((prev) => ({ ...prev, companionEnabled: val }));
    await NativeBridge.setCompanionModeEnabled(val);
    refreshBgStatus();
  };

  useEffect(() => {
    setDeviceNameInput(selfDevice.displayName || '');
  }, [selfDevice.displayName]);

  const handleSaveDeviceName = async () => {
    const trimmed = deviceNameInput.trim();
    if (!trimmed || savingName) return;
    setSavingName(true);
    try {
      const saved = await setDisplayName(trimmed);
      setDeviceNameInput(saved);
    } finally {
      setSavingName(false);
    }
  };

  const handleToggleAutoAcceptTrusted = (val) => {
    updateSettings({ autoAcceptTrusted: val });
  };

  const handleToggleAutoAcceptAll = (val) => {
    updateSettings({ autoAcceptAll: val });
  };

  const nearbySupported = Boolean(nearbyState && nearbyState.supported);
  const nearbyOn = nearbySupported && Boolean(nearbyState && nearbyState.enabled);
  const nearbyDescription = nearbySupported
    ? 'Send to nearby Android phones without a shared Wi-Fi, using Bluetooth and Wi-Fi Direct.'
    : `Unavailable: ${(nearbyState && nearbyState.reason) || 'Google Play Services is required.'}`;

  return (
    <AmbientBackground>
      <SafeAreaView style={styles.safeArea}>
        <ScrollView contentContainerStyle={styles.container}>
          {/* Editorial Screen Header */}
          <View style={styles.editorialHeader}>
            <Text style={[styles.editorialTitle, { color: theme.colors.text }]}>Settings</Text>
            <Text style={[styles.editorialSubtitle, { color: theme.colors.textSecondary }]}>
              Appearance, live ecosystem sync, and security
            </Text>
          </View>

          {/* Device Identity Card */}
          <GlassCard style={styles.card}>
            <Text style={[styles.sectionTitle, { color: theme.colors.primary }]}>Device Identity</Text>
            <Text style={[styles.sectionSubtitle, { color: theme.colors.textSecondary }]}>
              Choose how this phone appears to nearby PCs and phones.
            </Text>
            <View style={styles.nameRow}>
              <TextInput
                testID="settings-device-name-input"
                style={[
                  styles.nameInput,
                  {
                    backgroundColor: theme.colors.surface,
                    borderColor: theme.colors.border,
                    color: theme.colors.text
                  }
                ]}
                value={deviceNameInput}
                onChangeText={setDeviceNameInput}
                maxLength={32}
                placeholder="Device name" // justified: TextInput hint
                placeholderTextColor={theme.colors.textMuted} // justified: TextInput hint
                returnKeyType="done"
                onSubmitEditing={handleSaveDeviceName}
              />
              <TouchableOpacity
                testID="settings-device-name-save"
                style={[
                  styles.saveNameBtn,
                  {
                    backgroundColor: theme.colors.primary,
                    opacity: !deviceNameInput.trim() || deviceNameInput.trim() === selfDevice.displayName || savingName ? 0.5 : 1
                  }
                ]}
                disabled={!deviceNameInput.trim() || deviceNameInput.trim() === selfDevice.displayName || savingName}
                onPress={handleSaveDeviceName}
                activeOpacity={0.75}
              >
                <Text style={styles.saveNameBtnText}>Save</Text>
              </TouchableOpacity>
            </View>
          </GlassCard>

          {/* Live Ecosystem & Automation Card */}
          <GlassCard style={styles.card}>
            <Text style={[styles.sectionTitle, { color: theme.colors.primary }]}>Live Ecosystem & Sync</Text>
            <Text style={[styles.sectionSubtitle, { color: theme.colors.textSecondary }]}>
              Automatic background linking and seamless clipboard continuity.
            </Text>

            <View style={styles.settingRow}>
              <View style={styles.settingTextContainer}>
                <Text style={[styles.settingLabel, { color: theme.colors.text }]}>Auto-Reconnect to Trusted Devices</Text>
                <Text style={[styles.settingDesc, { color: theme.colors.textSecondary }]}>
                  Automatically connect to your paired PC when spotted on the same Wi-Fi network.
                </Text>
              </View>
              <Switch
                value={!!autoReconnect}
                onValueChange={toggleAutoReconnect}
                trackColor={{ false: theme.colors.border, true: theme.colors.primary }}
                thumbColor={autoReconnect ? '#ffffff' : theme.colors.textMuted}
              />
            </View>

            <View style={[styles.settingRow, styles.borderTop, { borderTopColor: theme.colors.border }]}>
              <View style={styles.settingTextContainer}>
                <Text style={[styles.settingLabel, { color: theme.colors.text }]}>Live Clipboard Auto-Sync</Text>
                <Text style={[styles.settingDesc, { color: theme.colors.textSecondary }]}>
                  Seamlessly mirror copied text between Phone and PC with echo loop suppression.
                </Text>
              </View>
              <Switch
                value={!!liveClipboardEnabled}
                onValueChange={toggleLiveClipboard}
                trackColor={{ false: theme.colors.border, true: theme.colors.primary }}
                thumbColor={liveClipboardEnabled ? '#ffffff' : theme.colors.textMuted}
              />
            </View>

            <View style={[styles.settingRow, styles.borderTop, { borderTopColor: theme.colors.border }]}>
              <View style={styles.settingTextContainer}>
                <Text style={[styles.settingLabel, { color: theme.colors.text }]}>Offline Sharing (Nearby)</Text>
                <Text style={[styles.settingDesc, { color: nearbySupported ? theme.colors.textSecondary : theme.colors.warning }]}>
                  {nearbyDescription}
                </Text>
              </View>
              <Switch
                testID="settings-nearby-toggle"
                value={nearbyOn}
                disabled={!nearbySupported}
                onValueChange={(val) => { setNearbyEnabled(val); }}
                trackColor={{ false: theme.colors.border, true: theme.colors.primary }}
                thumbColor={nearbyOn ? '#ffffff' : theme.colors.textMuted}
              />
            </View>
          </GlassCard>

          {/* Theme & Appearance Card */}
          <GlassCard style={styles.card}>
            <Text style={[styles.sectionTitle, { color: theme.colors.primary }]}>Appearance & Theme</Text>
            <Text style={[styles.sectionSubtitle, { color: theme.colors.textSecondary }]}>
              Select a tailored high-contrast palette. Changes apply instantly.
            </Text>

            <View style={styles.themeGrid}>
              {availableThemes.map((item) => {
                const isSelected = item.id === themeId;
                return (
                  <TouchableOpacity
                    key={item.id}
                    activeOpacity={0.75}
                    style={[
                      styles.themeCard,
                      {
                        backgroundColor: item.colors.surface,
                        borderColor: isSelected ? item.colors.primary : theme.colors.border,
                        borderWidth: isSelected ? 2 : 1
                      }
                    ]}
                    onPress={() => setThemeId(item.id)}
                    testID={`theme-option-${item.id}`}
                  >
                    <View style={styles.themeCardTop}>
                      <View style={styles.themeNameRow}>
                        <Text
                          style={[styles.themeCardName, { color: item.colors.text }]}
                          numberOfLines={1}
                        >
                          {item.name}
                        </Text>
                        {isSelected ? (
                          <View style={[styles.selectedPill, { backgroundColor: item.colors.primary }]}>
                            <Icon name="check" size={10} color={item.mode === 'light' ? '#ffffff' : '#000000'} strokeWidth={3.2} />
                            <Text style={[styles.selectedPillText, { color: item.mode === 'light' ? '#ffffff' : '#000000' }]}>
                              Active
                            </Text>
                          </View>
                        ) : null}
                      </View>
                      <Text style={[styles.themeCardDesc, { color: item.colors.textSecondary }]}>
                        {item.description}
                      </Text>
                    </View>

                    {/* Swatch preview dots */}
                    <View style={styles.swatchRow}>
                      <View style={[styles.swatchDot, { backgroundColor: item.colors.background, borderColor: item.colors.border }]} />
                      <View style={[styles.swatchDot, { backgroundColor: item.colors.cardSolid, borderColor: item.colors.border }]} />
                      <View style={[styles.swatchDot, { backgroundColor: item.colors.primary, borderColor: item.colors.border }]} />
                      <View style={[styles.swatchDot, { backgroundColor: item.colors.accent, borderColor: item.colors.border }]} />
                      <View style={[styles.swatchDot, { backgroundColor: item.colors.success, borderColor: item.colors.border }]} />
                    </View>
                  </TouchableOpacity>
                );
              })}
            </View>
          </GlassCard>

          {/* Dynamic Island & Live Alerts Card */}
          <GlassCard style={styles.card}>
            <Text style={[styles.sectionTitle, { color: theme.colors.primary }]}>Dynamic Island & Live Alerts</Text>
            <Text style={[styles.sectionSubtitle, { color: theme.colors.textSecondary }]}>
              Show live transfer progress around the camera punch-hole using Android 16 Live Updates or the universal overlay capsule.
            </Text>

            <View style={styles.modeRow}>
              {[
                { id: 'auto', label: 'Auto' },
                { id: 'always_overlay', label: 'Always Overlay' },
                { id: 'off', label: 'Off' }
              ].map((opt) => {
                const active = dynamicIslandMode === opt.id;
                return (
                  <TouchableOpacity
                    key={opt.id}
                    testID={`island-mode-${opt.id}`}
                    style={[
                      styles.modePill,
                      {
                        backgroundColor: active ? theme.colors.primary : theme.colors.surface,
                        borderColor: active ? theme.colors.primary : theme.colors.border
                      }
                    ]}
                    onPress={() => { setDynamicIslandMode(opt.id); }}
                    activeOpacity={0.75}
                  >
                    <Text
                      style={[
                        styles.modePillText,
                        { color: active ? (theme.mode === 'light' ? '#ffffff' : '#000000') : theme.colors.textSecondary }
                      ]}
                    >
                      {opt.label}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>

            <View style={[styles.settingRow, styles.borderTop, { borderTopColor: theme.colors.border }]}>
              <View style={styles.settingTextContainer}>
                <Text style={[styles.settingLabel, { color: theme.colors.text }]}>OS Live Updates / Live Alerts</Text>
                <Text style={[styles.settingDesc, { color: theme.colors.textSecondary }]}>
                  {liveUpdateDiagnostics && liveUpdateDiagnostics.canPostPromotedNotifications
                    ? 'Promoted ongoing notifications allowed by OS.'
                    : 'Open system settings to allow Live Updates / Live Alerts.'}
                </Text>
              </View>
              <TouchableOpacity
                testID="open-live-updates-settings"
                style={[styles.pillBtn, { borderColor: theme.colors.borderHighlight, backgroundColor: theme.colors.surface }]}
                onPress={() => { openLiveUpdatesSettings(); }}
              >
                <Text style={[styles.pillBtnText, { color: theme.colors.primary }]}>Open</Text>
              </TouchableOpacity>
            </View>

            <View style={[styles.settingRow, styles.borderTop, { borderTopColor: theme.colors.border }]}>
              <View style={styles.settingTextContainer}>
                <Text style={[styles.settingLabel, { color: theme.colors.text }]}>Dynamic Island Overlay</Text>
                <Text style={[styles.settingDesc, { color: theme.colors.textSecondary }]}>
                  {liveUpdateDiagnostics && liveUpdateDiagnostics.canDrawOverlays
                    ? 'Overlay permission granted — works on Android 8–16.'
                    : 'Grant display-over-apps permission for punch-hole capsule.'}
                </Text>
              </View>
              <TouchableOpacity
                testID="request-overlay-permission"
                style={[
                  styles.pillBtn,
                  {
                    borderColor: liveUpdateDiagnostics && liveUpdateDiagnostics.canDrawOverlays
                      ? theme.colors.success
                      : theme.colors.borderHighlight,
                    backgroundColor: theme.colors.surface
                  }
                ]}
                onPress={() => {
                  requestOverlayPermission();
                  setTimeout(() => { refreshNetworkDiagnostics(); }, 1000);
                }}
              >
                <Text
                  style={[
                    styles.pillBtnText,
                    {
                      color: liveUpdateDiagnostics && liveUpdateDiagnostics.canDrawOverlays
                        ? theme.colors.success
                        : theme.colors.primary
                    }
                  ]}
                >
                  {liveUpdateDiagnostics && liveUpdateDiagnostics.canDrawOverlays ? 'Granted' : 'Enable'}
                </Text>
              </TouchableOpacity>
            </View>
          </GlassCard>

          {/* Pairing & Security Card */}
          <GlassCard style={styles.card}>
            <Text style={[styles.sectionTitle, { color: theme.colors.primary }]}>Security & Pairing</Text>

            <View style={styles.settingRow}>
              <View style={styles.settingTextContainer}>
                <Text style={[styles.settingLabel, { color: theme.colors.text }]}>Auto-Accept Trusted Devices</Text>
                <Text style={[styles.settingDesc, { color: theme.colors.textSecondary }]}>
                  Accept transfers automatically from previously paired devices without PIN challenge.
                </Text>
              </View>
              <Switch
                value={!!settings.autoAcceptTrusted}
                onValueChange={handleToggleAutoAcceptTrusted}
                trackColor={{ false: theme.colors.border, true: theme.colors.primary }}
                thumbColor={settings.autoAcceptTrusted ? '#ffffff' : theme.colors.textMuted}
              />
            </View>

            <View style={[styles.settingRow, styles.borderTop, { borderTopColor: theme.colors.border }]}>
              <View style={styles.settingTextContainer}>
                <Text style={[styles.settingLabel, { color: theme.colors.text }]}>Auto-Accept All Nearby Devices</Text>
                <Text style={[styles.settingDesc, { color: theme.colors.textSecondary }]}>
                  Allow any device on LAN to transfer files without PIN verification (Low Security).
                </Text>
              </View>
              <Switch
                value={!!settings.autoAcceptAll}
                onValueChange={handleToggleAutoAcceptAll}
                trackColor={{ false: theme.colors.border, true: theme.colors.danger }}
                thumbColor={settings.autoAcceptAll ? '#ffffff' : theme.colors.textMuted}
              />
            </View>
          </GlassCard>


          {/* Background Reliability Card */}
          <GlassCard style={styles.card}>
            <Text style={[styles.sectionTitle, { color: theme.colors.primary }]}>Background Reliability</Text>
            <Text style={[styles.sectionSubtitle, { color: theme.colors.textSecondary }]}>
              Keep remote files, Live Link, and clipboard sync working when switching apps or locking the screen.
            </Text>

            <View style={styles.settingRow}>
              <View style={styles.settingTextContainer}>
                <Text style={[styles.settingLabel, { color: theme.colors.text }]}>Always-On Background Companion</Text>
                <Text style={[styles.settingDesc, { color: theme.colors.textSecondary }]}>
                  Uses a quiet connectedDevice notification with Send Clipboard &amp; Stop actions (no idle CPU WakeLock).
                </Text>
              </View>
              <Switch
                testID="settings-companion-toggle"
                value={bgStatus.companionEnabled}
                onValueChange={handleToggleCompanion}
                trackColor={{ false: theme.colors.border, true: theme.colors.primary }}
                thumbColor={bgStatus.companionEnabled ? '#ffffff' : theme.colors.textMuted}
              />
            </View>

            <View style={[styles.settingRow, styles.borderTop, { borderTopColor: theme.colors.border }]}>
              <View style={styles.settingTextContainer}>
                <Text style={[styles.settingLabel, { color: theme.colors.text }]}>Battery Optimization</Text>
                <Text style={[styles.settingDesc, { color: bgStatus.batteryUnrestricted ? theme.colors.success : theme.colors.warning }]}>
                  {bgStatus.batteryUnrestricted ? 'Unrestricted — won’t kill background server' : 'Restricted — tap to fix so transfers don’t freeze'}
                </Text>
              </View>
              <TouchableOpacity
                testID="settings-battery-btn"
                style={[styles.pillBtn, { borderColor: bgStatus.batteryUnrestricted ? theme.colors.success : theme.colors.warning, backgroundColor: theme.colors.surface }]}
                onPress={() => { NativeBridge.requestIgnoreBatteryOptimizations(); }}
              >
                <Text style={[styles.pillBtnText, { color: bgStatus.batteryUnrestricted ? theme.colors.success : theme.colors.warning }]}>
                  {bgStatus.batteryUnrestricted ? 'OK' : 'Fix'}
                </Text>
              </TouchableOpacity>
            </View>

            <View style={[styles.settingRow, styles.borderTop, { borderTopColor: theme.colors.border }]}>
              <View style={styles.settingTextContainer}>
                <Text style={[styles.settingLabel, { color: theme.colors.text }]}>All Files Access (Remote Explorer)</Text>
                <Text style={[styles.settingDesc, { color: bgStatus.allFiles ? theme.colors.success : theme.colors.warning }]}>
                  {bgStatus.allFiles ? 'Granted — PC can browse phone storage' : 'Not granted — tap to allow PC file access'}
                </Text>
              </View>
              <TouchableOpacity
                testID="settings-allfiles-btn"
                style={[styles.pillBtn, { borderColor: bgStatus.allFiles ? theme.colors.success : theme.colors.borderHighlight, backgroundColor: theme.colors.surface }]}
                onPress={() => { NativeBridge.requestAllFilesAccess(); }}
              >
                <Text style={[styles.pillBtnText, { color: bgStatus.allFiles ? theme.colors.success : theme.colors.primary }]}>
                  {bgStatus.allFiles ? 'Granted' : 'Enable'}
                </Text>
              </TouchableOpacity>
            </View>

            <View style={[styles.settingRow, styles.borderTop, { borderTopColor: theme.colors.border }]}>
              <View style={styles.settingTextContainer}>
                <Text style={[styles.settingLabel, { color: theme.colors.text }]}>Instant Clipboard Triggers (Play Protect Safe)</Text>
                <Text style={[styles.settingDesc, { color: theme.colors.textSecondary }]}>
                  Use the Send Clipboard notification button, Quick Settings tile, Share/Text menu, or long-press the Dynamic Bar. Passwords/OTPs are always blocked.
                </Text>
              </View>
            </View>

            <View style={[styles.settingRow, styles.borderTop, { borderTopColor: theme.colors.border }]}>
              <View style={styles.settingTextContainer}>
                <Text style={[styles.settingLabel, { color: theme.colors.text }]}>OEM Autostart / Background Lock</Text>
                <Text style={[styles.settingDesc, { color: theme.colors.textSecondary }]}>
                  Opens Xiaomi, Samsung, OnePlus, Oppo, or Vivo autostart settings if available.
                </Text>
              </View>
              <TouchableOpacity
                testID="settings-oem-autostart-btn"
                style={[styles.pillBtn, { borderColor: theme.colors.borderHighlight, backgroundColor: theme.colors.surface }]}
                onPress={() => { NativeBridge.openOemAutostartSettings(); }}
              >
                <Text style={[styles.pillBtnText, { color: theme.colors.primary }]}>Open</Text>
              </TouchableOpacity>
            </View>
          </GlassCard>

          {/* Collapsible Advanced Diagnostics Card */}
          <GlassCard style={styles.card}>
            <TouchableOpacity
              style={[styles.settingRow, { paddingVertical: 8, marginBottom: 4 }]}
              onPress={() => navigation.navigate('Permissions')}
              activeOpacity={0.7}
            >
              <View style={styles.settingTextContainer}>
                <Text style={[styles.settingLabel, { color: theme.colors.text }]}>Permissions & First-Time Setup</Text>
                <Text style={[styles.settingDesc, { color: theme.colors.textSecondary }]}>
                  Review Live Alerts, Dynamic Bar overlay, background battery, and file access.
                </Text>
              </View>
              <Icon name="chevron-right" size={15} color={theme.colors.primary} strokeWidth={2.4} />
            </TouchableOpacity>
          </GlassCard>

          <GlassCard style={styles.card}>
            <TouchableOpacity
              style={styles.diagnosticsHeader}
              onPress={() => setShowDiagnostics((prev) => !prev)}
              activeOpacity={0.7}
            >
              <View style={styles.diagnosticsHeaderLeft}>
                <Text style={[styles.sectionTitle, { color: theme.colors.primary, marginBottom: 0 }]}>
                  Advanced & Diagnostics
                </Text>
                <Text style={[styles.diagnosticsSub, { color: theme.colors.textSecondary }]}>
                  Hardware ports, device IDs, and engine details
                </Text>
              </View>
              <Icon
                name="chevron-right"
                size={15}
                color={theme.colors.primary}
                strokeWidth={2.4}
                style={{ transform: [{ rotate: showDiagnostics ? '270deg' : '90deg' }] }}
              />
            </TouchableOpacity>

            {showDiagnostics ? (
              <View style={styles.diagnosticsBody}>
                <View style={styles.infoRow}>
                  <Text style={[styles.infoKey, { color: theme.colors.textSecondary }]}>Device Name</Text>
                  <Text style={[styles.infoVal, { color: theme.colors.text }]}>{selfDevice.displayName}</Text>
                </View>
                <View style={styles.infoRow}>
                  <Text style={[styles.infoKey, { color: theme.colors.textSecondary }]}>Device ID</Text>
                  <Text style={[styles.infoVal, { color: theme.colors.text }]}>{selfDevice.deviceId}</Text>
                </View>
                <View style={styles.infoRow}>
                  <Text style={[styles.infoKey, { color: theme.colors.textSecondary }]}>Direct TLS Port</Text>
                  <Text style={[styles.infoVal, { color: theme.colors.text }]}>{selfDevice.port}</Text>
                </View>
                <View style={styles.infoRow}>
                  <Text style={[styles.infoKey, { color: theme.colors.textSecondary }]}>LocalSend Interop Port</Text>
                  <Text style={[styles.infoVal, { color: theme.colors.text }]}>53317</Text>
                </View>
                <View style={styles.infoRow}>
                  <Text style={[styles.infoKey, { color: theme.colors.textSecondary }]}>Engine Version</Text>
                  <Text style={[styles.infoVal, { color: theme.colors.primary }]}>v1.2.84</Text>
                </View>
                <View style={[styles.settingRow, styles.borderTop, { borderTopColor: theme.colors.border }]}>
                  <View style={styles.settingTextContainer}>
                    <Text style={[styles.settingLabel, { color: theme.colors.text }]}>Diagnostic Telemetry HUD</Text>
                    <Text style={[styles.settingDesc, { color: theme.colors.textSecondary }]}>
                      Show discovery method, 5GHz band, PHY speed, bound interface, and retry offsets on the Transfers screen.
                    </Text>
                  </View>
                  <Switch
                    testID="settings-telemetry-hud-toggle"
                    value={!!telemetryHudEnabled}
                    onValueChange={toggleTelemetryHud}
                    trackColor={{ false: theme.colors.border, true: theme.colors.primary }}
                    thumbColor={telemetryHudEnabled ? '#ffffff' : theme.colors.textMuted}
                  />
                </View>
              </View>
            ) : null}
          </GlassCard>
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
    padding: 16,
    paddingBottom: 32,
    flexGrow: 1
  },
  editorialHeader: {
    marginBottom: 16,
    paddingTop: 4
  },
  editorialTitle: {
    fontSize: 26,
    fontWeight: '700',
    letterSpacing: -0.5
  },
  editorialSubtitle: {
    fontSize: 13,
    marginTop: 2
  },
  card: {
    marginBottom: 16
  },
  sectionTitle: {
    fontSize: 14,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.4,
    marginBottom: 4
  },
  sectionSubtitle: {
    fontSize: 12,
    marginBottom: 14,
    lineHeight: 16
  },
  themeGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between'
  },
  themeCard: {
    width: '48%',
    padding: 12,
    borderRadius: 16,
    borderCurve: 'continuous',
    marginBottom: 12,
    justifyContent: 'space-between'
  },
  themeCardTop: {
    marginBottom: 10
  },
  themeNameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 4,
    gap: 4
  },
  themeCardName: {
    fontSize: 13,
    fontWeight: '700',
    flex: 1
  },
  selectedPill: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 8,
    borderCurve: 'continuous',
    gap: 3,
    flexShrink: 0
  },
  selectedPillText: {
    fontSize: 9,
    fontWeight: '700'
  },
  themeCardDesc: {
    fontSize: 11,
    lineHeight: 14
  },
  swatchRow: {
    flexDirection: 'row',
    gap: 5
  },
  swatchDot: {
    width: 14,
    height: 14,
    borderRadius: 7,
    borderWidth: 1
  },
  settingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 10
  },
  borderTop: {
    borderTopWidth: 1,
    marginTop: 4
  },
  settingTextContainer: {
    flex: 1,
    marginRight: 16
  },
  nameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10
  },
  nameInput: {
    flex: 1,
    height: 42,
    borderWidth: 1,
    borderRadius: 12,
    borderCurve: 'continuous',
    paddingHorizontal: 12,
    fontSize: 14,
    fontWeight: '600'
  },
  saveNameBtn: {
    height: 42,
    paddingHorizontal: 16,
    borderRadius: 12,
    borderCurve: 'continuous',
    alignItems: 'center',
    justifyContent: 'center'
  },
  saveNameBtnText: {
    color: '#ffffff',
    fontSize: 13,
    fontWeight: '700'
  },
  settingLabel: {
    fontSize: 14,
    fontWeight: '700'
  },
  settingDesc: {
    fontSize: 12,
    marginTop: 2,
    lineHeight: 16
  },
  pillBtn: {
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 12,
    borderCurve: 'continuous'
  },
  pillBtnText: {
    fontSize: 12,
    fontWeight: '700',
    fontVariant: ['tabular-nums']
  },
  modeRow: {
    flexDirection: 'row',
    gap: 8,
    marginBottom: 8
  },
  modePill: {
    flex: 1,
    paddingVertical: 8,
    paddingHorizontal: 8,
    borderRadius: 12,
    borderCurve: 'continuous',
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center'
  },
  modePillText: {
    fontSize: 12,
    fontWeight: '700'
  },
  diagnosticsHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between'
  },
  diagnosticsHeaderLeft: {
    flex: 1
  },
  diagnosticsSub: {
    fontSize: 12,
    marginTop: 2
  },
  diagnosticsBody: {
    marginTop: 14,
    paddingTop: 10,
    borderTopWidth: 1,
    borderTopColor: 'rgba(255, 255, 255, 0.08)'
  },
  infoRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: 'rgba(255, 255, 255, 0.06)'
  },
  infoKey: {
    fontSize: 13
  },
  infoVal: {
    fontSize: 13,
    fontWeight: '700',
    fontVariant: ['tabular-nums']
  }
});
