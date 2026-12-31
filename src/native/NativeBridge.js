import { NativeModules, Platform } from 'react-native';
import { defaultLogger } from '../utils/logger';

const logger = defaultLogger;
const {
  EphemeralCertModule,
  HashingModule,
  PinModule,
  NsdDiscoveryModule,
  BleDiscoveryModule,
  TransferServerModule,
  TransferClientModule,
  TransferForegroundService,
  StorageModule,
  NearbyModule,
  OfflinePcModule
} = NativeModules;

export const NativeBridge = {
  isAvailable() {
    return Platform.OS === 'android' && Boolean(NsdDiscoveryModule);
  },

  // Crypto & PIN
  async getEphemeralCert() {
    if (EphemeralCertModule && EphemeralCertModule.getCertificate) {
      return EphemeralCertModule.getCertificate();
    }
    return {
      fingerprint: 'FALLBACK:SHA256:000000000000',
      certPem: '',
      keyPem: ''
    };
  },

  async computeFileHash(filePath) {
    if (HashingModule && HashingModule.computeFileHash) {
      return HashingModule.computeFileHash(filePath);
    }
    throw new Error('HashingModule is not available on this platform');
  },

  async generatePin() {
    if (PinModule && PinModule.generatePin) {
      return PinModule.generatePin();
    }
    const pinNum = Math.floor(100000 + Math.random() * 900000);
    return { pin: String(pinNum) };
  },

  async generateRandomToken(byteCount = 16) {
    if (PinModule && PinModule.generateRandomToken) {
      return PinModule.generateRandomToken(byteCount);
    }
    const cryptoObj = typeof global !== 'undefined' ? /** @type {*} */ (global).crypto : null;
    if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
      const buf = new Uint8Array(Math.max(8, Math.min(64, byteCount)));
      cryptoObj.getRandomValues(buf);
      return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
    }
    throw new Error('No CSPRNG available for token generation');
  },

  async constantTimeCompare(a, b) {
    if (PinModule && PinModule.constantTimeCompare) {
      return PinModule.constantTimeCompare(a, b);
    }
    return a === b;
  },

  // Discovery
  async registerMdns(port, txtRecords = {}) {
    if (NsdDiscoveryModule && NsdDiscoveryModule.registerService) {
      return NsdDiscoveryModule.registerService(port, txtRecords);
    }
    logger.info(`[NativeBridge] mDNS service registration skipped (non-Android / module unavailable)`);
  },

  async unregisterMdns() {
    if (NsdDiscoveryModule && NsdDiscoveryModule.unregisterService) {
      return NsdDiscoveryModule.unregisterService();
    }
  },

  async startMdnsDiscovery() {
    if (NsdDiscoveryModule && NsdDiscoveryModule.startDiscovery) {
      return NsdDiscoveryModule.startDiscovery();
    }
  },

  async stopMdnsDiscovery() {
    if (NsdDiscoveryModule && NsdDiscoveryModule.stopDiscovery) {
      return NsdDiscoveryModule.stopDiscovery();
    }
  },

  async pauseMdnsDiscovery() {
    if (NsdDiscoveryModule && NsdDiscoveryModule.pauseDiscovery) {
      return NsdDiscoveryModule.pauseDiscovery();
    }
  },

  async resumeMdnsDiscovery() {
    if (NsdDiscoveryModule && NsdDiscoveryModule.resumeDiscovery) {
      return NsdDiscoveryModule.resumeDiscovery();
    }
  },

  async sendUdpEcho(targetIp, payloadJson = '') {
    if (NsdDiscoveryModule && NsdDiscoveryModule.sendUnicastEcho) {
      return NsdDiscoveryModule.sendUnicastEcho(targetIp, payloadJson);
    }
    return false;
  },

  async getActiveIpv4Addresses() {
    if (NsdDiscoveryModule && NsdDiscoveryModule.getActiveIpv4Addresses) {
      return NsdDiscoveryModule.getActiveIpv4Addresses();
    }
    return [];
  },

  // Wi-Fi Direct (5GHz) & WifiNetworkSpecifier binding
  async p2pStartGroup5Ghz() {
    const mod = NativeModules.WifiDirectModule;
    if (mod && mod.startFastHotspotOrDirect) {
      return mod.startFastHotspotOrDirect();
    }
    if (mod && mod.startGroup5Ghz) {
      return mod.startGroup5Ghz();
    }
    throw new Error('WifiDirectModule is not available');
  },

  async p2pStartPeerDiscovery() {
    const mod = NativeModules.WifiDirectModule;
    if (mod && mod.startPeerDiscovery) {
      return mod.startPeerDiscovery();
    }
  },

  async p2pPausePeerDiscovery() {
    const mod = NativeModules.WifiDirectModule;
    if (mod && mod.pausePeerDiscovery) {
      return mod.pausePeerDiscovery();
    }
  },

  async p2pResumePeerDiscovery() {
    const mod = NativeModules.WifiDirectModule;
    if (mod && mod.resumePeerDiscovery) {
      return mod.resumePeerDiscovery();
    }
  },

  async p2pRemoveGroup() {
    const mod = NativeModules.WifiDirectModule;
    if (mod && mod.removeGroup) {
      return mod.removeGroup();
    }
  },

  async connectToLocalWifi(ssid, passphrase, transportLabel = 'Wi-Fi Direct') {
    const mod = NativeModules.WifiDirectModule;
    if (mod && mod.connectToLocalWifi) {
      return mod.connectToLocalWifi(ssid, passphrase || '', transportLabel);
    }
    throw new Error('WifiDirectModule.connectToLocalWifi is not available');
  },

  async releaseBoundNetwork() {
    const mod = NativeModules.WifiDirectModule;
    if (mod && mod.releaseBoundNetwork) {
      return mod.releaseBoundNetwork();
    }
  },

  async getNetworkDiagnostics() {
    const mod = NativeModules.WifiDirectModule;
    if (mod && mod.getNetworkDiagnostics) {
      return mod.getNetworkDiagnostics();
    }
    return null;
  },

  // BLE
  async startBleAdvertising(uuid, payload) {
    if (BleDiscoveryModule && BleDiscoveryModule.startAdvertising) {
      return BleDiscoveryModule.startAdvertising(uuid, payload);
    }
  },

  async stopBleAdvertising() {
    if (BleDiscoveryModule && BleDiscoveryModule.stopAdvertising) {
      return BleDiscoveryModule.stopAdvertising();
    }
  },

  async startBleScanning(uuid) {
    if (BleDiscoveryModule && BleDiscoveryModule.startScanning) {
      return BleDiscoveryModule.startScanning(uuid);
    }
  },

  async stopBleScanning() {
    if (BleDiscoveryModule && BleDiscoveryModule.stopScanning) {
      return BleDiscoveryModule.stopScanning();
    }
  },

  // Foreground Service
  startForegroundService(title, content) {
    if (TransferForegroundService && TransferForegroundService.startService) {
      TransferForegroundService.startService(title, content);
    }
  },

  updateForegroundProgress(title, content, progress) {
    if (TransferForegroundService && TransferForegroundService.updateProgress) {
      TransferForegroundService.updateProgress(title, content, progress);
    }
  },

  updateForegroundProgressRich(title, content, progress, fileName, detailText, speedText, etaText) {
    if (TransferForegroundService && TransferForegroundService.updateProgressRich) {
      TransferForegroundService.updateProgressRich(
        title,
        content,
        progress,
        fileName || '',
        detailText || '',
        speedText || '',
        etaText || ''
      );
      return;
    }
    if (TransferForegroundService && TransferForegroundService.updateProgress) {
      TransferForegroundService.updateProgress(title, content, progress);
    }
  },

  startKeepAlive(peerName) {
    if (TransferForegroundService && TransferForegroundService.startKeepAlive) {
      TransferForegroundService.startKeepAlive(peerName || 'paired device');
    }
  },

  stopKeepAlive() {
    if (TransferForegroundService && TransferForegroundService.stopKeepAlive) {
      TransferForegroundService.stopKeepAlive();
    }
  },

  async setCompanionModeEnabled(enabled) {
    if (TransferForegroundService && TransferForegroundService.setCompanionModeEnabled) {
      return TransferForegroundService.setCompanionModeEnabled(Boolean(enabled));
    }
    return Boolean(enabled);
  },

  async isCompanionModeEnabled() {
    if (TransferForegroundService && TransferForegroundService.isCompanionModeEnabled) {
      return TransferForegroundService.isCompanionModeEnabled();
    }
    return false;
  },

  async setBgClipboardSyncEnabled(enabled) {
    if (TransferForegroundService && TransferForegroundService.setBgClipboardSyncEnabled) {
      return TransferForegroundService.setBgClipboardSyncEnabled(Boolean(enabled));
    }
    return Boolean(enabled);
  },

  async saveBgPeer(peer, accessToken = '', clipboardSyncEnabled = true) {
    if (TransferForegroundService && TransferForegroundService.saveBgPeer && peer && peer.address) {
      TransferForegroundService.saveBgPeer(
        String(peer.deviceId || peer.address),
        String(peer.displayName || peer.address),
        String(peer.address),
        Number(peer.port) || 53318,
        String(accessToken || ''),
        Boolean(clipboardSyncEnabled)
      );
    }
  },

  removeBgPeer(deviceId) {
    if (TransferForegroundService && TransferForegroundService.removeBgPeer && deviceId) {
      TransferForegroundService.removeBgPeer(String(deviceId));
    }
  },

  async isAccessibilityClipboardEnabled() {
    if (TransferForegroundService && TransferForegroundService.isAccessibilityClipboardEnabled) {
      return TransferForegroundService.isAccessibilityClipboardEnabled();
    }
    return false;
  },

  async openAccessibilitySettings() {
    if (TransferForegroundService && TransferForegroundService.openAccessibilitySettings) {
      return TransferForegroundService.openAccessibilitySettings();
    }
    return false;
  },

  async openOemAutostartSettings() {
    if (TransferForegroundService && TransferForegroundService.openOemAutostartSettings) {
      return TransferForegroundService.openOemAutostartSettings();
    }
    return false;
  },

  async isIgnoringBatteryOptimizations() {
    if (TransferForegroundService && TransferForegroundService.isIgnoringBatteryOptimizations) {
      return TransferForegroundService.isIgnoringBatteryOptimizations();
    }
    return true;
  },

  async requestIgnoreBatteryOptimizations() {
    if (TransferForegroundService && TransferForegroundService.requestIgnoreBatteryOptimizations) {
      return TransferForegroundService.requestIgnoreBatteryOptimizations();
    }
    return false;
  },

  stopForegroundService() {
    if (TransferForegroundService && TransferForegroundService.stopService) {
      TransferForegroundService.stopService();
    }
  },

  clearAllNotifications() {
    if (TransferForegroundService && TransferForegroundService.clearAllNotifications) {
      TransferForegroundService.clearAllNotifications();
    }
  },

  dismissRequestNotification(sessionId) {
    if (TransferForegroundService && TransferForegroundService.dismissRequestNotification && sessionId) {
      TransferForegroundService.dismissRequestNotification(sessionId);
    }
  },

  showTerminalNotification(title, content) {
    if (TransferForegroundService && TransferForegroundService.showTerminalNotification) {
      TransferForegroundService.showTerminalNotification(title, content);
    }
  },

  async canDrawOverlays() {
    if (TransferForegroundService && TransferForegroundService.canDrawOverlays) {
      return TransferForegroundService.canDrawOverlays();
    }
    return false;
  },

  async requestOverlayPermission() {
    if (TransferForegroundService && TransferForegroundService.requestOverlayPermission) {
      return TransferForegroundService.requestOverlayPermission();
    }
    return false;
  },

  async openLiveUpdatesSettings() {
    if (TransferForegroundService && TransferForegroundService.openLiveUpdatesSettings) {
      return TransferForegroundService.openLiveUpdatesSettings();
    }
    return false;
  },

  async setDynamicIslandMode(mode) {
    if (TransferForegroundService && TransferForegroundService.setDynamicIslandMode) {
      return TransferForegroundService.setDynamicIslandMode(mode);
    }
    return mode;
  },

  async getDynamicIslandMode() {
    if (TransferForegroundService && TransferForegroundService.getDynamicIslandMode) {
      return TransferForegroundService.getDynamicIslandMode();
    }
    return 'auto';
  },

  async getLiveUpdateDiagnostics() {
    if (TransferForegroundService && TransferForegroundService.getLiveUpdateDiagnostics) {
      return TransferForegroundService.getLiveUpdateDiagnostics();
    }
    return null;
  },

  // Native Transfer Server
  async startServer(port = 53318) {
    if (TransferServerModule && TransferServerModule.startServer) {
      return TransferServerModule.startServer(port);
    }
  },

  async stopServer() {
    if (TransferServerModule && TransferServerModule.stopServer) {
      return TransferServerModule.stopServer();
    }
  },

  updateDeviceInfo(info) {
    if (TransferServerModule && TransferServerModule.updateDeviceInfo) {
      TransferServerModule.updateDeviceInfo(info);
    }
  },

  // Incoming transfer approval (releases the native server's waiting HTTP handler)
  async respondToSession(sessionId, accepted, reason = '') {
    if (TransferServerModule && TransferServerModule.respondToSession) {
      return TransferServerModule.respondToSession(sessionId, accepted, reason || '');
    }
    return true;
  },

  async issueLocalAccessToken() {
    if (TransferServerModule && TransferServerModule.issueLocalAccessToken) {
      return TransferServerModule.issueLocalAccessToken();
    }
    return '';
  },

  // Native streaming chunk upload (content:// URIs never cross the RN bridge as base64)
  async uploadChunkFromUri(url, fileUri, offset, length, headers) {
    if (TransferClientModule && TransferClientModule.uploadChunkFromUri) {
      return TransferClientModule.uploadChunkFromUri(url, fileUri, offset, length, headers || {});
    }
    throw new Error('TransferClientModule.uploadChunkFromUri is not available');
  },

  async uploadFilePost(url, fileUri, totalBytes) {
    if (TransferClientModule && TransferClientModule.uploadFilePost) {
      return TransferClientModule.uploadFilePost(url, fileUri, totalBytes);
    }
    throw new Error('TransferClientModule.uploadFilePost is not available');
  },

  // Native sender: reads the file once, hashes as it goes. useStream sends the whole
  // remainder in one request (/v1/stream); parallelAllowed enables 4-stream striping (/v1/range) for >10 MB.
  async sendFileStream(baseUrl, sessionId, fileId, fileUri, fileName, totalBytes, startOffset = 0, chunkSize = 4194304, useStream = false, sessionToken = '', expectedFingerprint = '', parallelAllowed = false) {
    if (TransferClientModule && TransferClientModule.sendFileStream) {
      return TransferClientModule.sendFileStream(
        baseUrl,
        sessionId,
        fileId,
        fileUri,
        fileName,
        totalBytes,
        startOffset,
        chunkSize,
        Boolean(useStream),
        sessionToken || '',
        expectedFingerprint || '',
        Boolean(parallelAllowed)
      );
    }
    throw new Error('TransferClientModule.sendFileStream is not available');
  },

  // Pinned-TLS JSON POST (only the native client can validate a self-signed cert).
  async sendSessionRequest(url, expectedFingerprint, payloadJson) {
    if (TransferClientModule && TransferClientModule.sendSessionRequest) {
      return TransferClientModule.sendSessionRequest(url, expectedFingerprint || null, payloadJson);
    }
    throw new Error('TransferClientModule.sendSessionRequest is not available');
  },

  cancelSession(sessionId) {
    if (TransferClientModule && TransferClientModule.cancelSession) {
      TransferClientModule.cancelSession(sessionId);
    }
  },

  // Storage
  async getDownloadsDirectory() {
    if (StorageModule && StorageModule.getDownloadsDirectory) {
      return StorageModule.getDownloadsDirectory();
    }
    return '/storage/emulated/0/Download';
  },

  async listReceivedFiles() {
    if (StorageModule && StorageModule.listReceivedFiles) {
      return StorageModule.listReceivedFiles();
    }
    return [];
  },

  async getFilePreview(filePath, maxDim = 640) {
    if (StorageModule && StorageModule.getFilePreview && filePath) {
      return StorageModule.getFilePreview(filePath, Math.round(Number(maxDim) || 640));
    }
    return null;
  },

  async getFileSize(fileUri) {
    if (StorageModule && StorageModule.getFileSize && fileUri) {
      const size = await StorageModule.getFileSize(fileUri);
      return Number(size) || 0;
    }
    return 0;
  },

  async hasAllFilesAccess() {
    if (StorageModule && StorageModule.hasAllFilesAccess) {
      return StorageModule.hasAllFilesAccess();
    }
    return false;
  },

  async requestAllFilesAccess() {
    if (StorageModule && StorageModule.requestAllFilesAccess) {
      return StorageModule.requestAllFilesAccess();
    }
    return false;
  },

  async getBackCameraId() {
    if (StorageModule && StorageModule.getBackCameraId) {
      return StorageModule.getBackCameraId();
    }
    return null;
  },

  async openRemoteStreamUrl(url, mimeType) {
    if (StorageModule && StorageModule.openRemoteStreamUrl) {
      return StorageModule.openRemoteStreamUrl(url, mimeType || 'application/octet-stream');
    }
    return false;
  },

  async openLocalFile(filePath, mimeType = '', showChooser = true) {
    if (StorageModule && StorageModule.openLocalFile) {
      return StorageModule.openLocalFile(filePath, mimeType, Boolean(showChooser));
    }
    return null;
  },

  async openContainingFolder(filePath) {
    if (StorageModule && StorageModule.openContainingFolder) {
      return StorageModule.openContainingFolder(filePath);
    }
    return false;
  },

  // Remote file pull (writes real bytes into Downloads/LocalShare)
  async downloadUrlToFile(url, fileName) {
    if (TransferClientModule && TransferClientModule.downloadUrlToFile) {
      return TransferClientModule.downloadUrlToFile(url, fileName);
    }
    throw new Error('TransferClientModule.downloadUrlToFile is not available');
  },

  // System clipboard (read/write on the UI thread + monitoring)
  async getClipboardText() {
    if (StorageModule && StorageModule.getClipboardText) {
      return StorageModule.getClipboardText();
    }
    return '';
  },

  async setClipboardText(text, hash = '') {
    if (StorageModule && StorageModule.setClipboardText) {
      return StorageModule.setClipboardText(text, hash);
    }
    return false;
  },

  async startClipboardMonitoring() {
    if (StorageModule && StorageModule.startClipboardMonitoring) {
      return StorageModule.startClipboardMonitoring();
    }
    return false;
  },

  async stopClipboardMonitoring() {
    if (StorageModule && StorageModule.stopClipboardMonitoring) {
      return StorageModule.stopClipboardMonitoring();
    }
    return false;
  },

  async checkClipboardOnActive() {
    if (StorageModule && StorageModule.checkClipboardOnActive) {
      return StorageModule.checkClipboardOnActive();
    }
    return false;
  },

  // Google Nearby Connections (offline phone-to-phone transport)
  hasNearbyModule() {
    return Platform.OS === 'android' && Boolean(NearbyModule);
  },

  async nearbyIsSupported() {
    if (NearbyModule && NearbyModule.isSupported) {
      return NearbyModule.isSupported();
    }
    return { supported: false, reason: 'Offline sharing needs the Android app with Google Play Services' };
  },

  async nearbyIsLocationServiceEnabled() {
    if (NearbyModule && NearbyModule.isLocationServiceEnabled) {
      return NearbyModule.isLocationServiceEnabled();
    }
    return true;
  },

  async nearbyOpenLocationSettings() {
    if (NearbyModule && NearbyModule.openLocationSettings) {
      return NearbyModule.openLocationSettings();
    }
    throw new Error('NearbyModule.openLocationSettings is not available');
  },

  async nearbyStartAdvertising(endpointInfo) {
    if (NearbyModule && NearbyModule.startAdvertising) {
      return NearbyModule.startAdvertising(endpointInfo);
    }
    throw new Error('NearbyModule.startAdvertising is not available');
  },

  async nearbyStartDiscovery() {
    if (NearbyModule && NearbyModule.startDiscovery) {
      return NearbyModule.startDiscovery();
    }
    throw new Error('NearbyModule.startDiscovery is not available');
  },

  async nearbyStopAdvertising() {
    if (NearbyModule && NearbyModule.stopAdvertising) {
      return NearbyModule.stopAdvertising();
    }
  },

  async nearbyStopDiscovery() {
    if (NearbyModule && NearbyModule.stopDiscovery) {
      return NearbyModule.stopDiscovery();
    }
  },

  async nearbyStopAll() {
    if (NearbyModule && NearbyModule.stopAll) {
      return NearbyModule.stopAll();
    }
  },

  async nearbySetTransferOrUpgradeActive(active) {
    if (NearbyModule && NearbyModule.setTransferOrUpgradeActive) {
      return NearbyModule.setTransferOrUpgradeActive(Boolean(active));
    }
    return false;
  },

  async nearbyRequestConnection(endpointId, endpointInfo) {
    if (NearbyModule && NearbyModule.requestConnection) {
      return NearbyModule.requestConnection(endpointId, endpointInfo);
    }
    throw new Error('NearbyModule.requestConnection is not available');
  },

  async nearbyAcceptConnection(endpointId) {
    if (NearbyModule && NearbyModule.acceptConnection) {
      return NearbyModule.acceptConnection(endpointId);
    }
    throw new Error('NearbyModule.acceptConnection is not available');
  },

  async nearbyDisconnect(endpointId) {
    if (NearbyModule && NearbyModule.disconnect) {
      return NearbyModule.disconnect(endpointId);
    }
  },

  async nearbySendControl(endpointId, json) {
    if (NearbyModule && NearbyModule.sendControl) {
      return NearbyModule.sendControl(endpointId, json);
    }
    throw new Error('NearbyModule.sendControl is not available');
  },

  async nearbyPrepareFile(pathOrUri) {
    if (NearbyModule && NearbyModule.prepareFile) {
      return NearbyModule.prepareFile(pathOrUri);
    }
    throw new Error('NearbyModule.prepareFile is not available');
  },

  async nearbySendPreparedFile(endpointId, payloadId) {
    if (NearbyModule && NearbyModule.sendPreparedFile) {
      return NearbyModule.sendPreparedFile(endpointId, payloadId);
    }
    throw new Error('NearbyModule.sendPreparedFile is not available');
  },

  async nearbyCancelPayload(payloadId) {
    if (NearbyModule && NearbyModule.cancelPayload) {
      return NearbyModule.cancelPayload(payloadId);
    }
    throw new Error('NearbyModule.cancelPayload is not available');
  },

  async nearbySaveReceivedFile(payloadId, fileName) {
    if (NearbyModule && NearbyModule.saveReceivedFile) {
      return NearbyModule.saveReceivedFile(payloadId, fileName);
    }
    throw new Error('NearbyModule.saveReceivedFile is not available');
  },

  async nearbyDiscardReceivedFile(payloadId) {
    if (NearbyModule && NearbyModule.discardReceivedFile) {
      return NearbyModule.discardReceivedFile(payloadId);
    }
    throw new Error('NearbyModule.discardReceivedFile is not available');
  },

  async nearbyDeleteSavedFile(path) {
    if (NearbyModule && NearbyModule.deleteSavedFile) {
      return NearbyModule.deleteSavedFile(path);
    }
    throw new Error('NearbyModule.deleteSavedFile is not available');
  },

  // Offline PC connect (BLE bootstrap + Local-Only Hotspot)
  async offlinePcIsSupported() {
    if (OfflinePcModule && OfflinePcModule.isSupported) {
      return OfflinePcModule.isSupported();
    }
    return { ble: false, hotspot: false, bluetoothOn: false, reason: 'Connecting a PC without Wi-Fi needs the Android app' };
  },

  async offlinePcStartSession(selfJson) {
    if (OfflinePcModule && OfflinePcModule.startSession) {
      return OfflinePcModule.startSession(selfJson);
    }
    throw new Error('OfflinePcModule.startSession is not available');
  },

  async offlinePcRespond(accepted, port) {
    if (OfflinePcModule && OfflinePcModule.respond) {
      return OfflinePcModule.respond(Boolean(accepted), port);
    }
    throw new Error('OfflinePcModule.respond is not available');
  },

  async offlinePcStartHotspotOnly(port) {
    if (OfflinePcModule && OfflinePcModule.startHotspotOnly) {
      return OfflinePcModule.startHotspotOnly(port);
    }
    throw new Error('OfflinePcModule.startHotspotOnly is not available');
  },

  async offlinePcStopAdvertising() {
    if (OfflinePcModule && OfflinePcModule.stopAdvertisingOnly) {
      return OfflinePcModule.stopAdvertisingOnly();
    }
    return false;
  },

  async offlinePcStopSession() {
    if (OfflinePcModule && OfflinePcModule.stopSession) {
      return OfflinePcModule.stopSession();
    }
    return false;
  }
};
