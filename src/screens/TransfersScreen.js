import React, { useState, useMemo } from 'react';
import {
  View,
  Text,
  FlatList,
  TouchableOpacity,
  TextInput,
  StyleSheet,
  SafeAreaView,
  Modal,
  Image,
  Alert
} from 'react-native';
import { useLocalShare } from '../engine/providers';
import { useTheme } from '../theme';
import { NativeBridge } from '../native/NativeBridge';
import TransferTile from '../components/TransferTile';
import GlassCard from '../components/GlassCard';
import EmptyState from '../components/EmptyState';
import Icon from '../components/Icon';
import AmbientBackground from '../components/AmbientBackground';
import { fileTypeIcon } from '../components/iconPaths';
import { formatBytes, formatSpeed } from '../utils/byteFormat';
import { defaultLogger } from '../utils/logger';

const logger = defaultLogger;

export default function TransfersScreen() {
  const {
    transfers,
    receivedFiles,
    cancelTransfer,
    retryTransfer,
    clipboardHistory,
    isLiveConnected,
    connectedPeer,
    pushClipboard,
    liveClipboardEnabled,
    showToast
  } = useLocalShare();
  const { theme } = useTheme();
  const [screenTab, setScreenTab] = useState('transfers'); // 'transfers' | 'received' | 'clipboard'
  const [filter, setFilter] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [category, setCategory] = useState('all');
  const [previewItem, setPreviewItem] = useState(/** @type {any} */ (null));

  const isApkFile = (name) => /\.(apk|xapk|apkm|apks)$/i.test(String(name || ''));
  const isImageFile = (name) => /\.(jpe?g|png|gif|webp|bmp|heic|heif)$/i.test(String(name || ''));

  const resolveLocalFileInfo = (file) => {
    const name = file.name || file.fileName || 'File';
    let filePath = file.path || file.filePath || file.savedPath || (file.file && file.file.path) || '';
    if (!filePath && name && Array.isArray(receivedFiles)) {
      const match = receivedFiles.find((r) => r.name === name && r.path);
      if (match) filePath = match.path;
    }
    const size = file.size || file.totalBytes || file.transferredBytes || 0;
    return { name, filePath, size };
  };

  const filteredTransfers = useMemo(() => {
    switch (filter) {
      case 'active':
        return transfers.filter((t) => t.status === 'in_progress' || t.status === 'queued');
      case 'completed':
        return transfers.filter((t) => t.status === 'completed');
      case 'failed':
        return transfers.filter((t) => t.status === 'failed' || t.status === 'cancelled');
      case 'all':
      default:
        return transfers;
    }
  }, [transfers, filter]);

  const getFileCategory = (name) => {
    const ext = (name || '').split('.').pop()?.toLowerCase();
    switch (ext) {
      case 'jpg':
      case 'jpeg':
      case 'png':
      case 'gif':
      case 'webp':
      case 'mp4':
      case 'mkv':
      case 'mov':
      case 'mp3':
      case 'wav':
        return 'media';
      case 'zip':
      case 'rar':
      case 'tar':
      case 'gz':
      case '7z':
      case 'apk':
        return 'archive';
      case 'pdf':
      case 'txt':
      case 'doc':
      case 'docx':
      case 'json':
      case 'csv':
        return 'doc';
      default:
        return 'other';
    }
  };

  const filteredFiles = useMemo(() => {
    let result = receivedFiles;
    if (category !== 'all') {
      result = result.filter((f) => getFileCategory(f.name) === category);
    }
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      result = result.filter((f) => f.name && f.name.toLowerCase().includes(q));
    }
    return result;
  }, [receivedFiles, category, searchQuery]);

  const activeTransfers = transfers.filter((t) => t.status === 'in_progress');
  const aggregateSpeed = activeTransfers.reduce((acc, t) => acc + (t.speed || 0), 0);

  const handleOpenInApps = async (filePath, name) => {
    if (!filePath) {
      Alert.alert('File Not Found', `Location for ${name} is not available on this device.`);
      return;
    }
    try {
      await NativeBridge.openLocalFile(filePath, '', true);
    } catch (err) {
      logger.error('Failed to open file with chooser:', err);
      Alert.alert('Open Error', err.message || 'Could not open file.');
    }
  };

  const handleOpenFolder = async (filePath, name) => {
    if (!filePath) {
      Alert.alert('Folder Not Found', `Location for ${name} is not available on this device.`);
      return;
    }
    try {
      await NativeBridge.openContainingFolder(filePath);
    } catch (err) {
      logger.error('Failed to open containing folder:', err);
      Alert.alert('Folder Error', err.message || 'Could not open folder.');
    }
  };

  const handleOpenFile = async (file, opts = {}) => {
    const info = resolveLocalFileInfo(file);
    if (opts && opts.previewOnly) {
      setPreviewItem(info);
      return;
    }
    if (!info.filePath) {
      Alert.alert('File Not Found', `Could not locate ${info.name} on this device.`);
      return;
    }
    if (isApkFile(info.name)) {
      await handleOpenFolder(info.filePath, info.name);
      return;
    }
    await handleOpenInApps(info.filePath, info.name);
  };

  const handleCopyClipToPhone = async (text) => {
    try {
      await NativeBridge.setClipboardText(text);
      if (showToast) showToast('Copied to phone clipboard');
    } catch (err) {
      logger.error('Copy to clipboard failed:', err);
      Alert.alert('Clipboard Error', err.message || 'Failed to copy to clipboard.');
    }
  };

  const handlePushCurrentPhoneClip = async () => {
    try {
      const text = await NativeBridge.getClipboardText();
      if (!text) {
        Alert.alert('Empty Clipboard', 'Phone clipboard is empty.');
        return;
      }
      if (pushClipboard) {
        await pushClipboard(text);
        if (showToast) showToast('Pushed phone clipboard to PC');
      } else {
        Alert.alert('Not Connected', 'Connect to a PC first to sync clipboard.');
      }
    } catch (err) {
      logger.error('Push current clipboard failed:', err);
      Alert.alert('Clipboard Error', err.message || 'Failed to push clipboard.');
    }
  };

  const handleSendClipToPC = async (text) => {
    try {
      if (pushClipboard) {
        await pushClipboard(text);
        if (showToast) showToast('Sent clip to PC');
      } else {
        Alert.alert('Not Connected', 'Connect to a PC first to sync clipboard.');
      }
    } catch (err) {
      logger.error('Send clip failed:', err);
      Alert.alert('Clipboard Error', err.message || 'Failed to send clip.');
    }
  };

  const formatTimestamp = (ts) => {
    if (!ts) return '';
    try {
      const d = new Date(ts);
      return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    } catch (_) {
      return '';
    }
  };

  return (
    <AmbientBackground>
      <SafeAreaView style={styles.safeArea}>
        <View style={styles.container}>
          {/* Segmented Top Switcher (3 Tabs) */}
          <View style={[styles.segmentedBar, { backgroundColor: theme.colors.cardSolid, borderColor: theme.colors.border }]}>
            <TouchableOpacity
              style={[
                styles.segmentedTab,
                screenTab === 'transfers' && { backgroundColor: theme.colors.primary }
              ]}
              onPress={() => setScreenTab('transfers')}
            >
              <Icon
                name="transfers"
                size={14}
                color={screenTab === 'transfers' ? (theme.mode === 'light' ? '#ffffff' : '#000000') : theme.colors.textSecondary}
                strokeWidth={2.2}
              />
              <Text
                style={[
                  styles.segmentedTabText,
                  { color: screenTab === 'transfers' ? (theme.mode === 'light' ? '#ffffff' : '#000000') : theme.colors.textSecondary }
                ]}
              >
                Transfers ({transfers.length})
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={[
                styles.segmentedTab,
                screenTab === 'received' && { backgroundColor: theme.colors.primary }
              ]}
              onPress={() => setScreenTab('received')}
            >
              <Icon
                name="received"
                size={14}
                color={screenTab === 'received' ? (theme.mode === 'light' ? '#ffffff' : '#000000') : theme.colors.textSecondary}
                strokeWidth={2.2}
              />
              <Text
                style={[
                  styles.segmentedTabText,
                  { color: screenTab === 'received' ? (theme.mode === 'light' ? '#ffffff' : '#000000') : theme.colors.textSecondary }
                ]}
              >
                Received ({receivedFiles.length})
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={[
                styles.segmentedTab,
                screenTab === 'clipboard' && { backgroundColor: theme.colors.primary }
              ]}
              onPress={() => setScreenTab('clipboard')}
            >
              <Icon
                name="clipboard"
                size={14}
                color={screenTab === 'clipboard' ? (theme.mode === 'light' ? '#ffffff' : '#000000') : theme.colors.textSecondary}
                strokeWidth={2.2}
              />
              <Text
                style={[
                  styles.segmentedTabText,
                  { color: screenTab === 'clipboard' ? (theme.mode === 'light' ? '#ffffff' : '#000000') : theme.colors.textSecondary }
                ]}
              >
                Clipboard ({clipboardHistory.length})
              </Text>
            </TouchableOpacity>
          </View>

          {screenTab === 'transfers' ? (
            <>
              {/* Editorial Header */}
              <View style={styles.editorialHeader}>
                <Text style={[styles.editorialTitle, { color: theme.colors.text }]}>Transfers</Text>
                <Text style={[styles.editorialSubtitle, { color: theme.colors.textSecondary }]}>
                  {activeTransfers.length > 0
                    ? `${activeTransfers.length} active transfer${activeTransfers.length > 1 ? 's' : ''}`
                    : 'Activity history'}
                </Text>
              </View>

              {/* Live Bandwidth Banner when active transfers exist */}
              {activeTransfers.length > 0 ? (
                <View
                  style={[
                    styles.bandwidthBanner,
                    { backgroundColor: theme.colors.card, borderColor: theme.colors.borderHighlight }
                  ]}
                >
                  <View style={[styles.speedIconBadge, { backgroundColor: theme.colors.primaryGlow, borderColor: 'transparent' }]}>
                    <Icon name="activity" size={17} color={theme.colors.primary} strokeWidth={2.2} />
                  </View>
                  <View style={styles.speedInfo}>
                    <Text style={[styles.speedLabel, { color: theme.colors.textMuted }]}>COMBINED LAN THROUGHPUT</Text>
                    <Text style={[styles.speedVal, { color: theme.colors.primary }]}>
                      {formatSpeed(aggregateSpeed)} ({activeTransfers.length} active)
                    </Text>
                  </View>
                </View>
              ) : null}

              {/* Filter Chips Bar */}
              <View style={styles.filterBar}>
                {[
                  { id: 'all', label: `All (${transfers.length})` },
                  { id: 'active', label: `Active (${transfers.filter((t) => t.status === 'in_progress' || t.status === 'queued').length})` },
                  { id: 'completed', label: `Completed (${transfers.filter((t) => t.status === 'completed').length})` },
                  { id: 'failed', label: `Failed (${transfers.filter((t) => t.status === 'failed' || t.status === 'cancelled').length})` }
                ].map((item) => {
                  const isSelected = filter === item.id;
                  return (
                    <TouchableOpacity
                      key={item.id}
                      style={[
                        styles.filterChip,
                        {
                          backgroundColor: isSelected ? theme.colors.primary : theme.colors.cardSolid,
                          borderColor: isSelected ? theme.colors.primary : theme.colors.border
                        }
                      ]}
                      onPress={() => setFilter(item.id)}
                    >
                      <Text
                        style={[
                          styles.filterChipText,
                          { color: isSelected && theme.mode === 'light' ? '#ffffff' : isSelected ? '#000000' : theme.colors.textSecondary }
                        ]}
                      >
                        {item.label}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </View>

              <FlatList
                data={filteredTransfers}
                keyExtractor={(item) => item.sessionId}
                contentContainerStyle={styles.listContent}
                renderItem={({ item }) => (
                  <TransferTile
                    transfer={item}
                    onCancel={cancelTransfer}
                    onRetry={retryTransfer}
                    onOpen={handleOpenFile}
                  />
                )}
                ListEmptyComponent={
                  <EmptyState
                    title={filter === 'all' ? 'No Active Transfers' : `No ${filter} transfers`}
                    description="Transfers will stream here in real time with progress and speed."
                  />
                }
              />
            </>
          ) : screenTab === 'received' ? (
            <>
              {/* Editorial Header */}
              <View style={styles.editorialHeader}>
                <Text style={[styles.editorialTitle, { color: theme.colors.text }]}>Received</Text>
                <Text style={[styles.editorialSubtitle, { color: theme.colors.textSecondary }]}>
                  {receivedFiles.length} {receivedFiles.length === 1 ? 'file' : 'files'} saved to phone
                </Text>
              </View>

              {receivedFiles.length > 2 ? (
                <View style={[styles.searchBox, { backgroundColor: theme.colors.inputBg, borderColor: theme.colors.border }]}>
                  <Icon name="search" size={15} color={theme.colors.textMuted} style={styles.searchIcon} strokeWidth={2.2} />
                  <TextInput
                    style={[styles.searchInput, { color: theme.colors.text }]}
                    placeholder="Search received files..." // justified: TextInput hint
                    placeholderTextColor={theme.colors.textMuted} // justified: TextInput hint
                    value={searchQuery}
                    onChangeText={setSearchQuery}
                  />
                  {searchQuery ? (
                    <TouchableOpacity onPress={() => setSearchQuery('')}>
                      <Icon name="close" size={14} color={theme.colors.textMuted} strokeWidth={2.6} />
                    </TouchableOpacity>
                  ) : null}
                </View>
              ) : null}

              {receivedFiles.length > 0 ? (
                <View style={styles.filterBar}>
                  {[
                    { id: 'all', label: 'All Files' },
                    { id: 'media', label: 'Media' },
                    { id: 'doc', label: 'Documents' },
                    { id: 'archive', label: 'Archives' }
                  ].map((item) => {
                    const isSelected = category === item.id;
                    return (
                      <TouchableOpacity
                        key={item.id}
                        style={[
                          styles.filterChip,
                          {
                            backgroundColor: isSelected ? theme.colors.primary : theme.colors.cardSolid,
                            borderColor: isSelected ? theme.colors.primary : theme.colors.border
                          }
                        ]}
                        onPress={() => setCategory(item.id)}
                      >
                        <Text
                          style={[
                            styles.filterChipText,
                            { color: isSelected && theme.mode === 'light' ? '#ffffff' : isSelected ? '#000000' : theme.colors.textSecondary }
                          ]}
                        >
                          {item.label}
                        </Text>
                      </TouchableOpacity>
                    );
                  })}
                </View>
              ) : null}

              <FlatList
                data={filteredFiles}
                keyExtractor={(item, idx) => item.sessionId || item.path || item.id || `${item.name}-${idx}`}
                contentContainerStyle={styles.listContent}
                renderItem={({ item }) => {
                  const thumbUri = item.path && isImageFile(item.name)
                    ? (item.path.startsWith('file://') ? item.path : `file://${item.path}`)
                    : '';
                  return (
                    <GlassCard style={styles.fileCard}>
                      <TouchableOpacity
                        style={styles.fileRow}
                        activeOpacity={0.75}
                        onPress={() => handleOpenFile(item, { previewOnly: true })}
                      >
                        {thumbUri ? (
                          <Image
                            source={{ uri: thumbUri }}
                            style={[styles.fileThumb, { backgroundColor: theme.colors.fill }]}
                            resizeMode="cover"
                          />
                        ) : (
                          <View style={[styles.fileTypeBadge, { backgroundColor: theme.colors.primaryGlow, borderColor: 'transparent' }]}>
                            <Icon name={fileTypeIcon(item.name)} size={18} color={theme.colors.primary} strokeWidth={2} />
                          </View>
                        )}
                        <View style={styles.fileInfo}>
                          <Text style={[styles.fileName, { color: theme.colors.text }]} numberOfLines={1}>
                            {item.name}
                          </Text>
                          <Text style={[styles.fileMeta, { color: theme.colors.textSecondary }]}>
                            {formatBytes(item.size)} • Verified
                          </Text>
                        </View>
                        <TouchableOpacity
                          style={[styles.openBtn, { borderColor: theme.colors.borderHighlight, backgroundColor: theme.colors.cardSolid }]}
                          onPress={() => handleOpenFile(item)}
                        >
                          <Icon name={isApkFile(item.name) ? 'folder' : 'eye'} size={13} color={theme.colors.primary} strokeWidth={2.2} />
                          <Text style={[styles.openBtnText, { color: theme.colors.primary }]}>
                            {isApkFile(item.name) ? 'Folder' : 'Open'}
                          </Text>
                        </TouchableOpacity>
                      </TouchableOpacity>
                    </GlassCard>
                  );
                }}
                ListEmptyComponent={
                  <EmptyState
                    title={category === 'all' ? 'No Received Files' : `No ${category} files`}
                    description="Files accepted and saved to device will appear here."
                  />
                }
              />
            </>
          ) : (
            /* Clipboard Sync View */
            <>
              {/* Editorial Header */}
              <View style={styles.editorialHeader}>
                <Text style={[styles.editorialTitle, { color: theme.colors.text }]}>Clipboard</Text>
                <Text style={[styles.editorialSubtitle, { color: theme.colors.textSecondary }]}>
                  {isLiveConnected && connectedPeer
                    ? `Synced with ${connectedPeer.displayName} • ${liveClipboardEnabled ? 'Active' : 'Paused'}`
                    : 'Live LAN clipboard history'}
                </Text>
              </View>

              {/* Push Current Clipboard Quick Action */}
              <GlassCard style={styles.pushClipCard}>
                <View style={styles.pushClipRow}>
                  <View style={styles.pushClipInfo}>
                    <Text style={[styles.pushClipTitle, { color: theme.colors.text }]}>Push Phone Clipboard</Text>
                    <Text style={[styles.pushClipDesc, { color: theme.colors.textSecondary }]}>
                      Send current phone copied text directly to connected device.
                    </Text>
                  </View>
                  <TouchableOpacity
                    style={[styles.pushClipBtn, { backgroundColor: theme.colors.primary }]}
                    onPress={handlePushCurrentPhoneClip}
                  >
                    <Icon name="upload" size={14} color={theme.mode === 'light' ? '#ffffff' : '#000000'} strokeWidth={2.4} />
                    <Text style={[styles.pushClipBtnText, { color: theme.mode === 'light' ? '#ffffff' : '#000000' }]}>
                      Push Now
                    </Text>
                  </TouchableOpacity>
                </View>
              </GlassCard>

              {/* Clipboard History Feed */}
              <FlatList
                data={clipboardHistory}
                keyExtractor={(item, index) => `${item.hash || ''}-${item.timestamp || index}`}
                contentContainerStyle={styles.listContent}
                renderItem={({ item }) => (
                  <GlassCard style={styles.clipItemCard}>
                    <View style={styles.clipItemHeader}>
                      <View style={[styles.clipOriginPill, { backgroundColor: theme.colors.primaryGlow, borderColor: 'transparent' }]}>
                        <Icon name="clipboard" size={11} color={theme.colors.primary} strokeWidth={2.4} />
                        <Text style={[styles.clipOriginText, { color: theme.colors.primary }]}>
                          {item.sender || 'LocalShare'}
                        </Text>
                      </View>
                      <Text style={[styles.clipItemTime, { color: theme.colors.textMuted }]}>
                        {formatTimestamp(item.timestamp)}
                      </Text>
                    </View>

                    <Text style={[styles.clipItemText, { color: theme.colors.text }]} numberOfLines={4}>
                      {item.text}
                    </Text>

                    <View style={styles.clipItemActions}>
                      <TouchableOpacity
                        style={[styles.clipActionBtn, { borderColor: theme.colors.border, backgroundColor: theme.colors.cardSolid }]}
                        onPress={() => handleCopyClipToPhone(item.text)}
                      >
                        <Icon name="copy" size={12} color={theme.colors.primary} strokeWidth={2.2} />
                        <Text style={[styles.clipActionBtnText, { color: theme.colors.primary }]}>Copy to Phone</Text>
                      </TouchableOpacity>

                      {isLiveConnected ? (
                        <TouchableOpacity
                          style={[styles.clipActionBtn, { borderColor: theme.colors.border, backgroundColor: theme.colors.cardSolid }]}
                          onPress={() => handleSendClipToPC(item.text)}
                        >
                          <Icon name="upload" size={12} color={theme.colors.textSecondary} strokeWidth={2.2} />
                          <Text style={[styles.clipActionBtnText, { color: theme.colors.textSecondary }]}>Send to PC</Text>
                        </TouchableOpacity>
                      ) : null}
                    </View>
                  </GlassCard>
                )}
                ListEmptyComponent={
                  <EmptyState
                    title="No Clipboard History"
                    description="Text copied on connected devices will sync and appear here automatically."
                  />
                }
              />
            </>
          )}
        </View>

        {/* Activity / Received File Preview Modal */}
        <Modal
          visible={Boolean(previewItem)}
          transparent
          animationType="fade"
          onRequestClose={() => setPreviewItem(null)}
        >
          <View style={styles.previewBackdrop}>
            <View style={[styles.previewCard, { backgroundColor: theme.colors.cardSolid, borderColor: theme.colors.border }]}>
              <View style={styles.previewHeader}>
                <Text style={[styles.previewTitle, { color: theme.colors.text }]} numberOfLines={1}>
                  {previewItem ? previewItem.name : ''}
                </Text>
                <TouchableOpacity onPress={() => setPreviewItem(null)} style={styles.previewCloseBtn}>
                  <Icon name="close" size={18} color={theme.colors.textSecondary} strokeWidth={2.4} />
                </TouchableOpacity>
              </View>

              {previewItem && previewItem.filePath && isImageFile(previewItem.name) ? (
                <Image
                  source={{ uri: previewItem.filePath.startsWith('file://') ? previewItem.filePath : `file://${previewItem.filePath}` }}
                  style={[styles.previewImage, { backgroundColor: theme.colors.fill }]}
                  resizeMode="contain"
                />
              ) : previewItem ? (
                <View style={[styles.previewPlaceholder, { backgroundColor: theme.colors.fill }]}>
                  <Icon name={fileTypeIcon(previewItem.name)} size={42} color={theme.colors.primary} strokeWidth={1.8} />
                  <Text style={[styles.previewMetaText, { color: theme.colors.textSecondary }]}>
                    {formatBytes(previewItem.size)}
                  </Text>
                  {previewItem.filePath ? (
                    <Text style={[styles.previewPathText, { color: theme.colors.textMuted }]} numberOfLines={2}>
                      {previewItem.filePath}
                    </Text>
                  ) : null}
                </View>
              ) : null}

              {previewItem ? (
                <View style={styles.previewActions}>
                  {isApkFile(previewItem.name) ? (
                    <>
                      <TouchableOpacity
                        style={[styles.previewActionBtn, { backgroundColor: theme.colors.primary }]}
                        onPress={() => {
                          const target = previewItem;
                          setPreviewItem(null);
                          handleOpenFolder(target.filePath, target.name);
                        }}
                      >
                        <Icon name="folder" size={15} color={theme.colors.onPrimary} strokeWidth={2.2} />
                        <Text style={[styles.previewActionText, { color: theme.colors.onPrimary }]}>Open folder</Text>
                      </TouchableOpacity>
                      <TouchableOpacity
                        style={[styles.previewActionBtn, { backgroundColor: theme.colors.fill }]}
                        onPress={() => {
                          const target = previewItem;
                          setPreviewItem(null);
                          handleOpenInApps(target.filePath, target.name);
                        }}
                      >
                        <Icon name="download" size={15} color={theme.colors.text} strokeWidth={2.2} />
                        <Text style={[styles.previewActionText, { color: theme.colors.text }]}>Install / Open with</Text>
                      </TouchableOpacity>
                    </>
                  ) : (
                    <>
                      <TouchableOpacity
                        style={[styles.previewActionBtn, { backgroundColor: theme.colors.primary }]}
                        onPress={() => {
                          const target = previewItem;
                          setPreviewItem(null);
                          handleOpenInApps(target.filePath, target.name);
                        }}
                      >
                        <Icon name="eye" size={15} color={theme.colors.onPrimary} strokeWidth={2.2} />
                        <Text style={[styles.previewActionText, { color: theme.colors.onPrimary }]}>Open with…</Text>
                      </TouchableOpacity>
                      <TouchableOpacity
                        style={[styles.previewActionBtn, { backgroundColor: theme.colors.fill }]}
                        onPress={() => {
                          const target = previewItem;
                          setPreviewItem(null);
                          handleOpenFolder(target.filePath, target.name);
                        }}
                      >
                        <Icon name="folder" size={15} color={theme.colors.text} strokeWidth={2.2} />
                        <Text style={[styles.previewActionText, { color: theme.colors.text }]}>Open folder</Text>
                      </TouchableOpacity>
                    </>
                  )}
                </View>
              ) : null}
            </View>
          </View>
        </Modal>
      </SafeAreaView>
    </AmbientBackground>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1
  },
  container: {
    padding: 14,
    flex: 1
  },
  editorialHeader: {
    marginBottom: 12,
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
  segmentedBar: {
    flexDirection: 'row',
    borderRadius: 14,
    borderCurve: 'continuous',
    borderWidth: 1,
    padding: 3,
    marginBottom: 12
  },
  segmentedTab: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 7,
    borderRadius: 11,
    borderCurve: 'continuous',
    gap: 6
  },
  segmentedTabText: {
    fontSize: 12,
    fontWeight: '700',
    fontVariant: ['tabular-nums']
  },
  bandwidthBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    borderRadius: 14,
    borderCurve: 'continuous',
    padding: 10,
    marginBottom: 12
  },
  speedIconBadge: {
    width: 32,
    height: 32,
    borderRadius: 8,
    borderCurve: 'continuous',
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 10
  },
  speedInfo: {
    flex: 1
  },
  speedLabel: {
    fontSize: 9,
    fontWeight: '700',
    letterSpacing: 0.4
  },
  speedVal: {
    fontSize: 14,
    fontWeight: '700',
    marginTop: 1,
    fontVariant: ['tabular-nums']
  },
  filterBar: {
    flexDirection: 'row',
    marginBottom: 10,
    gap: 6
  },
  filterChip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 20,
    borderCurve: 'continuous',
    borderWidth: 1
  },
  filterChipText: {
    fontSize: 11,
    fontWeight: '700',
    fontVariant: ['tabular-nums']
  },
  listContent: {
    flexGrow: 1,
    paddingBottom: 32
  },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    borderRadius: 12,
    borderCurve: 'continuous',
    paddingHorizontal: 12,
    height: 40,
    marginBottom: 10
  },
  searchIcon: {
    marginRight: 8
  },
  searchInput: {
    flex: 1,
    fontSize: 13,
    padding: 0
  },
  fileCard: {
    marginBottom: 6,
    padding: 10,
    borderRadius: 14,
    borderCurve: 'continuous'
  },
  fileRow: {
    flexDirection: 'row',
    alignItems: 'center'
  },
  fileTypeBadge: {
    width: 36,
    height: 36,
    borderRadius: 10,
    borderCurve: 'continuous',
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 10
  },
  fileThumb: {
    width: 36,
    height: 36,
    borderRadius: 10,
    borderCurve: 'continuous',
    marginRight: 10
  },
  fileInfo: {
    flex: 1
  },
  fileName: {
    fontSize: 14,
    fontWeight: '700',
    marginBottom: 2
  },
  fileMeta: {
    fontSize: 11,
    fontVariant: ['tabular-nums']
  },
  openBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 10,
    borderCurve: 'continuous',
    borderWidth: 1,
    marginLeft: 8,
    gap: 4
  },
  openBtnText: {
    fontSize: 12,
    fontWeight: '700'
  },
  pushClipCard: {
    marginBottom: 10,
    padding: 12,
    borderRadius: 14,
    borderCurve: 'continuous'
  },
  pushClipRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between'
  },
  pushClipInfo: {
    flex: 1,
    marginRight: 12
  },
  pushClipTitle: {
    fontSize: 13,
    fontWeight: '700'
  },
  pushClipDesc: {
    fontSize: 11,
    marginTop: 2
  },
  pushClipBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    borderCurve: 'continuous',
    gap: 6
  },
  pushClipBtnText: {
    fontSize: 12,
    fontWeight: '700'
  },
  clipItemCard: {
    marginBottom: 8,
    padding: 12,
    borderRadius: 14,
    borderCurve: 'continuous'
  },
  clipItemHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 8
  },
  clipOriginPill: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 6,
    borderCurve: 'continuous',
    borderWidth: 1,
    gap: 4
  },
  clipOriginText: {
    fontSize: 10,
    fontWeight: '700'
  },
  clipItemTime: {
    fontSize: 10,
    fontVariant: ['tabular-nums']
  },
  clipItemText: {
    fontSize: 13,
    lineHeight: 18,
    fontFamily: 'monospace',
    marginBottom: 8
  },
  clipItemActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 8
  },
  clipActionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 8,
    borderCurve: 'continuous',
    borderWidth: 1,
    gap: 4
  },
  clipActionBtnText: {
    fontSize: 11,
    fontWeight: '700'
  },
  previewBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.72)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20
  },
  previewCard: {
    width: '100%',
    maxWidth: 420,
    borderRadius: 20,
    borderCurve: 'continuous',
    borderWidth: 1,
    padding: 16
  },
  previewHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 12
  },
  previewTitle: {
    flex: 1,
    fontSize: 15,
    fontWeight: '700',
    marginRight: 10
  },
  previewCloseBtn: {
    padding: 4
  },
  previewImage: {
    width: '100%',
    height: 280,
    borderRadius: 12
  },
  previewPlaceholder: {
    width: '100%',
    paddingVertical: 28,
    paddingHorizontal: 16,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8
  },
  previewMetaText: {
    fontSize: 13,
    fontWeight: '600'
  },
  previewPathText: {
    fontSize: 11,
    textAlign: 'center'
  },
  previewActions: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 14
  },
  previewActionBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    height: 42,
    borderRadius: 12,
    borderCurve: 'continuous'
  },
  previewActionText: {
    fontSize: 13,
    fontWeight: '700'
  }
});
