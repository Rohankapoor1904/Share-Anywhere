import React from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { useTheme } from '../theme';
import { formatBytes } from '../utils/byteFormat';

/**
 * Lightweight toggleable diagnostic telemetry HUD displaying real transport,
 * band, PHY link speed, bound interface, throughput, and retry/resume diagnostics.
 * @param {object} props
 * @param {object} props.telemetry
 * @param {object} [props.liveUpdateDiagnostics]
 * @param {() => void} [props.onRefresh]
 */
export default function TelemetryHud({ telemetry, liveUpdateDiagnostics, onRefresh }) {
  const { theme } = useTheme();
  const data = telemetry || {};
  const live = liveUpdateDiagnostics || {};

  const realtimeMBps = data.realtimeBps > 0 ? (data.realtimeBps / (1024 * 1024)).toFixed(2) : '0.00';
  const avgMBps = data.avgBps > 0 ? (data.avgBps / (1024 * 1024)).toFixed(2) : '0.00';
  const linkSpeedText = data.linkSpeedMbps > 0 ? `${data.linkSpeedMbps} Mbps` : 'N/A';
  const freqText = data.frequencyMhz > 0 ? ` (${data.frequencyMhz} MHz)` : '';
  const transportBand = `${data.transportLabel || 'LAN'} · ${data.band || 'Unknown'}${freqText}`;
  const streamsText = data.streamCount > 1 ? `${data.streamCount} parallel TCP` : '1 TCP stream';

  const rows = [
    { label: 'Discovery Method', value: data.discoveryMethod || 'none' },
    { label: 'Transport & Band', value: transportBand },
    { label: 'PHY Link Speed', value: linkSpeedText },
    { label: 'Throughput (Live / Avg)', value: `${realtimeMBps} / ${avgMBps} MB/s` },
    { label: 'Bound Network Iface', value: data.boundInterface || 'default' },
    { label: 'Streams', value: streamsText },
    {
      label: 'Retries / Resume',
      value: `${data.retryCount || 0} retry · ${formatBytes(data.resumeOffset || 0)}`
    },
    {
      label: 'Notification State',
      value: data.notificationStatus || 'Idle'
    },
    {
      label: 'Island Mode / SDK',
      value: `${live.activeMode || 'NOTIFICATION_ONLY'} (API ${live.sdkInt || '?'})`
    },
    {
      label: 'OS Promo (Perm / Char / Live)',
      value: `${live.canPostPromotedNotifications ? 'Y' : 'N'} / ${live.hasPromotableCharacteristics ? 'Y' : 'N'} / ${live.isActuallyPromoted ? 'Y' : 'N'}`
    },
    {
      label: 'Overlay Permission',
      value: live.canDrawOverlays ? 'Granted' : 'Missing'
    }
  ];

  return (
    <View
      testID="telemetry-hud"
      style={[
        styles.container,
        {
          backgroundColor: theme.colors.cardSolid,
          borderColor: theme.colors.borderHighlight
        }
      ]}
    >
      <View style={styles.header}>
        <Text style={[styles.title, { color: theme.colors.primary }]}>
          TRANSFER TELEMETRY HUD
        </Text>
        {onRefresh ? (
          <TouchableOpacity onPress={onRefresh} style={[styles.refreshBtn, { borderColor: theme.colors.border }]}>
            <Text style={[styles.refreshText, { color: theme.colors.textSecondary }]}>Refresh</Text>
          </TouchableOpacity>
        ) : null}
      </View>

      {rows.map((row) => (
        <View key={row.label} style={[styles.row, { borderBottomColor: theme.colors.border }]}>
          <Text style={[styles.key, { color: theme.colors.textMuted }]}>{row.label}</Text>
          <Text style={[styles.val, { color: theme.colors.text }]} numberOfLines={1}>
            {row.value}
          </Text>
        </View>
      ))}

      {data.disconnectReason ? (
        <View style={[styles.reasonBox, { backgroundColor: theme.colors.dangerGlow }]}>
          <Text style={[styles.reasonLabel, { color: theme.colors.danger }]}>Last Disconnect / Retry Reason</Text>
          <Text style={[styles.reasonText, { color: theme.colors.text }]} numberOfLines={2}>
            {data.disconnectReason}
          </Text>
        </View>
      ) : null}

      {live.lastError ? (
        <View style={[styles.reasonBox, { backgroundColor: theme.colors.dangerGlow }]}>
          <Text style={[styles.reasonLabel, { color: theme.colors.danger }]}>Last Notification / Overlay Error</Text>
          <Text style={[styles.reasonText, { color: theme.colors.text }]} numberOfLines={2}>
            {live.lastError}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    borderWidth: 1,
    borderRadius: 14,
    borderCurve: 'continuous',
    padding: 12,
    marginBottom: 12
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 8
  },
  title: {
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.6
  },
  refreshBtn: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderWidth: 1,
    borderRadius: 8,
    borderCurve: 'continuous'
  },
  refreshText: {
    fontSize: 11,
    fontWeight: '600'
  },
  row: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 4,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 8
  },
  key: {
    fontSize: 11.5,
    fontWeight: '500'
  },
  val: {
    fontSize: 11.5,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
    flexShrink: 1,
    textAlign: 'right'
  },
  reasonBox: {
    marginTop: 8,
    padding: 8,
    borderRadius: 8,
    borderCurve: 'continuous'
  },
  reasonLabel: {
    fontSize: 10.5,
    fontWeight: '700',
    marginBottom: 2
  },
  reasonText: {
    fontSize: 11,
    fontVariant: ['tabular-nums']
  }
});
