import React, { useEffect, useState } from 'react';
import {
  View,
  Text,
  Modal,
  Image,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
  StyleSheet
} from 'react-native';
import Icon from './Icon';
import { fileTypeIcon } from './iconPaths';
import { formatBytes } from '../utils/byteFormat';
import { NativeBridge } from '../native/NativeBridge';
import { useTheme } from '../theme';

const THUMB_MEMO = new Map();

function formatDuration(ms) {
  const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function safeFileUri(rawPath) {
  if (!rawPath) return '';
  if (rawPath.startsWith('content://')) return rawPath;
  const cleaned = rawPath.startsWith('file://') ? rawPath : `file://${rawPath}`;
  try {
    return encodeURI(decodeURI(cleaned));
  } catch (_) {
    return cleaned;
  }
}

export function isPreviewableThumbFile(name) {
  return /\.(jpe?g|png|gif|webp|bmp|heic|heif|mp4|mkv|mov|webm|3gp|avi|m4v|pdf|apk|mp3|m4a|flac|ogg|opus)$/i.test(
    String(name || '')
  );
}

/**
 * Lightweight list thumbnail backed by StorageModule.getFilePreview().
 * Supports photos, video frames, PDF page 1, APK icons, and audio album art.
 */
export function FileThumbnail({ filePath, fileName, size = 36, borderRadius = 10 }) {
  const { theme } = useTheme();
  const cacheKey = filePath ? `${filePath}@160` : '';
  const [thumbUri, setThumbUri] = useState(() => (cacheKey ? THUMB_MEMO.get(cacheKey) || '' : ''));
  const [imgFailed, setImgFailed] = useState(false);

  const canPreview = Boolean(filePath && isPreviewableThumbFile(fileName));

  useEffect(() => {
    setImgFailed(false);
    if (!canPreview || !cacheKey) {
      setThumbUri('');
      return undefined;
    }
    if (THUMB_MEMO.has(cacheKey)) {
      setThumbUri(THUMB_MEMO.get(cacheKey) || '');
      return undefined;
    }
    let cancelled = false;
    NativeBridge.getFilePreview(filePath, 160)
      .then((res) => {
        if (cancelled) return;
        const uri = res && res.thumbnailUri ? String(res.thumbnailUri) : '';
        THUMB_MEMO.set(cacheKey, uri);
        if (uri) setThumbUri(uri);
      })
      .catch(() => {
        if (!cancelled) THUMB_MEMO.set(cacheKey, '');
      });
    return () => {
      cancelled = true;
    };
  }, [canPreview, cacheKey, filePath]);

  const isVideo = /\.(mp4|mkv|mov|webm|3gp|avi|m4v)$/i.test(String(fileName || ''));

  if (thumbUri && !imgFailed) {
    return (
      <View style={{ width: size, height: size, borderRadius, overflow: 'hidden', backgroundColor: theme.colors.fill }}>
        <Image
          source={{ uri: safeFileUri(thumbUri) }}
          style={{ width: size, height: size }}
          resizeMode="cover"
          onError={() => setImgFailed(true)}
        />
        {isVideo ? (
          <View style={styles.thumbPlayBadge}>
            <Icon name="play" size={10} color="#ffffff" strokeWidth={2.6} />
          </View>
        ) : null}
      </View>
    );
  }

  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius,
        backgroundColor: theme.colors.primaryGlow,
        alignItems: 'center',
        justifyContent: 'center'
      }}
    >
      <Icon name={fileTypeIcon(fileName)} size={Math.round(size * 0.48)} color={theme.colors.primary} strokeWidth={2} />
    </View>
  );
}

export default function FilePreviewModal({
  item,
  onClose,
  onOpenWith,
  onOpenFolder,
  isApk
}) {
  const { theme } = useTheme();
  const [loading, setLoading] = useState(false);
  const [preview, setPreview] = useState(/** @type {any} */ (null));
  const [imageError, setImageError] = useState(false);

  const filePath = item && item.filePath ? item.filePath : '';
  const fileName = item && item.name ? item.name : '';

  useEffect(() => {
    setImageError(false);
    if (!item || !filePath) {
      setPreview(null);
      setLoading(false);
      return undefined;
    }
    let cancelled = false;
    setLoading(true);
    setPreview(null);
    NativeBridge.getFilePreview(filePath, 720)
      .then((res) => {
        if (!cancelled) setPreview(res || null);
      })
      .catch(() => {
        if (!cancelled) setPreview(null);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [item, filePath]);

  const fallbackImageUri =
    !preview && filePath && /\.(jpe?g|png|gif|webp|bmp|heic|heif)$/i.test(fileName)
      ? safeFileUri(filePath)
      : '';
  const visualUri = (preview && preview.thumbnailUri) || fallbackImageUri;
  const kind = (preview && preview.kind) || '';

  const chips = [];
  if (preview && preview.width && preview.height) {
    chips.push(`${preview.width}×${preview.height}`);
  }
  if (preview && preview.durationMs) {
    chips.push(formatDuration(preview.durationMs));
  }
  if (preview && preview.pageCount) {
    chips.push(`${preview.pageCount} page${preview.pageCount === 1 ? '' : 's'}`);
  }
  if (preview && preview.versionName) {
    chips.push(`v${preview.versionName}`);
  }
  if (preview && preview.entryCount) {
    chips.push(`${preview.entryCount} item${preview.entryCount === 1 ? '' : 's'}`);
  }
  if (item && item.size) {
    chips.push(formatBytes(item.size));
  }

  return (
    <Modal
      visible={Boolean(item)}
      transparent
      animationType="fade"
      onRequestClose={onClose}
    >
      <View style={styles.backdrop}>
        <View style={[styles.card, { backgroundColor: theme.colors.cardSolid, borderColor: theme.colors.border }]}>
          <View style={styles.header}>
            <Text style={[styles.title, { color: theme.colors.text }]} numberOfLines={1}>
              {fileName}
            </Text>
            <TouchableOpacity onPress={onClose} style={styles.closeBtn}>
              <Icon name="close" size={18} color={theme.colors.textSecondary} strokeWidth={2.4} />
            </TouchableOpacity>
          </View>

          {loading && !visualUri ? (
            <View style={[styles.placeholder, { backgroundColor: theme.colors.fill }]}>
              <ActivityIndicator color={theme.colors.primary} />
              <Text style={[styles.metaText, { color: theme.colors.textSecondary }]}>Loading preview…</Text>
            </View>
          ) : kind === 'text' && preview && typeof preview.textPreview === 'string' ? (
            <ScrollView style={[styles.textBox, { backgroundColor: theme.colors.fill, borderColor: theme.colors.border }]}>
              <Text style={[styles.textPreview, { color: theme.colors.text }]}>
                {preview.textPreview || '(Empty file)'}
              </Text>
              {preview.truncated ? (
                <Text style={[styles.truncatedNote, { color: theme.colors.textMuted }]}>
                  Showing first 8 KB — tap &quot;Open with…&quot; to view full file.
                </Text>
              ) : null}
            </ScrollView>
          ) : kind === 'archive' && preview && Array.isArray(preview.entries) ? (
            <ScrollView style={[styles.textBox, { backgroundColor: theme.colors.fill, borderColor: theme.colors.border }]}>
              {preview.entries.map((entry, idx) => (
                <Text key={`${entry}-${idx}`} style={[styles.archiveEntry, { color: theme.colors.text }]} numberOfLines={1}>
                  • {entry}
                </Text>
              ))}
              {preview.entryCount > preview.entries.length ? (
                <Text style={[styles.truncatedNote, { color: theme.colors.textMuted }]}>
                  …and {preview.entryCount - preview.entries.length} more item(s)
                </Text>
              ) : null}
            </ScrollView>
          ) : visualUri && !imageError ? (
            <View style={[styles.imageWrap, { backgroundColor: theme.colors.fill }]}>
              <Image
                source={{ uri: safeFileUri(visualUri) }}
                style={kind === 'apk' ? styles.apkIcon : styles.previewImage}
                resizeMode="contain"
                onError={() => setImageError(true)}
              />
              {kind === 'video' ? (
                <View style={styles.videoOverlay}>
                  <View style={styles.videoPlayCircle}>
                    <Icon name="play" size={22} color="#ffffff" strokeWidth={2.4} />
                  </View>
                </View>
              ) : null}
              {kind === 'apk' && preview && (preview.appLabel || preview.packageName) ? (
                <View style={styles.audioMeta}>
                  {preview.appLabel ? (
                    <Text style={[styles.audioTitle, { color: theme.colors.text }]} numberOfLines={1}>
                      {preview.appLabel}
                    </Text>
                  ) : null}
                  {preview.packageName ? (
                    <Text style={[styles.audioSub, { color: theme.colors.textSecondary }]} numberOfLines={1}>
                      {preview.packageName}
                    </Text>
                  ) : null}
                </View>
              ) : null}
              {kind === 'audio' && preview && (preview.title || preview.artist) ? (
                <View style={styles.audioMeta}>
                  {preview.title ? (
                    <Text style={[styles.audioTitle, { color: theme.colors.text }]} numberOfLines={1}>
                      {preview.title}
                    </Text>
                  ) : null}
                  {preview.artist || preview.album ? (
                    <Text style={[styles.audioSub, { color: theme.colors.textSecondary }]} numberOfLines={1}>
                      {[preview.artist, preview.album].filter(Boolean).join(' · ')}
                    </Text>
                  ) : null}
                </View>
              ) : null}
            </View>
          ) : item ? (
            <View style={[styles.placeholder, { backgroundColor: theme.colors.fill }]}>
              <Icon name={fileTypeIcon(fileName)} size={42} color={theme.colors.primary} strokeWidth={1.8} />
              {kind === 'audio' && preview && (preview.title || preview.artist) ? (
                <Text style={[styles.audioTitle, { color: theme.colors.text }]} numberOfLines={1}>
                  {preview.title || fileName}
                </Text>
              ) : null}
              {kind === 'audio' && preview && preview.artist ? (
                <Text style={[styles.audioSub, { color: theme.colors.textSecondary }]} numberOfLines={1}>
                  {preview.artist}
                </Text>
              ) : null}
              {filePath ? (
                <Text style={[styles.pathText, { color: theme.colors.textMuted }]} numberOfLines={2}>
                  {filePath}
                </Text>
              ) : null}
            </View>
          ) : null}

          {chips.length > 0 ? (
            <View style={styles.chipRow}>
              {chips.map((c) => (
                <View key={c} style={[styles.chip, { backgroundColor: theme.colors.fill }]}>
                  <Text style={[styles.chipText, { color: theme.colors.textSecondary }]}>{c}</Text>
                </View>
              ))}
            </View>
          ) : null}

          {item ? (
            <View style={styles.actions}>
              {isApk ? (
                <>
                  <TouchableOpacity
                    style={[styles.actionBtn, { backgroundColor: theme.colors.primary }]}
                    onPress={() => onOpenFolder(item)}
                  >
                    <Icon name="folder" size={15} color={theme.colors.onPrimary} strokeWidth={2.2} />
                    <Text style={[styles.actionText, { color: theme.colors.onPrimary }]}>Open folder</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={[styles.actionBtn, { backgroundColor: theme.colors.fill }]}
                    onPress={() => onOpenWith(item)}
                  >
                    <Icon name="download" size={15} color={theme.colors.text} strokeWidth={2.2} />
                    <Text style={[styles.actionText, { color: theme.colors.text }]}>Install / Open</Text>
                  </TouchableOpacity>
                </>
              ) : (
                <>
                  <TouchableOpacity
                    style={[styles.actionBtn, { backgroundColor: theme.colors.primary }]}
                    onPress={() => onOpenWith(item)}
                  >
                    <Icon name="eye" size={15} color={theme.colors.onPrimary} strokeWidth={2.2} />
                    <Text style={[styles.actionText, { color: theme.colors.onPrimary }]}>Open with…</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={[styles.actionBtn, { backgroundColor: theme.colors.fill }]}
                    onPress={() => onOpenFolder(item)}
                  >
                    <Icon name="folder" size={15} color={theme.colors.text} strokeWidth={2.2} />
                    <Text style={[styles.actionText, { color: theme.colors.text }]}>Open folder</Text>
                  </TouchableOpacity>
                </>
              )}
            </View>
          ) : null}
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.72)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20
  },
  card: {
    width: '100%',
    maxWidth: 420,
    borderRadius: 20,
    borderCurve: 'continuous',
    borderWidth: 1,
    padding: 16
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 12
  },
  title: {
    flex: 1,
    fontSize: 15,
    fontWeight: '700',
    marginRight: 10
  },
  closeBtn: {
    padding: 4
  },
  imageWrap: {
    width: '100%',
    borderRadius: 12,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center'
  },
  previewImage: {
    width: '100%',
    height: 280
  },
  apkIcon: {
    width: 88,
    height: 88,
    marginTop: 20,
    marginBottom: 8
  },
  videoOverlay: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: 0,
    right: 0,
    alignItems: 'center',
    justifyContent: 'center'
  },
  videoPlayCircle: {
    width: 52,
    height: 52,
    borderRadius: 26,
    backgroundColor: 'rgba(0,0,0,0.55)',
    alignItems: 'center',
    justifyContent: 'center'
  },
  audioMeta: {
    paddingHorizontal: 14,
    paddingBottom: 14,
    paddingTop: 6,
    alignItems: 'center'
  },
  audioTitle: {
    fontSize: 14,
    fontWeight: '700'
  },
  audioSub: {
    fontSize: 12,
    marginTop: 2
  },
  textBox: {
    width: '100%',
    maxHeight: 280,
    borderRadius: 12,
    borderWidth: 1,
    padding: 12
  },
  textPreview: {
    fontSize: 12,
    lineHeight: 17,
    fontFamily: 'monospace'
  },
  archiveEntry: {
    fontSize: 12,
    lineHeight: 19,
    fontFamily: 'monospace'
  },
  truncatedNote: {
    fontSize: 11,
    marginTop: 10,
    fontStyle: 'italic'
  },
  placeholder: {
    width: '100%',
    paddingVertical: 28,
    paddingHorizontal: 16,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8
  },
  metaText: {
    fontSize: 13,
    fontWeight: '600'
  },
  pathText: {
    fontSize: 11,
    textAlign: 'center'
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    marginTop: 10
  },
  chip: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 8
  },
  chipText: {
    fontSize: 11,
    fontWeight: '600',
    fontVariant: ['tabular-nums']
  },
  actions: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 14
  },
  actionBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 11,
    borderRadius: 12,
    gap: 6
  },
  actionText: {
    fontSize: 13,
    fontWeight: '700'
  },
  thumbPlayBadge: {
    position: 'absolute',
    right: 2,
    bottom: 2,
    width: 16,
    height: 16,
    borderRadius: 8,
    backgroundColor: 'rgba(0,0,0,0.6)',
    alignItems: 'center',
    justifyContent: 'center'
  }
});
