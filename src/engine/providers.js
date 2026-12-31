import React, { createContext, useContext, useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { InteractionManager } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { EngineEventType } from './EngineEvents';
import { NativeBridge } from '../native/NativeBridge';
import { defaultLogger } from '../utils/logger';

const logger = defaultLogger;

const upsertTransfer = (prev, incoming, forcedStatus) => {
  const nextItem = forcedStatus ? { ...incoming, status: forcedStatus } : incoming;
  const index = prev.findIndex((t) => t.sessionId === nextItem.sessionId);
  if (index >= 0) {
    const updated = [...prev];
    updated[index] = {
      ...prev[index],
      ...nextItem,
      totalBytes: nextItem.totalBytes || prev[index].totalBytes || 0,
      transferredBytes: forcedStatus === 'completed'
        ? (nextItem.totalBytes || prev[index].totalBytes || nextItem.transferredBytes || 0)
        : (nextItem.transferredBytes ?? prev[index].transferredBytes ?? 0),
      fileName: nextItem.fileName || prev[index].fileName || 'File'
    };
    return updated;
  }
  return [
    {
      totalBytes: 0,
      transferredBytes: 0,
      speed: 0,
      direction: 'receive',
      ...nextItem
    },
    ...prev
  ];
};

/**
 * @typedef {object} LocalShareContextValue
 * @property {object} selfDevice
 * @property {Array<object>} peers
 * @property {Array<object>} transfers
 * @property {Array<object>} receivedFiles
 * @property {boolean} isDiscovering
 * @property {object | null} activeChallenge
 * @property {object} settings
 * @property {object | null} connectedPeer
 * @property {boolean} isLiveConnected
 * @property {boolean} liveClipboardEnabled
 * @property {() => Promise<void>} startDiscovery
 * @property {() => Promise<void>} stopDiscovery
 * @property {() => Promise<void>} scanSubnet
 * @property {(peer: object, files: Array<object>) => Promise<void>} sendFiles
 * @property {(sessionId: string) => void} cancelTransfer
 * @property {(sessionId: string) => void} retryTransfer
 * @property {(pin: string) => void} respondPinChallenge
 * @property {() => void} dismissPinChallenge
 * @property {(newSettings: object) => void} updateSettings
 * @property {(name: string) => Promise<string>} setDisplayName
 * @property {(ip: string, port: number, fingerprint: string) => void} addManualPeer
 * @property {(peer: object) => Promise<any>} connectToPeer
 * @property {() => Promise<void>} disconnectLive
 * @property {() => boolean} toggleLiveClipboard
 * @property {{ supported: boolean, enabled: boolean, reason: string }} nearbyState
 * @property {(enabled: boolean) => Promise<void>} setNearbyEnabled
 * @property {object} offlinePcState - { phase, code?, pc?, creds?, error?, support }
 * @property {() => Promise<void>} startOfflinePc
 * @property {() => Promise<void>} startOfflinePcManual
 * @property {(accepted: boolean) => Promise<void>} respondOfflinePc
 * @property {() => Promise<void>} stopOfflinePc
 */

const LocalShareContext = createContext(null);

/**
 * @param {object} props
 * @param {React.ReactNode} [props.children]
 * @param {any} props.nodeInstance
 */
export function LocalShareProvider({ children, nodeInstance }) {
  const [selfDevice, setSelfDevice] = useState({
    deviceId: 'init',
    displayName: 'Initializing...',
    fingerprint: '',
    address: '127.0.0.1',
    port: 53318,
    platform: 'android'
  });

  const [peers, setPeers] = useState([]);
  const [transfers, setTransfers] = useState([]);
  const [receivedFiles, setReceivedFiles] = useState([]);
  const [isDiscovering, setIsDiscovering] = useState(false);
  const [activeChallenge, setActiveChallenge] = useState(null);
  const [connectedPeer, setConnectedPeer] = useState(null);
  const [connectedPeerTelemetry, setConnectedPeerTelemetry] = useState(null);
  const [clipboardHistory, setClipboardHistory] = useState([]);
  const [autoReconnect, setAutoReconnect] = useState(true);
  const [toastMessage, setToastMessage] = useState(null);
  const [liveClipboardEnabled, setLiveClipboardEnabled] = useState(true);
  const [nearbyState, setNearbyState] = useState({ supported: false, enabled: true, reason: '' });
  const [offlinePcState, setOfflinePcState] = useState({ phase: 'idle' });
  const [telemetryHudEnabled, setTelemetryHudEnabled] = useState(false);
  const [dynamicIslandMode, setDynamicIslandModeState] = useState('auto');
  const [liveUpdateDiagnostics, setLiveUpdateDiagnostics] = useState({
    sdkInt: 0,
    canPostNotifications: false,
    canPostPromotedNotifications: false,
    hasPromotableCharacteristics: false,
    isActuallyPromoted: false,
    canDrawOverlays: false,
    activeMode: 'NOTIFICATION_ONLY',
    dynamicIslandMode: 'auto',
    lastError: null
  });
  const telemetryHudEnabledRef = useRef(false);
  useEffect(() => {
    telemetryHudEnabledRef.current = telemetryHudEnabled;
  }, [telemetryHudEnabled]);
  const [transferTelemetry, setTransferTelemetry] = useState({
    discoveryMethod: 'none',
    transportLabel: 'LAN',
    band: 'Unknown',
    frequencyMhz: -1,
    linkSpeedMbps: -1,
    boundInterface: '',
    realtimeBps: 0,
    avgBps: 0,
    retryCount: 0,
    disconnectReason: '',
    resumeOffset: 0,
    streamCount: 1,
    notificationStatus: 'Idle',
    updatedAt: 0
  });
  const [settings, setSettings] = useState({
    autoAcceptTrusted: true,
    autoAcceptAll: false,
    theme: 'dark'
  });

  useEffect(() => {
    if (!nodeInstance) {
      return () => {};
    }

    setSelfDevice(nodeInstance.getSelfDevice());
    setIsDiscovering(nodeInstance.isDiscovering());
    if (nodeInstance.pairing && nodeInstance.pairing.settings) {
      setSettings((prev) => ({ ...prev, ...nodeInstance.pairing.settings }));
    }
    setConnectedPeer(nodeInstance.connectedPeer || null);
    setLiveClipboardEnabled(nodeInstance.liveClipboardEnabled !== false);
    if (typeof nodeInstance.getNearbyState === 'function') {
      setNearbyState(nodeInstance.getNearbyState());
    }
    if (typeof nodeInstance.getOfflinePcState === 'function') {
      setOfflinePcState(nodeInstance.getOfflinePcState());
    }
    if (typeof nodeInstance.getTransferTelemetry === 'function') {
      setTransferTelemetry(nodeInstance.getTransferTelemetry());
    }
    AsyncStorage.getItem('@localshare:telemetry_hud_enabled').then((val) => {
      if (val !== null) setTelemetryHudEnabled(val === 'true');
    }).catch((err) => logger.warn('Failed reading telemetry HUD preference:', err));
    if (NativeBridge.isAvailable()) {
      NativeBridge.getDynamicIslandMode().then((mode) => {
        if (mode) setDynamicIslandModeState(mode);
      }).catch((err) => logger.debug('Dynamic island mode read warning:', err.message));
      NativeBridge.getLiveUpdateDiagnostics().then((diag) => {
        if (diag) setLiveUpdateDiagnostics(diag);
      }).catch((err) => logger.debug('Live update diagnostics read warning:', err.message));
    }

    // Hydrate persisted transfer history & received files after first frame / interactions
    // so launch renders instantly without fighting discovery startup on the JS thread.
    const hydrationHandle = InteractionManager.runAfterInteractions(() => {
      AsyncStorage.getItem('@localshare:transfer_history').then((raw) => {
        if (raw) {
          try {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed) && parsed.length > 0) {
              setTransfers((prev) => {
                const existingIds = new Set(prev.map((t) => t.sessionId));
                const additions = parsed.filter((t) => !existingIds.has(t.sessionId));
                return additions.length > 0 ? [...prev, ...additions] : prev;
              });
            }
          } catch (err) {
            logger.warn('Ignoring unreadable transfer history:', err);
          }
        }
      }).catch((err) => logger.warn('Failed to load transfer history:', err));

      if (NativeBridge.isAvailable()) {
        NativeBridge.listReceivedFiles().then((files) => {
          if (Array.isArray(files) && files.length > 0) {
            setReceivedFiles((prev) => {
              const seen = new Set(prev.map((f) => f.name || f.path));
              const additions = files.filter((f) => !seen.has(f.name || f.path));
              return additions.length > 0 ? [...prev, ...additions] : prev;
            });
          }
        }).catch((err) => logger.warn('Failed to list received files:', err));
      }
    });

    const unsubSelf = nodeInstance.events.on('SELF_DEVICE_UPDATED', (device) => {
      setSelfDevice(device && typeof device.toJSON === 'function' ? device.toJSON() : { ...device });
    });

    const unsubEngineState = nodeInstance.events.on(EngineEventType.ENGINE_STATE_CHANGED, (state) => {
      if (state && typeof state.discovering === 'boolean') {
        setIsDiscovering(state.discovering);
      }
    });

    const unsubPairingSettings = nodeInstance.events.on('PAIRING_SETTINGS_UPDATED', (nextSettings) => {
      setSettings((prev) => ({ ...prev, ...nextSettings }));
    });

    const unsubFound = nodeInstance.events.on(EngineEventType.PEER_FOUND, () => {
      setPeers([...nodeInstance.getPeers()]);
    });

    const unsubLost = nodeInstance.events.on(EngineEventType.PEER_LOST, () => {
      setPeers([...nodeInstance.getPeers()]);
    });

    const unsubUpdated = nodeInstance.events.on(EngineEventType.PEER_UPDATED, () => {
      setPeers([...nodeInstance.getPeers()]);
    });

    const unsubChallenge = nodeInstance.events.on(EngineEventType.PIN_CHALLENGE_REQUESTED, (challenge) => {
      setActiveChallenge(challenge);
    });

    const unsubChallengeDismissed = nodeInstance.events.on('PIN_CHALLENGE_DISMISSED', ({ sessionId }) => {
      setActiveChallenge((prev) => (prev && prev.sessionId === sessionId ? null : prev));
    });

    const lastProgressAt = new Map();
    const lastTelemetryAt = { value: 0 };
    const boundTransfers = (list) => {
      if (list.length <= 120) return list;
      const active = [];
      const terminal = [];
      for (const item of list) {
        if (item.status === 'queued' || item.status === 'in_progress') {
          active.push(item);
        } else if (terminal.length < 100) {
          terminal.push(item);
        }
      }
      return [...active, ...terminal];
    };

    const unsubQueued = nodeInstance.events.on(EngineEventType.TRANSFER_QUEUED, (transfer) => {
      setTransfers((prev) => boundTransfers(upsertTransfer(prev, transfer, 'queued')));
      if (NativeBridge.isAvailable()) {
        NativeBridge.getLiveUpdateDiagnostics()
          .then((diag) => { if (diag) setLiveUpdateDiagnostics(diag); })
          .catch((err) => logger.debug('Live update diagnostics refresh warning:', err.message));
      }
    });

    const lastLiveDiagAt = { value: 0 };
    const unsubProgress = nodeInstance.events.on(EngineEventType.TRANSFER_PROGRESS, (transfer) => {
      const key = transfer?.sessionId || transfer?.fileName || 'default';
      const now = Date.now();
      const done = transfer?.totalBytes > 0 && transfer?.transferredBytes >= transfer.totalBytes;
      if (!done && now - (lastProgressAt.get(key) || 0) < 150) return;
      lastProgressAt.set(key, now);
      setTransfers((prev) => boundTransfers(upsertTransfer(prev, transfer, 'in_progress')));
      if (NativeBridge.isAvailable() && telemetryHudEnabledRef.current && (done || now - lastLiveDiagAt.value > 1500)) {
        lastLiveDiagAt.value = now;
        NativeBridge.getLiveUpdateDiagnostics()
          .then((diag) => { if (diag) setLiveUpdateDiagnostics(diag); })
          .catch((err) => logger.debug('Live update diagnostics refresh warning:', err.message));
      }
    });

    const unsubCompleted = nodeInstance.events.on(EngineEventType.TRANSFER_COMPLETED, (transfer) => {
      const key = transfer?.sessionId || transfer?.fileName;
      if (key) lastProgressAt.delete(key);
      let completedToPersist = null;
      setTransfers((prev) => {
        const updated = boundTransfers(upsertTransfer(prev, transfer, 'completed'));
        completedToPersist = updated.filter((t) => t.status === 'completed').slice(0, 50);
        return updated;
      });
      if (completedToPersist) {
        AsyncStorage.setItem('@localshare:transfer_history', JSON.stringify(completedToPersist))
          .catch((err) => logger.warn('Failed to save transfer history:', err));
      }
      if (transfer.direction === 'receive' && transfer.file) {
        setReceivedFiles((prev) => {
          const exists = prev.some((f) => f.path === transfer.file.path || f.name === transfer.file.name);
          return exists ? prev : [transfer.file, ...prev];
        });
      }
    });

    const unsubFailed = nodeInstance.events.on(EngineEventType.TRANSFER_FAILED, (transfer) => {
      const key = transfer?.sessionId || transfer?.fileName;
      if (key) lastProgressAt.delete(key);
      setTransfers((prev) => boundTransfers(upsertTransfer(prev, transfer, 'failed')));
    });

    const unsubCancelled = nodeInstance.events.on(EngineEventType.TRANSFER_CANCELLED, (transfer) => {
      const key = transfer?.sessionId || transfer?.fileName;
      if (key) lastProgressAt.delete(key);
      setTransfers((prev) => boundTransfers(upsertTransfer(prev, transfer, 'cancelled')));
    });

    const unsubLive = nodeInstance.events.on('LIVE_STATUS_CHANGED', (status) => {
      setConnectedPeer(status?.connected ? status.peer : null);
      if (status?.connected) {
        setToastMessage(`Connected to ${status.peer?.displayName || 'PC'}`);
      }
      if (status?.clipboardSync !== undefined) {
        setLiveClipboardEnabled(status.clipboardSync);
      }
    });

    const unsubTelemetry = nodeInstance.events.on('LIVE_TELEMETRY_UPDATED', ({ telemetry }) => {
      setConnectedPeerTelemetry(telemetry);
    });

    const unsubClipHistory = nodeInstance.events.on('CLIPBOARD_HISTORY_UPDATED', (history) => {
      setClipboardHistory([...history]);
    });

    const unsubClipSynced = nodeInstance.events.on('CLIPBOARD_SYNCED', ({ text }) => {
      setToastMessage(`Clipboard synced: "${(text || '').slice(0, 24)}…"`);
    });

    const unsubNearbyState = nodeInstance.events.on('NEARBY_STATE_CHANGED', (state) => {
      setNearbyState({ ...state });
    });

    // The receiver sees the Nearby code in its approval dialog; the sender gets it here
    // so both people can compare the same 4 digits.
    const unsubNearbyAuth = nodeInstance.events.on('NEARBY_AUTH', (auth) => {
      if (auth && !auth.isIncoming && auth.authDigits) {
        setToastMessage(`Code ${auth.authDigits} — check that ${auth.displayName || 'the other phone'} shows the same code`);
      }
    });

    const unsubNearbyTransport = nodeInstance.events.on('NEARBY_TRANSPORT_STATUS', ({ message }) => {
      if (message) setToastMessage(message);
    });

    const unsubDirectWifiFailed = nodeInstance.events.on('DIRECT_WIFI_UPGRADE_FAILED', (info) => {
      const reason = info && info.reason ? String(info.reason).slice(0, 80) : 'Wi-Fi unavailable';
      setToastMessage(`Fast Wi-Fi failed (${reason}). Retry or allow Bluetooth for large files.`);
    });

    const unsubOfflinePc = nodeInstance.events.on('OFFLINE_PC_STATE', (state) => {
      setOfflinePcState({ ...state });
    });

    const unsubTransferTelemetry = nodeInstance.events.on('TRANSFER_TELEMETRY_UPDATED', (data) => {
      if (!data) return;
      // Avoid re-rendering the entire React tree on every chunk when the HUD is hidden.
      if (!telemetryHudEnabledRef.current) return;
      const now = Date.now();
      if (now - lastTelemetryAt.value < 500) return;
      lastTelemetryAt.value = now;
      setTransferTelemetry({ ...data });
    });

    return () => {
      if (hydrationHandle && typeof hydrationHandle.cancel === 'function') {
        hydrationHandle.cancel();
      }
      unsubSelf();
      unsubEngineState();
      unsubPairingSettings();
      unsubFound();
      unsubLost();
      unsubUpdated();
      unsubChallenge();
      unsubChallengeDismissed();
      unsubQueued();
      unsubProgress();
      unsubCompleted();
      unsubFailed();
      unsubCancelled();
      unsubLive();
      unsubTelemetry();
      unsubClipHistory();
      unsubClipSynced();
      unsubNearbyState();
      unsubNearbyAuth();
      unsubNearbyTransport();
      unsubDirectWifiFailed();
      unsubOfflinePc();
      unsubTransferTelemetry();
    };
  }, [nodeInstance]);

  const startDiscovery = useCallback(async () => {
    if (nodeInstance) {
      await nodeInstance.startDiscovery();
      setIsDiscovering(nodeInstance.isDiscovering());
    }
  }, [nodeInstance]);

  const stopDiscovery = useCallback(async () => {
    if (nodeInstance) {
      await nodeInstance.stopDiscovery();
      setIsDiscovering(nodeInstance.isDiscovering());
    }
  }, [nodeInstance]);

  const scanSubnet = useCallback(async () => {
    if (nodeInstance && typeof nodeInstance.scanSubnet === 'function') {
      await nodeInstance.scanSubnet();
    }
  }, [nodeInstance]);

  const sendFiles = useCallback(async (peer, files) => {
    if (nodeInstance) {
      await nodeInstance.send(peer, files);
    }
  }, [nodeInstance]);

  const cancelTransfer = useCallback((sessionId) => {
    if (nodeInstance) {
      nodeInstance.cancelTransfer(sessionId);
    }
  }, [nodeInstance]);

  const retryTransfer = useCallback((sessionId) => {
    if (nodeInstance) {
      return Promise.resolve(nodeInstance.retryTransfer(sessionId)).catch((err) => {
        logger.warn('Retry transfer failed:', err.message);
      });
    }
    return Promise.resolve();
  }, [nodeInstance]);

  const respondPinChallenge = useCallback((pin) => {
    if (nodeInstance && activeChallenge) {
      if (activeChallenge.direction === 'send') {
        Promise.resolve(nodeInstance.submitSendPin(activeChallenge.deviceId, pin)).catch((err) => {
          logger.warn('Submitting send PIN failed:', err.message);
        });
      } else if (activeChallenge.mode === 'approve') {
        nodeInstance.respondIncomingSession(activeChallenge.sessionId, true);
      } else if (activeChallenge.mode === 'display') {
        // Keep the challenge alive: the sender verifies the PIN on its retry.
      } else {
        nodeInstance.respondPinChallenge(activeChallenge.deviceId, pin);
      }
      setActiveChallenge(null);
    }
  }, [nodeInstance, activeChallenge]);

  const dismissPinChallenge = useCallback(() => {
    if (nodeInstance && activeChallenge) {
      if (activeChallenge.direction === 'send') {
        nodeInstance.cancelSendPin(activeChallenge.deviceId);
      } else if (activeChallenge.mode === 'approve') {
        nodeInstance.respondIncomingSession(activeChallenge.sessionId, false);
      } else {
        nodeInstance.rejectPinChallenge(activeChallenge.deviceId, 'user_declined');
      }
      setActiveChallenge(null);
    }
  }, [nodeInstance, activeChallenge]);

  const updateSettings = useCallback((newSettings) => {
    setSettings((prev) => ({ ...prev, ...newSettings }));
    if (nodeInstance) {
      nodeInstance.updateSettings(newSettings);
    }
  }, [nodeInstance]);

  const setDisplayName = useCallback(async (name) => {
    if (nodeInstance && typeof nodeInstance.setDisplayName === 'function') {
      const updated = await nodeInstance.setDisplayName(name);
      setSelfDevice({ ...nodeInstance.getSelfDevice() });
      return updated;
    }
    return name;
  }, [nodeInstance]);

  const addManualPeer = useCallback((ip, port, fingerprint) => {
    if (nodeInstance) {
      nodeInstance.addManualPeer(ip, port, fingerprint);
    }
  }, [nodeInstance]);

  const connectToPeer = useCallback(async (peer) => {
    if (nodeInstance && typeof nodeInstance.connectToPeer === 'function') {
      const res = await nodeInstance.connectToPeer(peer);
      setConnectedPeer(nodeInstance.connectedPeer || peer);
      return res;
    }
  }, [nodeInstance]);

  const disconnectLive = useCallback(async () => {
    if (nodeInstance && typeof nodeInstance.disconnectLive === 'function') {
      await nodeInstance.disconnectLive();
      setConnectedPeer(null);
    }
  }, [nodeInstance]);

  const toggleLiveClipboard = useCallback(() => {
    if (nodeInstance && typeof nodeInstance.toggleLiveClipboard === 'function') {
      const next = nodeInstance.toggleLiveClipboard();
      setLiveClipboardEnabled(next);
      return next;
    }
    return liveClipboardEnabled;
  }, [nodeInstance, liveClipboardEnabled]);

  const pushClipboard = useCallback(async (text) => {
    if (nodeInstance && typeof nodeInstance.pushClipboard === 'function') {
      return nodeInstance.pushClipboard(text);
    }
    return false;
  }, [nodeInstance]);

  const toggleAutoReconnect = useCallback(() => {
    setAutoReconnect((prev) => {
      const next = !prev;
      AsyncStorage.setItem('@localshare:auto_reconnect', String(next))
        .catch((err) => logger.warn('Failed to save auto-reconnect setting:', err));
      if (nodeInstance) {
        nodeInstance.autoReconnectEnabled = next;
      }
      return next;
    });
  }, [nodeInstance]);

  const setNearbyEnabled = useCallback(async (enabled) => {
    if (nodeInstance && typeof nodeInstance.setNearbyEnabled === 'function') {
      const next = await nodeInstance.setNearbyEnabled(enabled);
      setNearbyState({ ...next });
    }
  }, [nodeInstance]);

  const startOfflinePc = useCallback(async () => {
    if (nodeInstance && typeof nodeInstance.startOfflinePc === 'function') {
      await nodeInstance.startOfflinePc();
    }
  }, [nodeInstance]);

  const startOfflinePcManual = useCallback(async () => {
    if (nodeInstance && typeof nodeInstance.startOfflinePcManual === 'function') {
      await nodeInstance.startOfflinePcManual();
    }
  }, [nodeInstance]);

  const respondOfflinePc = useCallback(async (accepted) => {
    if (nodeInstance && typeof nodeInstance.respondOfflinePc === 'function') {
      await nodeInstance.respondOfflinePc(accepted);
    }
  }, [nodeInstance]);

  const stopOfflinePc = useCallback(async () => {
    if (nodeInstance && typeof nodeInstance.stopOfflinePc === 'function') {
      await nodeInstance.stopOfflinePc();
    }
  }, [nodeInstance]);

  const showToast = useCallback((msg) => {
    setToastMessage(msg);
  }, []);

  const toggleTelemetryHud = useCallback((nextVal) => {
    setTelemetryHudEnabled((prev) => {
      const resolved = typeof nextVal === 'boolean' ? nextVal : !prev;
      AsyncStorage.setItem('@localshare:telemetry_hud_enabled', String(resolved))
        .catch((err) => logger.warn('Failed saving telemetry HUD preference:', err));
      if (resolved && nodeInstance && typeof nodeInstance.refreshNetworkDiagnostics === 'function') {
        nodeInstance.refreshNetworkDiagnostics().catch((err) => logger.debug('Diagnostics refresh warning:', err.message));
      }
      return resolved;
    });
  }, [nodeInstance]);

  const refreshNetworkDiagnostics = useCallback(async () => {
    if (NativeBridge.isAvailable()) {
      try {
        const liveDiag = await NativeBridge.getLiveUpdateDiagnostics();
        if (liveDiag) setLiveUpdateDiagnostics(liveDiag);
      } catch (err) {
        logger.debug('Live update diagnostics refresh warning:', err.message);
      }
    }
    if (nodeInstance && typeof nodeInstance.refreshNetworkDiagnostics === 'function') {
      const data = await nodeInstance.refreshNetworkDiagnostics();
      if (data) setTransferTelemetry({ ...data });
      return data;
    }
    return null;
  }, [nodeInstance]);

  const setDynamicIslandMode = useCallback(async (mode) => {
    setDynamicIslandModeState(mode);
    if (NativeBridge.isAvailable()) {
      try {
        const saved = await NativeBridge.setDynamicIslandMode(mode);
        if (saved) setDynamicIslandModeState(saved);
        const diag = await NativeBridge.getLiveUpdateDiagnostics();
        if (diag) setLiveUpdateDiagnostics(diag);
      } catch (err) {
        logger.warn('Failed setting dynamic island mode:', err.message);
      }
    }
  }, []);

  const openLiveUpdatesSettings = useCallback(async () => {
    if (NativeBridge.isAvailable()) {
      await NativeBridge.openLiveUpdatesSettings();
    }
  }, []);

  const requestOverlayPermission = useCallback(async () => {
    if (NativeBridge.isAvailable()) {
      await NativeBridge.requestOverlayPermission();
    }
  }, []);

  const value = useMemo(() => ({
    selfDevice,
    peers,
    transfers,
    receivedFiles,
    isDiscovering,
    activeChallenge,
    settings,
    connectedPeer,
    connectedPeerTelemetry,
    clipboardHistory,
    autoReconnect,
    toastMessage,
    isLiveConnected: Boolean(connectedPeer),
    liveClipboardEnabled,
    nearbyState,
    offlinePcState,
    startDiscovery,
    stopDiscovery,
    scanSubnet,
    sendFiles,
    cancelTransfer,
    retryTransfer,
    respondPinChallenge,
    dismissPinChallenge,
    updateSettings,
    setDisplayName,
    addManualPeer,
    connectToPeer,
    disconnectLive,
    toggleLiveClipboard,
    pushClipboard,
    toggleAutoReconnect,
    setNearbyEnabled,
    startOfflinePc,
    startOfflinePcManual,
    respondOfflinePc,
    stopOfflinePc,
    showToast,
    telemetryHudEnabled,
    transferTelemetry,
    toggleTelemetryHud,
    refreshNetworkDiagnostics,
    dynamicIslandMode,
    liveUpdateDiagnostics,
    setDynamicIslandMode,
    openLiveUpdatesSettings,
    requestOverlayPermission
  }), [
    selfDevice, peers, transfers, receivedFiles, isDiscovering, activeChallenge,
    settings, connectedPeer, connectedPeerTelemetry, clipboardHistory, autoReconnect,
    toastMessage, liveClipboardEnabled, nearbyState, offlinePcState, startDiscovery,
    stopDiscovery, scanSubnet, sendFiles, cancelTransfer, retryTransfer,
    respondPinChallenge, dismissPinChallenge, updateSettings, setDisplayName,
    addManualPeer, connectToPeer, disconnectLive, toggleLiveClipboard, pushClipboard,
    toggleAutoReconnect, setNearbyEnabled, startOfflinePc, startOfflinePcManual,
    respondOfflinePc, stopOfflinePc, showToast, telemetryHudEnabled, transferTelemetry,
    toggleTelemetryHud, refreshNetworkDiagnostics, dynamicIslandMode, liveUpdateDiagnostics,
    setDynamicIslandMode, openLiveUpdatesSettings, requestOverlayPermission
  ]);

  return (
    <LocalShareContext.Provider value={value}>
      {children}
    </LocalShareContext.Provider>
  );
}

export function useLocalShare() {
  const context = useContext(LocalShareContext);
  if (!context) {
    logger.warn('useLocalShare called outside LocalShareProvider; returning fallback values.');
    return {
      selfDevice: { deviceId: '', displayName: 'LocalShare', fingerprint: '', address: '0.0.0.0', port: 53318, platform: 'android' },
      peers: [],
      transfers: [],
      receivedFiles: [],
      isDiscovering: false,
      activeChallenge: null,
      settings: {},
      connectedPeer: null,
      connectedPeerTelemetry: null,
      clipboardHistory: [],
      autoReconnect: true,
      toastMessage: null,
      isLiveConnected: false,
      liveClipboardEnabled: true,
      nearbyState: { supported: false, enabled: true, active: false, reason: '', error: '', bluetoothOn: true, locationOn: true },
      offlinePcState: { phase: 'idle' },
      startDiscovery: async () => {},
      stopDiscovery: async () => {},
      scanSubnet: async () => {},
      sendFiles: async () => {},
      cancelTransfer: () => {},
      retryTransfer: () => {},
      respondPinChallenge: () => {},
      dismissPinChallenge: () => {},
      updateSettings: () => {},
      setDisplayName: async (n) => n,
      addManualPeer: () => {},
      connectToPeer: async () => {},
      disconnectLive: async () => {},
      toggleLiveClipboard: () => true,
      pushClipboard: async () => false,
      toggleAutoReconnect: () => {},
      setNearbyEnabled: async () => {},
      startOfflinePc: async () => {},
      startOfflinePcManual: async () => {},
      respondOfflinePc: async () => {},
      stopOfflinePc: async () => {},
      showToast: () => {},
      telemetryHudEnabled: false,
      transferTelemetry: {
        discoveryMethod: 'none',
        transportLabel: 'LAN',
        band: 'Unknown',
        frequencyMhz: -1,
        linkSpeedMbps: -1,
        boundInterface: '',
        realtimeBps: 0,
        avgBps: 0,
        retryCount: 0,
        disconnectReason: '',
        resumeOffset: 0,
        streamCount: 1,
        notificationStatus: 'Idle',
        updatedAt: 0
      },
      toggleTelemetryHud: () => {},
      refreshNetworkDiagnostics: async () => null,
      dynamicIslandMode: 'auto',
      liveUpdateDiagnostics: {
        sdkInt: 0,
        canPostNotifications: false,
        canPostPromotedNotifications: false,
        hasPromotableCharacteristics: false,
        isActuallyPromoted: false,
        canDrawOverlays: false,
        activeMode: 'NOTIFICATION_ONLY',
        dynamicIslandMode: 'auto',
        lastError: null
      },
      setDynamicIslandMode: async () => {},
      openLiveUpdatesSettings: async () => {},
      requestOverlayPermission: async () => {}
    };
  }
  return context;
}
