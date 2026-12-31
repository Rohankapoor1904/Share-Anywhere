import React from 'react';
import { View, Text, TouchableOpacity, StyleSheet, Alert } from 'react-native';
import GlassCard from './GlassCard';
import Icon from './Icon';
import { FileThumbnail } from './FilePreviewModal';
import { fileTypeIcon } from './iconPaths';
import { formatBytes, formatSpeed, formatEta } from '../utils/byteFormat';
import { NativeBridge } from '../native/NativeBridge';
import { useTheme } from '../theme';

/** @param {number} percent */
function clampPercent(percent) {
  return Math.min(100, Math.max(0, percent));
}

/**
 * Renders an active or finished file transfer tile with smooth progress,
 * live speed, ETA and verification status.
 * @param {object} props
 * @param {object} props.transfer
 * @param {string} props.transfer.sessionId
 * @param {string} [props.transfer.fileName]
 * @param {number} [props.transfer.totalBytes]
 * @param {number} [props.transfer.transferredBytes]
 * @param {number} [props.transfer.speed] - Bytes per second.
 * @param {string} [props.transfer.status] - 'queued' | 'in_progress' | 'completed' | 'failed' | 'cancelled'
 * @param {'send' | 'receive'} [props.transfer.direction]
 * @param {string} [props.transfer.filePath]
 * @param {string} [props.transfer.savedPath]
 * @param {string} [props.transfer.path]
 * @param {{ path?: string }} [props.transfer.file]
 * @param {string} [props.transfer.errorMessage]
 * @param {(sessionId: string) => void} [props.onCancel]
 * @param {(sessionId: string) => void} [props.onRetry]
 * @param {(transfer: object, options?: { previewOnly?: boolean }) => void} [props.onOpen]
 */
function TransferTile({ transfer, onCancel, onRetry, onOpen }) {
  const { theme } = useTheme();

  const {
    sessionId,
    fileName = 'Unnamed Transfer',
    totalBytes = 0,
    transferredBytes = 0,
    speed = 0,
    status = 'queued',
    direction = 'send',
    errorMessage
  } = transfer;

  const percent = totalBytes > 0
    ? clampPercent(Math.round((transferredBytes / totalBytes) * 100))
    : 0;

  const remainingBytes = Math.max(0, totalBytes - transferredBytes);
  const eta = status === 'in_progress' ? formatEta(remainingBytes, speed) : '--';

  const iconName = fileTypeIcon(fileName);
  const localPath = transfer.filePath || transfer.savedPath || transfer.path || (transfer.file && transfer.file.path) || '';

  const handleOpenFallback = async () => {
    if (!localPath) {
      Alert.alert('Unavailable', `File location for ${fileName} is not available.`);
      return;
    }
    try {
      const isApk = /\.(apk|xapk|apkm|apks)$/i.test(fileName);
      if (isApk) {
        await NativeBridge.openContainingFolder(localPath);
      } else {
        await NativeBridge.openLocalFile(localPath, '', true);
      }
    } catch (err) {
      Alert.alert('Error', err.message || 'Could not open file.');
    }
  };

  // Completed transfer: Clean, quiet 1-row history item with thumbnail preview when available
  if (status === 'completed') {
    const canOpenOrPreview = Boolean(onOpen || localPath);
    return (
      <GlassCard style={styles.completedCard}>
        <TouchableOpacity
          style={styles.completedRow}
          activeOpacity={canOpenOrPreview ? 0.7 : 1}
          disabled={!canOpenOrPreview}
          onPress={() => (onOpen ? onOpen(transfer, { previewOnly: true }) : handleOpenFallback())}
        >
          {localPath ? (
            <View style={styles.completedThumbWrap}>
              <FileThumbnail filePath={localPath} fileName={fileName} size={40} borderRadius={10} />
            </View>
          ) : (
            <View style={[styles.completedGlyph, { backgroundColor: theme.colors.fill }]}>
              <Icon name={iconName} size={18} color={theme.colors.textSecondary} strokeWidth={1.9} />
            </View>
          )}

          <View style={styles.completedInfo}>
            <Text style={[styles.fileName, { color: theme.colors.text }]} numberOfLines={1}>
              {fileName}
            </Text>
            <Text style={[styles.completedMeta, { color: theme.colors.textSecondary }]}>
              {direction === 'send' ? 'Sent' : 'Received'} · {formatBytes(totalBytes || transferredBytes)} · Verified
            </Text>
          </View>

          {direction === 'receive' ? (
            <TouchableOpacity
              style={[styles.openTileBtn, { backgroundColor: theme.colors.fill }]}
              onPress={() => (onOpen ? onOpen(transfer) : handleOpenFallback())}
              accessibilityRole="button"
              accessibilityLabel="Open received file"
            >
              <Text style={[styles.openTileBtnText, { color: theme.colors.text }]}>Open</Text>
            </TouchableOpacity>
          ) : (
            <View style={styles.completedCheck}>
              <Icon name="check" size={15} color={theme.colors.success} strokeWidth={2.4} />
            </View>
          )}
        </TouchableOpacity>
      </GlassCard>
    );
  }

  // Active or Failed Transfer
  const isFailed = status === 'failed' || status === 'cancelled';
  const statusColor = isFailed ? theme.colors.danger : theme.colors.primary;

  return (
    <GlassCard style={styles.card}>
      {/* Top row */}
      <View style={styles.topRow}>
        <View style={[styles.activeGlyph, { backgroundColor: isFailed ? theme.colors.dangerGlow : theme.colors.primaryGlow }]}>
          <Icon name={iconName} size={18} color={isFailed ? theme.colors.danger : theme.colors.primary} strokeWidth={1.9} />
        </View>

        <View style={styles.nameContainer}>
          <Text style={[styles.fileName, { color: theme.colors.text }]} numberOfLines={1}>
            {fileName}
          </Text>
          <Text style={[styles.activeSubtitle, { color: theme.colors.textSecondary }]}>
            {isFailed ? (status === 'cancelled' ? 'Cancelled' : 'Failed') : direction === 'send' ? 'Sending' : 'Receiving'} · {formatBytes(transferredBytes)} of {formatBytes(totalBytes)}
          </Text>
        </View>

        {status === 'in_progress' || status === 'queued' ? (
          <TouchableOpacity
            style={[styles.cancelBtn, { backgroundColor: theme.colors.fill }]}
            onPress={() => onCancel && onCancel(sessionId)}
            accessibilityRole="button"
            accessibilityLabel="Cancel transfer"
          >
            <Icon name="close" size={14} color={theme.colors.textSecondary} strokeWidth={2.2} />
          </TouchableOpacity>
        ) : isFailed && direction === 'send' && onRetry ? (
          <TouchableOpacity
            style={[styles.retryBtn, { backgroundColor: theme.colors.fill }]}
            onPress={() => onRetry && onRetry(sessionId)}
            accessibilityRole="button"
            accessibilityLabel="Retry transfer"
          >
            <Icon name="refresh" size={13} color={theme.colors.text} strokeWidth={2.2} />
            <Text style={[styles.retryBtnText, { color: theme.colors.text }]}>Retry</Text>
          </TouchableOpacity>
        ) : null}
      </View>

      {/* Deterministic progress bar (avoids interrupted percentage Animated.timing drops on Android) */}
      {!isFailed ? (
        <View
          accessibilityRole="progressbar"
          accessibilityValue={{ min: 0, max: 100, now: percent }}
          style={[styles.progressBarTrack, { backgroundColor: theme.colors.fillStrong }]}
        >
          <View
            style={[
              styles.progressBarFill,
              {
                backgroundColor: statusColor,
                width: `${percent}%`,
                minWidth: percent > 0 ? 8 : 0
              }
            ]}
          />
        </View>
      ) : null}

      {/* Speed & ETA for active transfers */}
      {status === 'in_progress' ? (
        <View style={styles.activeMetricsRow}>
          <Text style={[styles.activeMetricVal, { color: theme.colors.textSecondary }]}>
            {percent}% · {formatSpeed(speed)}
          </Text>
          <Text style={[styles.activeMetricVal, { color: theme.colors.textMuted }]}>
            {eta} left
          </Text>
        </View>
      ) : null}

      {errorMessage ? (
        <View style={[styles.errorBox, { backgroundColor: theme.colors.dangerGlow }]}>
          <Icon name="alert" size={13} color={theme.colors.danger} strokeWidth={2.2} />
          <Text style={[styles.errorText, { color: theme.colors.danger }]} numberOfLines={2}>
            {errorMessage}
          </Text>
        </View>
      ) : null}
    </GlassCard>
  );
}

/**
 * Skip re-rendering completed or unchanged tiles during high-frequency
 * progress ticks on sibling transfers.
 * @param {any} prev
 * @param {any} next
 */
function areTransferTilePropsEqual(prev, next) {
  if (prev.onCancel !== next.onCancel || prev.onRetry !== next.onRetry || prev.onOpen !== next.onOpen) {
    return false;
  }
  const a = prev.transfer;
  const b = next.transfer;
  if (a === b) return true;
  if (!a || !b) return false;
  const aFilePath = a.filePath || a.savedPath || a.path || (a.file && a.file.path) || '';
  const bFilePath = b.filePath || b.savedPath || b.path || (b.file && b.file.path) || '';
  return (
    a.sessionId === b.sessionId &&
    a.status === b.status &&
    a.transferredBytes === b.transferredBytes &&
    a.totalBytes === b.totalBytes &&
    a.speed === b.speed &&
    a.fileName === b.fileName &&
    a.errorMessage === b.errorMessage &&
    a.direction === b.direction &&
    aFilePath === bFilePath
  );
}

export default React.memo(TransferTile, areTransferTilePropsEqual);

const styles = StyleSheet.create({
  card: {
    marginVertical: 4
  },
  completedCard: {
    marginVertical: 4
  },
  completedRow: {
    flexDirection: 'row',
    alignItems: 'center'
  },
  completedGlyph: {
    width: 40,
    height: 40,
    borderRadius: 11,
    borderCurve: 'continuous',
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 10
  },
  completedThumbWrap: {
    marginRight: 10
  },
  completedInfo: {
    flex: 1,
    marginRight: 10
  },
  completedMeta: {
    fontSize: 12.5,
    marginTop: 2,
    fontVariant: ['tabular-nums']
  },
  completedCheck: {
    width: 28,
    height: 28,
    alignItems: 'center',
    justifyContent: 'center'
  },
  openTileBtn: {
    paddingHorizontal: 12,
    height: 30,
    justifyContent: 'center',
    borderRadius: 9,
    borderCurve: 'continuous'
  },
  openTileBtnText: {
    fontSize: 13,
    fontWeight: '600'
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'center'
  },
  activeGlyph: {
    width: 40,
    height: 40,
    borderRadius: 11,
    borderCurve: 'continuous',
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 10
  },
  nameContainer: {
    flex: 1,
    marginRight: 10
  },
  fileName: {
    fontSize: 15,
    fontWeight: '500',
    letterSpacing: -0.1
  },
  activeSubtitle: {
    fontSize: 12.5,
    marginTop: 2,
    fontVariant: ['tabular-nums']
  },
  cancelBtn: {
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: 'center',
    justifyContent: 'center'
  },
  retryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 11,
    height: 30,
    borderRadius: 9,
    borderCurve: 'continuous'
  },
  retryBtnText: {
    fontSize: 13,
    fontWeight: '600',
    marginLeft: 4
  },
  progressBarTrack: {
    width: '100%',
    height: 6,
    borderRadius: 3,
    overflow: 'hidden',
    flexDirection: 'row',
    marginTop: 10,
    marginBottom: 6
  },
  progressBarFill: {
    height: '100%',
    borderRadius: 3
  },
  activeMetricsRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: 4
  },
  activeMetricVal: {
    fontSize: 12,
    fontWeight: '500',
    fontVariant: ['tabular-nums']
  },
  errorBox: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 8,
    padding: 10,
    borderRadius: 10,
    borderCurve: 'continuous'
  },
  errorText: {
    fontSize: 12.5,
    fontWeight: '500',
    marginLeft: 6,
    flex: 1
  }
});
