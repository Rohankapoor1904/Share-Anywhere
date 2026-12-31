if (!process.env.UV_THREADPOOL_SIZE) process.env.UV_THREADPOOL_SIZE = '16';
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile, execFileSync } = require('child_process');
const { generateQrSvg } = require('./qr-svg');
const { WifiJoiner } = require('./wifi-join');
const { OfflinePcSession } = require('./offline-session');

/**
 * Read the operating system clipboard as text.
 * @returns {string}
 */
function getSystemClipboard() {
  try {
    if (process.platform === 'win32') {
      return execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Get-Clipboard'], {
        encoding: 'utf8',
        timeout: 3000,
        windowsHide: true
      }).replace(/\r\n$/, '');
    }
    if (process.platform === 'darwin') {
      return execFileSync('pbpaste', { encoding: 'utf8', timeout: 3000 });
    }
    return execFileSync('xclip', ['-selection', 'clipboard', '-o'], { encoding: 'utf8', timeout: 3000 });
  } catch (err) {
    return '';
  }
}

function getSystemClipboardAsync() {
  return new Promise((resolve) => {
    const cb = (err, stdout) => {
      if (err || typeof stdout !== 'string') return resolve('');
      resolve(stdout.replace(/\r\n$/, ''));
    };
    if (process.platform === 'win32') {
      execFile('powershell.exe', ['-NoProfile', '-Command', 'Get-Clipboard'], {
        encoding: 'utf8',
        timeout: 3000,
        windowsHide: true
      }, cb);
    } else if (process.platform === 'darwin') {
      execFile('pbpaste', { encoding: 'utf8', timeout: 3000 }, cb);
    } else {
      execFile('xclip', ['-selection', 'clipboard', '-o'], { encoding: 'utf8', timeout: 3000 }, cb);
    }
  });
}

/**
 * Write text to the operating system clipboard.
 * @param {string} text
 * @returns {boolean}
 */
function setSystemClipboard(text) {
  try {
    if (process.platform === 'win32') {
      // clip.exe reads stdin; passing via stdin avoids shell-injection from clipboard content.
      execFileSync('clip.exe', [], { input: String(text), encoding: 'utf8' });
      return true;
    }
    if (process.platform === 'darwin') {
      execFileSync('pbcopy', [], { input: String(text), encoding: 'utf8' });
      return true;
    }
    execFileSync('xclip', ['-selection', 'clipboard'], { input: String(text), encoding: 'utf8' });
    return true;
  } catch (err) {
    return false;
  }
}

const { TransferGateway } = require('../../nodejs-assets/nodejs-project/transfer-gateway');
const { LocalSendGateway } = require('../../nodejs-assets/nodejs-project/localsend-gateway');
const protocol = require('../../nodejs-assets/nodejs-project/protocol');
const {
  DeviceInfo,
  SessionRequest,
  FileDescriptor,
  CommitRequest
} = require('../../nodejs-assets/nodejs-project/models');
const fsService = require('../../nodejs-assets/nodejs-project/fs-service');

const CONTROL_COOKIE = 'localshare_control';
const CONTROL_TOKEN_HEADER = 'x-localshare-control-token';
const MAX_JSON_BODY_BYTES = 4 * 1024 * 1024;
// Bound the renderer-controlled allowlist so a stuck page cannot grow it forever.
const MAX_ALLOWED_SEND_PATHS = 2048;

/**
 * Constant-time string comparison.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

/**
 * Report an expected, non-fatal error (an unreachable host during a subnet sweep,
 * a best-effort registration). Printed only with LOCALSHARE_DEBUG.
 * @param {string} context
 * @param {any} err
 */
function logIgnored(context, err) {
  if (process.env.LOCALSHARE_DEBUG) {
    console.warn(`[DesktopEngine] ${context}:`, err && err.message ? err.message : err);
  }
}

const DESKTOP_HTTP_PORT = 53319;
const TRANSFER_PORT = 53318;
const LOCALSEND_PORT = 53317;

/**
 * Normalize an IP so IPv4-mapped IPv6 addresses (`::ffff:10.0.0.5`) compare equal
 * to their plain IPv4 form. Sockets report remote peers in the mapped form on
 * dual-stack listeners, which previously defeated every local-IP self check.
 * @param {string} ip
 * @returns {string}
 */
function normalizeIp(ip) {
  if (!ip || typeof ip !== 'string') return '';
  let value = ip.trim().toLowerCase();
  if (value.startsWith('[') && value.endsWith(']')) {
    value = value.slice(1, -1);
  }
  if (value.startsWith('::ffff:')) {
    value = value.slice(7);
  }
  return value;
}

function getAllLocalIps() {
  const ips = new Set(['127.0.0.1', '0.0.0.0', '::1', '::']);
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name] || []) {
      if (iface.address) {
        ips.add(normalizeIp(iface.address));
      }
    }
  }
  return ips;
}

function getPrimaryLocalIp() {
  const interfaces = os.networkInterfaces();
  const candidates = [];
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name] || []) {
      if (iface.family !== 'IPv4' || iface.internal || !iface.address) continue;
      let score = 0;
      const lower = name.toLowerCase();
      if (/vethernet|wsl|hyper-v|virtual|vmware|vbox|docker|tunnel|loopback|zerotier|tailscale|hamachi/.test(lower)) {
        score -= 100;
      }
      if (/wi-fi|wifi|wlan|wireless/.test(lower)) score += 60;
      else if (/ethernet|eth|en0/.test(lower)) score += 40;
      if (iface.address.startsWith('192.168.')) score += 30;
      else if (iface.address.startsWith('10.')) score += 20;
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(iface.address)) score += 5;
      candidates.push({ address: iface.address, score });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates.length > 0 ? candidates[0].address : '127.0.0.1';
}

class DesktopEngine {
  constructor(options = {}) {
    this.clipboardAdapter = options.clipboardAdapter || null;
    // Separate agents prevent gallery thumbnails / long streams from starving keep-alive pings.
    this.controlAgent = new http.Agent({ keepAlive: true, keepAliveMsecs: 10000, maxSockets: 8 });
    this.mediaAgent = new http.Agent({ keepAlive: true, keepAliveMsecs: 10000, maxSockets: 6 });
    this.transferAgent = new http.Agent({ keepAlive: true, keepAliveMsecs: 10000, maxSockets: 8 });
    this.httpAgent = this.controlAgent;
    this.connectedPeer = null;
    this.liveClipboardEnabled = true;
    this.lastClipboardHash = null;
    this.lastPolledClipboardText = null;
    this.isPollingClipboard = false;
    this.clipboardPollInterval = null;
    this.clipboardHistory = [];
    // Saved state: this PC's identity, last peer, settings and remembered pairings.
    this.stateFile = options.stateFile || path.join(os.homedir(), '.localshare-state.json');
    this.state = this.loadState();
    this.autoReconnect = this.state.autoReconnect !== false;
    this.keepAlive = this.state.keepAlive !== false;
    this.runInBackground = this.state.runInBackground !== false;
    // Files from paired devices are accepted without a prompt unless turned off in Settings.
    this.autoAcceptPaired = this.state.autoAcceptPaired !== false;
    this.userDisconnected = false;
    this.keepAliveInterval = null;
    this.missedPings = 0;
    this.onSettingsChanged = null;
    this.onLiveStateChanged = null;
    this.lastConnectedPeer = this.state.lastConnectedPeer || null;
    this.pairingCode = String(crypto.randomInt(100000, 1000000));
    // Per-launch secret for the local control API; only this app's own window holds it.
    this.controlToken = crypto.randomBytes(32).toString('hex');

    this.localIp = getPrimaryLocalIp();
    this.localIps = getAllLocalIps();
    this.hostname = os.hostname() || 'Windows-PC';
    // Stable across launches, so paired phones recognise this PC after a restart.
    if (typeof this.state.deviceId === 'string' && /^pc-[0-9a-f]{8,32}$/.test(this.state.deviceId)) {
      this.deviceId = this.state.deviceId;
    } else {
      this.deviceId = `pc-${crypto.randomBytes(8).toString('hex')}`;
      this.state.deviceId = this.deviceId;
      this.saveState();
    }
    this.fingerprint = crypto.createHash('sha256').update(this.deviceId + this.hostname).digest('hex').toUpperCase();

    // Default downloads folder
    this.storageDir = path.join(os.homedir(), 'Downloads', 'LocalShare');
    if (!fs.existsSync(this.storageDir)) {
      fs.mkdirSync(this.storageDir, { recursive: true });
    }

    const savedDisplayName = typeof this.state.displayName === 'string'
      ? this.state.displayName.replace(/[\u0000-\u001f]/g, '').trim().slice(0, 48)
      : '';
    this.selfDevice = new DeviceInfo({
      deviceId: this.deviceId,
      displayName: savedDisplayName || `${this.hostname} (PC)`,
      address: this.localIp,
      port: TRANSFER_PORT,
      fingerprint: this.fingerprint,
      platform: 'desktop'
    });

    this.peers = new Map();
    this.transfers = [];
    this.sseClients = new Set();
    this.isScanning = false;
    /**
     * Canonical paths the user explicitly selected in the native dialog or
     * dropped onto the window. `/api/send` may only read from this set.
     * @type {Set<string>}
     */
    this.allowedSendPaths = new Set();
    /** @type {Map<string, (accepted: boolean) => void>} */
    this.pendingRequests = new Map();
    /** @type {Map<string, { resolve: (accepted: boolean) => void, timer: NodeJS.Timeout }>} */
    this.pendingApprovals = new Map();
    this.requestSeq = 0;
    /** @type {Map<string, string>} Tokens this PC handed to peers it connected to. */
    this.issuedPeerTokens = new Map();
    /** @type {Map<string, string>} Access tokens peers handed to this PC. */
    this.peerAccessTokens = new Map();
    if (this.state && this.state.peerAccessTokens && typeof this.state.peerAccessTokens === 'object') {
      for (const [k, v] of Object.entries(this.state.peerAccessTokens)) {
        if (typeof v === 'string' && v) this.peerAccessTokens.set(k, v);
      }
    }

    /**
     * Optional hook invoked whenever a peer asks to send files. The Electron main
     * process uses it to raise an OS notification and focus the window, so the
     * approval prompt is discoverable when the app is not in the foreground.
     * @type {((payload: object) => void) | null}
     */
    this.onIncomingRequest = null;
    /** Optional hook when a paired device's transfer is accepted without a prompt. */
    this.onAutoAccepted = null;

    this.transferGateway = null;
    this.localsendGateway = null;
    this.controlServer = null;
    this.controlPort = DESKTOP_HTTP_PORT;
    this.discoveryInterval = null;

    // "Connect without Wi-Fi": BLE handshake (renderer) + joining the phone's hotspot.
    this.offlineSession = new OfflinePcSession({
      selfDevice: this.selfDevice,
      joiner: options.wifiJoiner || new WifiJoiner(),
      connect: async (peer) => {
        this.upsertPeerRecord(peer);
        return this.connectToLivePeer(peer);
      },
      onState: (state) => this.broadcastEvent('offline_state', state)
    });
  }

  getClipboardText() {
    return this.clipboardAdapter ? this.clipboardAdapter.readText() : getSystemClipboard();
  }

  async getClipboardTextAsync() {
    if (this.clipboardAdapter) return this.clipboardAdapter.readText();
    return getSystemClipboardAsync();
  }

  peerTokenKeys(peerOrIp, port = 53318) {
    const keys = [];
    if (peerOrIp && typeof peerOrIp === 'object') {
      if (peerOrIp.deviceId) keys.push(`id:${peerOrIp.deviceId}`);
      if (peerOrIp.address) {
        keys.push(`addr:${normalizeIp(peerOrIp.address)}:${peerOrIp.port || 53318}`);
      }
    } else if (typeof peerOrIp === 'string' && peerOrIp) {
      const ip = normalizeIp(peerOrIp);
      const parsedPort = parseInt(String(port), 10) || 53318;
      const matched = this.peers && Array.from(this.peers.values()).find(
        (p) => normalizeIp(p.address) === ip && (p.port || 53318) === parsedPort
      );
      if (matched && matched.deviceId) keys.push(`id:${matched.deviceId}`);
      keys.push(`addr:${ip}:${parsedPort}`);
    }
    return keys;
  }

  rememberPeerAccessToken(peer, token) {
    if (!peer) return;
    const keys = this.peerTokenKeys(peer);
    if (keys.length === 0) return;
    for (const k of keys) {
      if (token) this.peerAccessTokens.set(k, token);
      else this.peerAccessTokens.delete(k);
    }
    this.state.peerAccessTokens = Object.fromEntries(this.peerAccessTokens);
    this.saveState();
  }

  getPeerAccessToken(peerOrIp, port = 53318) {
    if (peerOrIp && typeof peerOrIp === 'object' && peerOrIp.accessToken) {
      return peerOrIp.accessToken;
    }
    for (const k of this.peerTokenKeys(peerOrIp, port)) {
      const tok = this.peerAccessTokens.get(k);
      if (tok) return tok;
    }
    return '';
  }

  getPeerAuthHeaders(peerOrIp, port = 53318) {
    const token = this.getPeerAccessToken(peerOrIp, port);
    return token ? { 'x-localshare-token': token } : {};
  }

  recordTransfer(entry) {
    const idx = entry && entry.id ? this.transfers.findIndex((t) => t.id === entry.id) : -1;
    if (idx >= 0) {
      this.transfers[idx] = { ...this.transfers[idx], ...entry };
      return this.transfers[idx];
    }
    this.transfers.unshift(entry);
    if (this.transfers.length > 100) {
      this.transfers.length = 100;
    }
    return entry;
  }

  setClipboardText(text) {
    return this.clipboardAdapter ? this.clipboardAdapter.writeText(text) : setSystemClipboard(text);
  }

  addClipboardHistory(text, hash, sender = 'local') {
    if (!text || typeof text !== 'string') return;
    const finalHash = hash || crypto.createHash('sha256').update(text).digest('hex');
    const entry = {
      text,
      hash: finalHash,
      sender,
      timestamp: Date.now()
    };
    this.clipboardHistory = this.clipboardHistory.filter((item) => item.hash !== finalHash);
    this.clipboardHistory.unshift(entry);
    if (this.clipboardHistory.length > 15) {
      this.clipboardHistory.pop();
    }
  }

  /**
   * Read the saved state file; a missing or unreadable file starts fresh.
   * @returns {object}
   */
  loadState() {
    try {
      if (fs.existsSync(this.stateFile)) {
        const data = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
        if (data && typeof data === 'object' && !Array.isArray(data)) return data;
      }
    } catch (err) {
      console.warn('Failed to read LocalShare state; starting fresh:', err.message);
    }
    return {};
  }

  /** Write the state file atomically (temp file + rename) so a crash can't corrupt it. */
  saveState() {
    try {
      const tmp = `${this.stateFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.stateFile);
    } catch (err) {
      console.warn('Failed to save LocalShare state:', err.message);
    }
  }

  saveLastConnectedPeer(peer) {
    if (!peer) return;
    this.lastConnectedPeer = {
      deviceId: peer.deviceId,
      displayName: peer.displayName,
      fingerprint: peer.fingerprint || '',
      address: peer.address,
      port: peer.port
    };
    this.state.lastConnectedPeer = this.lastConnectedPeer;
    this.state.autoReconnect = this.autoReconnect;
    this.saveState();
  }

  /**
   * Resolve a path to its real location so symlinks cannot point an approved
   * selection at a different file later.
   * @param {string} targetPath
   * @returns {string} Canonical path, or an empty string when it cannot be resolved.
   */
  canonicalSendPath(targetPath) {
    if (typeof targetPath !== 'string' || !targetPath) return '';
    try {
      return fs.realpathSync.native(path.resolve(targetPath));
    } catch (err) {
      logIgnored('resolve send path', err);
      return '';
    }
  }

  /**
   * Register files the user explicitly picked or dropped. Only regular files
   * are accepted; directories and missing paths are ignored.
   * @param {string[]} paths
   * @returns {string[]} Canonical paths that were added.
   */
  allowSendPaths(paths) {
    const added = [];
    for (const entry of Array.isArray(paths) ? paths : []) {
      const real = this.canonicalSendPath(entry);
      if (!real) continue;
      let stat;
      try {
        stat = fs.statSync(real);
      } catch (err) {
        logIgnored('stat send path', err);
        continue;
      }
      if (!stat.isFile()) continue;
      this.allowedSendPaths.add(real);
      added.push(real);
      if (this.allowedSendPaths.size > MAX_ALLOWED_SEND_PATHS) {
        const oldest = this.allowedSendPaths.values().next().value;
        this.allowedSendPaths.delete(oldest);
      }
    }
    return added;
  }

  /**
   * Return the canonical path when the user selected it, otherwise an empty string.
   * @param {string} targetPath
   * @returns {string}
   */
  resolveAllowedSendPath(targetPath) {
    const real = this.canonicalSendPath(targetPath);
    return real && this.allowedSendPaths.has(real) ? real : '';
  }

  /**
   * True when the path was selected by the user and still resolves to a file.
   * @param {string} targetPath
   * @returns {boolean}
   */
  isSendPathAllowed(targetPath) {
    return Boolean(this.resolveAllowedSendPath(targetPath));
  }

  async start() {
    // 1. Start Native Transfer Gateway (Port 53318 / fallback 53328)
    try {
      this.transferGateway = new TransferGateway({
        port: TRANSFER_PORT,
        storageDir: this.storageDir,
        selfDevice: this.selfDevice,
        clipboardAdapter: this.clipboardAdapter,
        onSessionRequest: async (req, ctx) => this.evaluateIncomingSession(req, ctx),
        pairedDevices: Array.isArray(this.state.pairedDevices) ? this.state.pairedDevices : [],
        onPairedDevicesChanged: (devices) => {
          this.state.pairedDevices = devices;
          this.saveState();
          this.broadcastEvent('paired_devices_changed', { count: devices.length });
        },
        // Phones pair with the code from the QR/PIN screen, or the user approves them.
        // Paired phones keep the existing "browse this PC's drives" feature.
        pairingCode: this.pairingCode,
        exposeDrives: true,
        onConnectRequest: async (peer) => this.requestIncomingApproval({ kind: 'connect', sender: peer, files: [] }),
        onProgress: (progress) => {
          let entry = this.transfers.find((t) => t.id === progress.sessionId);
          if (!entry) {
            entry = {
              id: progress.sessionId,
              peer: 'Remote Device',
              files: [progress.fileName],
              totalBytes: progress.totalBytes,
              bytesTransferred: progress.transferredBytes,
              progress: progress.totalBytes ? Math.min(99, Math.round((progress.transferredBytes / progress.totalBytes) * 100)) : 0,
              speed: progress.speed,
              status: 'transferring',
              direction: 'receive',
              startTime: Date.now()
            };
            this.recordTransfer(entry);
          } else {
            entry.bytesTransferred = progress.transferredBytes;
            entry.totalBytes = progress.totalBytes || entry.totalBytes;
            entry.progress = entry.totalBytes ? Math.min(99, Math.round((entry.bytesTransferred / entry.totalBytes) * 100)) : entry.progress;
            entry.speed = progress.speed;
            entry.status = 'transferring';
          }
          this.broadcastEvent('transfer_update', entry);
        },
        onFileReceived: (file) => {
          let entry = this.transfers.find((t) => t.id === file.sessionId);
          if (entry) {
            const sessionDone = file.remainingFiles === undefined || file.remainingFiles <= 0;
            if (sessionDone) {
              entry.status = 'completed';
              entry.progress = 100;
              entry.bytesTransferred = entry.totalBytes;
            }
            entry.savedPath = file.savedPath;
            this.broadcastEvent('transfer_update', entry);
          }
          this.broadcastEvent('received_updated', {
            name: file.fileName,
            path: file.savedPath,
            size: file.fileSize,
            lastModified: Date.now()
          });
        },
        onClipboardReceived: (clip) => {
          this.lastClipboardHash = clip.hash;
          this.addClipboardHistory(clip.text, clip.hash, 'remote');
          this.broadcastEvent('clipboard_sync', {
            text: clip.text,
            hash: clip.hash,
            sender: 'remote',
            history: this.clipboardHistory
          });
        },
        onLiveConnected: (peer, meta) => {
          this.userDisconnected = false;
          const merged = this.upsertPeerRecord(peer) || peer;
          const callbackToken = (meta && typeof meta.accessToken === 'string' && meta.accessToken) ||
            (peer && typeof peer.accessToken === 'string' ? peer.accessToken : '');
          if (callbackToken) {
            this.rememberPeerAccessToken(merged, callbackToken);
          }
          this.connectedPeer = merged;
          if (this.transferGateway) {
            this.transferGateway.connectedPeer = merged;
          }
          const currentText = this.getClipboardText();
          if (currentText) {
            this.lastClipboardHash = crypto.createHash('sha256').update(currentText).digest('hex');
          }
          this.saveLastConnectedPeer(merged);
          this.broadcastEvent('live_connected', { peer: this.connectedPeer });
          if (this.onLiveStateChanged) this.onLiveStateChanged(this.connectedPeer);
        },
        onLivePingRestore: (peerInfo) => {
          if (this.userDisconnected || this.connectedPeer) return;
          const match = this.lastConnectedPeer && peerInfo && peerInfo.deviceId === this.lastConnectedPeer.deviceId
            ? this.lastConnectedPeer
            : null;
          const candidate = match
            ? { ...match, address: peerInfo.address || match.address }
            : peerInfo;
          if (!candidate || !candidate.deviceId) return;
          const merged = this.upsertPeerRecord(candidate) || candidate;
          this.connectedPeer = merged;
          if (this.transferGateway) this.transferGateway.connectedPeer = merged;
          this.missedPings = 0;
          this.broadcastEvent('live_connected', { peer: this.connectedPeer });
          if (this.onLiveStateChanged) this.onLiveStateChanged(this.connectedPeer);
        },
        onLiveDisconnected: (meta) => {
          const wasHotspot = this.offlineSession.isHotspotPeer(this.connectedPeer);
          if (meta && meta.reason === 'peer') {
            this.userDisconnected = true;
          }
          this.connectedPeer = null;
          if (this.transferGateway) this.transferGateway.connectedPeer = null;
          this.broadcastEvent('live_disconnected', {});
          if (this.onLiveStateChanged) this.onLiveStateChanged(null);
          if (wasHotspot) {
            this.offlineSession.end().catch((err) => logIgnored('restore Wi-Fi after phone disconnect', err));
          }
        }
      });
      const bound = await this.transferGateway.start();
      if (bound && bound.port) {
        this.selfDevice.port = bound.port;
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn('TransferGateway start warning:', err.message);
    }

    // 2. Start LocalSend Gateway & Multicast (Port 53317 / fallback 53327)
    try {
      this.localsendGateway = new LocalSendGateway({
        port: LOCALSEND_PORT,
        storageDir: this.storageDir,
        alias: this.selfDevice.displayName,
        deviceType: 'desktop',
        fingerprint: this.fingerprint,
        onPeerFound: (peer) => this.handlePeerFound(peer),
        onUploadRequest: async (req) => this.requestIncomingApproval(req),
        onFileReceived: (file) => {
          let entry = this.transfers.find((t) => t.id === file.sessionId);
          if (entry) {
            entry.status = 'completed';
            entry.progress = 100;
            entry.bytesTransferred = entry.totalBytes;
            entry.savedPath = file.savedPath;
            this.broadcastEvent('transfer_update', entry);
          }
          this.broadcastEvent('received_updated', {
            name: file.fileName,
            path: file.savedPath,
            size: file.fileSize,
            lastModified: Date.now()
          });
        }
      });
      await this.localsendGateway.start();
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn('LocalSendGateway start warning:', err.message);
    }

    // 3. Start Desktop HTTP & Control Server (Port 53319 / fallback 53320)
    await this.startControlServer();

    // 4. Start background clipboard polling loop (non-blocking)
    this.clipboardPollInterval = setInterval(async () => {
      if (!this.connectedPeer || !this.liveClipboardEnabled || this.isPollingClipboard) return;
      this.isPollingClipboard = true;
      try {
        const text = await this.getClipboardTextAsync();
        if (!text || text === this.lastPolledClipboardText) return;
        this.lastPolledClipboardText = text;
        const hash = crypto.createHash('sha256').update(text).digest('hex');
        if (hash !== this.lastClipboardHash) {
          this.lastClipboardHash = hash;
          this.addClipboardHistory(text, hash, 'local');
          this.broadcastEvent('clipboard_sync', {
            text,
            hash,
            sender: 'local',
            history: this.clipboardHistory
          });
          this.remotePostJson(this.connectedPeer.address, this.connectedPeer.port, '/v1/clipboard', {
            text,
            hash,
            senderDeviceId: this.selfDevice.deviceId
          }).catch((err) => logIgnored('clipboard push', err));
        }
      } catch (err) {
        logIgnored('clipboard poll', err);
      } finally {
        this.isPollingClipboard = false;
      }
    }, 750);

    // Scan immediately
    this.scanSubnet();

    // Start periodic discovery sweep every 15 seconds while unconnected
    this.discoveryInterval = setInterval(() => {
      if (!this.connectedPeer) {
        this.scanSubnet();
      }
      this.pruneStalePeers();
    }, 15000);

    // 5. Keep-alive heartbeat & seamless auto-reconnect until explicit disconnect
    this._keepAliveInFlight = false;
    this.keepAliveInterval = setInterval(async () => {
      if (!this.keepAlive || this.userDisconnected || this._keepAliveInFlight) return;
      this._keepAliveInFlight = true;
      try {
        if (this.connectedPeer && this.connectedPeer.address) {
          const peer = this.connectedPeer;
          const pong = await this.httpGetFast(
            `http://${peer.address}:${peer.port || 53318}/v1/live/ping`,
            3000,
            this.getPeerAuthHeaders(peer)
          );
          if (pong && (pong.pong || pong.status === 'ok')) {
            this.missedPings = 0;
          } else {
            const hasActiveTransfer = this.transfers.some(
              (t) => t && (t.status === 'transferring' || t.status === 'connecting')
            );
            if (hasActiveTransfer) return;
            this.missedPings += 1;
            // Allow ~2 min grace (12 x 10s) so switching apps or brief Doze on mobile never drops the live link.
            if (this.missedPings >= 12 && this.connectedPeer === peer) {
              this.missedPings = 0;
              const wasHotspot = this.offlineSession.isHotspotPeer(peer);
              this.connectedPeer = null;
              if (this.transferGateway) this.transferGateway.connectedPeer = null;
              this.broadcastEvent('live_disconnected', { reason: 'timeout' });
              if (this.onLiveStateChanged) this.onLiveStateChanged(null);
              if (wasHotspot) {
                this.offlineSession.end().catch((err) => logIgnored('restore Wi-Fi after ping timeout', err));
              }
            }
          }
          return;
        }
        if (!this.connectedPeer && this.autoReconnect && this.lastConnectedPeer) {
          for (const peer of this.peers.values()) {
            const match = (this.lastConnectedPeer.deviceId && this.lastConnectedPeer.deviceId === peer.deviceId) ||
                          (this.lastConnectedPeer.fingerprint && this.lastConnectedPeer.fingerprint === peer.fingerprint);
            if (match) {
              await this.connectToLivePeer(peer).catch((err) => logIgnored('keep-alive reconnect', err));
              break;
            }
          }
        }
      } finally {
        this._keepAliveInFlight = false;
      }
    }, 10000);

    // eslint-disable-next-line no-console
    console.info(`=======================================================`);
    // eslint-disable-next-line no-console
    console.info(` LocalShare PC Desktop Engine is Active`);
    // eslint-disable-next-line no-console
    console.info(` Web UI:        http://127.0.0.1:${this.controlPort}/`);
    // eslint-disable-next-line no-console
    console.info(` LAN IP:        ${this.localIp}`);
    // eslint-disable-next-line no-console
    console.info(` Storage:       ${this.storageDir}`);
    // eslint-disable-next-line no-console
    console.info(` Transfer Port: ${TRANSFER_PORT} | LocalSend Port: ${LOCALSEND_PORT}`);
    // eslint-disable-next-line no-console
    console.info(`=======================================================`);
  }

  /**
   * True when an advertised peer is actually this machine.
   * @param {string} ip
   * @param {number} port
   * @param {string} fingerprint
   * @returns {boolean}
   */
  isSelfPeer(ip, port, fingerprint) {
    if (fingerprint && fingerprint === this.fingerprint) {
      return true;
    }
    this.localIps = getAllLocalIps();
    if (!this.localIps.has(normalizeIp(ip))) {
      return false;
    }
    return (
      port === LOCALSEND_PORT ||
      port === TRANSFER_PORT ||
      port === this.selfDevice.port ||
      port === undefined
    );
  }

  /**
   * Prompt the desktop UI for explicit approval before accepting an incoming
   * transfer. Broadcasts `incoming_request` and waits (up to 30s) for the user
   * to accept or decline via POST /api/respond-request.
   * @param {object} req - Session/upload request payload.
   * @returns {Promise<{ accepted: boolean, reason?: string }>}
   */
  requestIncomingApproval(req) {
    // LocalShare sessions carry `sessionId`; LocalSend prepare-upload does not,
    // so synthesize a stable key in that case.
    const sessionId = (req && req.sessionId) || `req-${Date.now()}-${this.requestSeq++}`;
    // LocalShare sessions carry `sender`; LocalSend prepare-upload carries `info`.
    const sender = (req && (req.sender || req.info)) || {};
    const files = (req && Array.isArray(req.files))
      ? req.files.map((f) => ({
        fileName: f.fileName || f.name || 'file',
        fileSize: f.fileSize || f.size || 0
      }))
      : Object.values((req && req.files) || {}).map((f) => ({
        fileName: f.fileName || f.name || 'file',
        fileSize: f.size || 0
      }));
    const totalBytes = files.reduce((acc, f) => acc + (f.fileSize || 0), 0);

    const payload = {
      requestId: sessionId,
      kind: (req && req.kind) || 'transfer',
      sessionId,
      senderName: sender.displayName || sender.alias || (req && req.alias) || 'Nearby Device',
      senderDeviceId: sender.deviceId || sender.fingerprint || (req && req.fingerprint) || '',
      files,
      fileCount: files.length,
      totalBytes,
      requestedAt: Date.now()
    };

    this.broadcastEvent('incoming_request', payload);

    if (this.onIncomingRequest) {
      try {
        this.onIncomingRequest(payload);
      } catch (err) {
        // A failing host hook must never block the approval gate.
        console.warn('Incoming-request hook failed:', err && err.message ? err.message : err);
      }
    }

    return new Promise((resolve) => {
      const settle = (accepted, reason) => {
        const entry = this.pendingApprovals.get(sessionId);
        if (entry) {
          clearTimeout(entry.timer);
          this.pendingApprovals.delete(sessionId);
        }
        this.broadcastEvent('incoming_request_closed', { requestId: sessionId, sessionId, accepted });
        resolve(accepted ? { accepted: true } : { accepted: false, reason });
      };

      const timer = setTimeout(() => settle(false, 'timeout'), 30000);
      this.pendingApprovals.set(sessionId, {
        resolve: (accepted) => settle(accepted, 'rejected_by_user'),
        timer
      });
    });
  }

  /**
   * Decide on an incoming transfer: paired devices are accepted straight away
   * (unless turned off in Settings); everyone else gets the approval prompt.
   * @param {object} req - Session request payload.
   * @param {{ paired?: boolean, pairedDevice?: object|null }} [ctx]
   * @returns {Promise<{ accepted: boolean, reason?: string }>}
   */
  async evaluateIncomingSession(req, ctx) {
    if (ctx && ctx.paired && this.autoAcceptPaired) {
      const files = req && Array.isArray(req.files) ? req.files : [];
      const sender = (ctx.pairedDevice && ctx.pairedDevice.displayName) ||
        (req && req.sender && req.sender.displayName) || 'A paired device';
      this.broadcastEvent('transfer_auto_accepted', {
        sessionId: req && req.sessionId,
        senderName: sender,
        fileCount: files.length,
        totalBytes: files.reduce((acc, f) => acc + (Number(f && f.fileSize) || 0), 0)
      });
      if (this.onAutoAccepted) {
        try {
          this.onAutoAccepted({ senderName: sender, fileCount: files.length });
        } catch (err) {
          console.warn('Auto-accept hook failed:', err && err.message ? err.message : err);
        }
      }
      return { accepted: true };
    }
    return this.requestIncomingApproval(req);
  }

  /**
   * Resolve a pending incoming-transfer prompt by session/request id.
   * @param {string} sessionId
   * @param {boolean} accepted
   * @returns {boolean} True if a pending request was resolved.
   */
  respondToRequest(sessionId, accepted) {
    const entry = this.pendingApprovals.get(sessionId);
    if (!entry) return false;
    entry.resolve(Boolean(accepted));
    return true;
  }

  /**
   * True when an advertised peer record (any shape) refers to this machine.
   * Centralizes the self checks so every insertion path applies them.
   * @param {object} peer
   * @returns {boolean}
   */
  isSelfRecord(peer) {
    if (!peer) return false;
    const ip = peer.ip || peer.address || '';
    const name = peer.alias || peer.displayName || '';
    if (peer.deviceId && peer.deviceId === this.deviceId) return true;
    if (peer.fingerprint && peer.fingerprint === this.fingerprint) return true;
    if (name && name === this.selfDevice.displayName) return true;
    if (name && this.localsendGateway && name === this.localsendGateway.alias) return true;
    this.localIps = getAllLocalIps();
    return this.localIps.has(normalizeIp(ip));
  }

  /**
   * Access token handed to a peer this PC connects to, so the peer can call back
   * (clipboard push, telemetry) on this PC's protected gateway routes.
   * @param {object} peer
   * @returns {string|undefined}
   */
  peerAccessToken(peer) {
    if (!this.transferGateway) return undefined;
    const key = (peer && (peer.deviceId || peer.address)) || '';
    const existing = this.issuedPeerTokens.get(key);
    if (existing && this.transferGateway.hasAccessToken(existing)) return existing;
    // This PC's user chose to connect to this device, so it counts as paired.
    const token = this.transferGateway.issueAccessToken({
      deviceId: peer && peer.deviceId,
      displayName: peer && peer.displayName,
      platform: peer && peer.platform
    }, { remember: true });
    this.issuedPeerTokens.set(key, token);
    return token;
  }

  /**
   * Update this PC's advertised display name and persist it.
   * @param {string} rawName
   * @returns {string|null}
   */
  setDisplayName(rawName) {
    if (typeof rawName !== 'string') return null;
    const clean = rawName.replace(/[\u0000-\u001f]/g, '').trim().slice(0, 48);
    if (!clean) return null;
    this.selfDevice.displayName = clean;
    this.state.displayName = clean;
    this.saveState();
    if (this.localsendGateway) {
      this.localsendGateway.alias = clean;
      if (typeof this.localsendGateway.broadcastAnnouncement === 'function') {
        this.localsendGateway.broadcastAnnouncement();
      }
    }
    this.broadcastEvent('self_updated', { displayName: clean });
    return clean;
  }

  /**
   * Disconnect the active live peer and restore Wi-Fi if connected via offline hotspot.
   */
  disconnectLivePeer() {
    this.userDisconnected = true;
    const wasHotspot = this.offlineSession.isHotspotPeer(this.connectedPeer);
    if (this.connectedPeer) {
      this.remotePostJson(this.connectedPeer.address, this.connectedPeer.port, '/v1/live/disconnect', {
        deviceId: this.selfDevice.deviceId
      }).catch((err) => logIgnored('live disconnect notify', err));
    }
    this.connectedPeer = null;
    if (this.transferGateway) {
      this.transferGateway.connectedPeer = null;
    }
    this.broadcastEvent('live_disconnected', {});
    if (this.onLiveStateChanged) this.onLiveStateChanged(null);
    if (wasHotspot) {
      this.offlineSession.end().catch((err) => logIgnored('restore Wi-Fi after disconnect', err));
    }
  }

  /**
   * Find an existing key in `this.peers` referring to the same physical device.
   * Prevents the same phone from appearing twice (e.g. 53318 vs 53317, fingerprint vs deviceId, or manual IP).
   * @param {{ id?: string, deviceId?: string, fingerprint?: string, address?: string }} criteria
   * @returns {string|null}
   */
  findMatchingPeerKey({ id, deviceId, fingerprint, address }) {
    if (id && this.peers.has(id)) return id;
    const normIp = normalizeIp(address);
    for (const [key, p] of this.peers.entries()) {
      if (deviceId && (key === deviceId || p.deviceId === deviceId || p.rawDeviceId === deviceId)) return key;
      if (fingerprint && p.fingerprint && p.fingerprint === fingerprint) return key;
      if (normIp && normalizeIp(p.address) === normIp) return key;
    }
    return null;
  }

  /**
   * Insert or merge a peer record (used by live connect, offline hotspot, and manual IP).
   * @param {object} peer
   * @returns {object|null}
   */
  upsertPeerRecord(peer) {
    if (!peer) return null;
    const peerIp = normalizeIp(peer.ip || peer.address);
    if (!peerIp || this.isSelfRecord({ ...peer, address: peerIp })) return null;
    const id = peer.fingerprint || peer.deviceId || `${peerIp}:${peer.port || 53318}`;
    const matchKey = this.findMatchingPeerKey({
      id,
      deviceId: peer.deviceId,
      fingerprint: peer.fingerprint,
      address: peerIp
    });
    const existing = matchKey ? this.peers.get(matchKey) : null;
    const incomingPort = Number(peer.port) || (existing ? existing.port : 53318);
    const incomingPlatform = peer.deviceType || peer.platform || (existing ? existing.platform : 'mobile');
    const isIncomingLocalSend = incomingPlatform === 'localsend' || incomingPort === LOCALSEND_PORT;
    const isExistingLocalShare = Boolean(existing && existing.platform !== 'localsend' && existing.port !== LOCALSEND_PORT);

    // LocalShare (53318) supports live link, remote FS, and streaming; never downgrade it to LocalSend (53317).
    if (existing && isExistingLocalShare && isIncomingLocalSend) {
      const merged = {
        ...existing,
        fingerprint: existing.fingerprint || peer.fingerprint || '',
        rawDeviceId: existing.rawDeviceId || peer.deviceId || '',
        lastSeen: Date.now()
      };
      this.peers.set(matchKey, merged);
      return merged;
    }

    const incomingName = peer.alias || peer.displayName || '';
    const keepExistingName = existing && existing.displayName && !existing.displayName.startsWith('Device (') &&
      (!incomingName || incomingName.startsWith('Device ('));
    const targetKey = matchKey && !isExistingLocalShare && !isIncomingLocalSend ? id : (matchKey || id);
    if (matchKey && matchKey !== targetKey) {
      this.peers.delete(matchKey);
    }

    const updated = {
      deviceId: targetKey,
      rawDeviceId: peer.deviceId || (existing && existing.rawDeviceId) || '',
      displayName: keepExistingName ? existing.displayName : (incomingName || (existing && existing.displayName) || `Device (${peerIp})`),
      address: peerIp,
      port: incomingPort,
      platform: incomingPlatform,
      fingerprint: peer.fingerprint || (existing && existing.fingerprint) || '',
      viaHotspot: Boolean(peer.viaHotspot || (existing && existing.viaHotspot)),
      lastSeen: Date.now()
    };
    this.peers.set(targetKey, updated);
    if (!existing) {
      this.broadcastEvent('peer_found', updated);
    }
    return updated;
  }

  handlePeerFound(peer) {
    if (!peer) return;
    const peerIp = normalizeIp(peer.ip || peer.address);
    if (!peerIp) return;

    // Strictly ignore self by deviceId, fingerprint, displayName, LocalSend alias,
    // or any local interface IP (including IPv4-mapped IPv6 forms).
    if (this.isSelfRecord(peer)) {
      return;
    }

    const id = peer.fingerprint || peer.deviceId || `${peerIp}:${peer.port || 53318}`;
    const matchKey = this.findMatchingPeerKey({
      id,
      deviceId: peer.deviceId,
      fingerprint: peer.fingerprint,
      address: peerIp
    });
    const existing = matchKey ? this.peers.get(matchKey) : null;
    const peerName = peer.alias || peer.displayName || '';
    const incomingPort = peer.port || 53317;
    const incomingPlatform = peer.deviceType || peer.platform || 'mobile';
    const isIncomingLocalSend = incomingPlatform === 'localsend' || incomingPort === LOCALSEND_PORT;
    const isExistingLocalShare = Boolean(existing && existing.platform !== 'localsend' && existing.port !== LOCALSEND_PORT);

    if (existing && isExistingLocalShare && isIncomingLocalSend) {
      this.peers.set(matchKey, {
        ...existing,
        fingerprint: existing.fingerprint || peer.fingerprint || '',
        rawDeviceId: existing.rawDeviceId || peer.deviceId || '',
        lastSeen: Date.now()
      });
      return;
    }

    if (matchKey && matchKey !== id) {
      this.peers.delete(matchKey);
    }

    const updated = {
      deviceId: id,
      rawDeviceId: peer.deviceId || (existing && existing.rawDeviceId) || '',
      displayName: peerName || (existing && existing.displayName) || `Device (${peerIp})`,
      address: peerIp,
      port: incomingPort,
      platform: incomingPlatform,
      fingerprint: peer.fingerprint || (existing && existing.fingerprint) || '',
      lastSeen: Date.now()
    };

    this.peers.set(id, updated);
    if (!existing) {
      this.broadcastEvent('peer_found', updated);
    }

    if (this.autoReconnect && this.keepAlive && !this.userDisconnected && !this.connectedPeer && this.lastConnectedPeer) {
      const match = (this.lastConnectedPeer.deviceId && (this.lastConnectedPeer.deviceId === updated.deviceId || this.lastConnectedPeer.deviceId === updated.rawDeviceId)) ||
                    (this.lastConnectedPeer.fingerprint && this.lastConnectedPeer.fingerprint === updated.fingerprint);
      if (match) {
        this.connectToLivePeer(updated).catch((err) => logIgnored('auto-reconnect', err));
      }
    }
  }

  async connectToLivePeer(peer) {
    if (!peer || !peer.address) return null;
    this.localIp = getPrimaryLocalIp();
    if (this.selfDevice) this.selfDevice.address = this.localIp;
    try {
      const connectRes = await this.remotePostJson(peer.address, peer.port || 53318, '/v1/live/connect', {
        deviceId: this.selfDevice.deviceId,
        displayName: this.selfDevice.displayName,
        // On the phone's hotspot this PC has a new address; an empty one makes the
        // phone use the address the request came from.
        address: peer.viaHotspot ? '' : this.localIp,
        port: this.selfDevice.port,
        platform: 'desktop',
        accessToken: this.peerAccessToken(peer),
        clipboardSync: true
      }, this.getPeerAuthHeaders(peer), 40000);
      if (connectRes.statusCode === 401 || connectRes.statusCode === 403) {
        this.rememberPeerAccessToken(peer, '');
      }
      if (connectRes.statusCode === 200) {
        if (connectRes.body && typeof connectRes.body.accessToken === 'string' && connectRes.body.accessToken) {
          this.rememberPeerAccessToken(peer, connectRes.body.accessToken);
        }
        this.userDisconnected = false;
        this.missedPings = 0;
        this.connectedPeer = peer;
        if (this.transferGateway) {
          this.transferGateway.connectedPeer = peer;
        }
        if (connectRes.body && connectRes.body.currentClipboard) {
          const incoming = connectRes.body.currentClipboard;
          this.lastClipboardHash = crypto.createHash('sha256').update(incoming).digest('hex');
          this.setClipboardText(incoming);
          this.addClipboardHistory(incoming, this.lastClipboardHash, 'remote');
        }
        this.saveLastConnectedPeer(peer);
        this.broadcastEvent('live_connected', { peer: this.connectedPeer });
        if (this.onLiveStateChanged) this.onLiveStateChanged(this.connectedPeer);
        return { connected: true, peer: this.connectedPeer };
      }
    } catch (err) {
      logIgnored(`live connect ${peer.address}`, err);
    }
    return null;
  }

  isSafeProxyTarget(ip, port) {
    const p = Number(port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) return false;
    if (p === this.controlPort) return false;
    if (net.isIP(ip) === 0) return false;
    // Allow explicitly connected or discovered peers (including loopback in tests).
    if (this.connectedPeer && this.connectedPeer.address === ip) return true;
    for (const peer of this.peers.values()) {
      if (peer.address === ip) return true;
    }
    // Block cloud metadata endpoint.
    if (ip === '169.254.169.254') return false;
    return true;
  }

  httpGetFast(targetUrl, timeoutMs = 800, headers = {}) {
    return new Promise((resolve) => {
      const u = new URL(targetUrl);
      const req = http.get({
        hostname: u.hostname,
        port: u.port,
        path: `${u.pathname}${u.search}`,
        agent: this.controlAgent,
        headers,
        timeout: timeoutMs
      }, (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          resolve(null);
          return;
        }
        let body = '';
        let received = 0;
        const maxBytes = 4 * 1024 * 1024;
        res.on('data', (d) => {
          received += d.length;
          if (received > maxBytes) {
            req.destroy();
            resolve(null);
            return;
          }
          body += d;
        });
        res.on('end', () => {
          try {
            resolve(JSON.parse(body));
          } catch (_e) {
            resolve(null);
          }
        });
        res.on('error', () => resolve(null));
      });
      req.on('timeout', () => {
        req.destroy();
        resolve(null);
      });
      req.on('error', () => {
        resolve(null);
      });
    });
  }

  async probeSingleIp(ip) {
    // Never probe our own machine; avoids surfacing this PC's own gateways as peers
    if (this.localIps.has(ip)) return;

    const probeLocalShare = async () => {
      for (const candidatePort of [53318, 53328]) {
        try {
          const lsInfo = await this.httpGetFast(`http://${ip}:${candidatePort}/v1/info`, 350);
          if (lsInfo && (lsInfo.deviceId || lsInfo.fingerprint) && !this.isSelfPeer(ip, lsInfo.port || candidatePort, lsInfo.fingerprint)) {
            this.handlePeerFound({
              deviceId: lsInfo.deviceId || `ls-${ip}`,
              displayName: lsInfo.displayName || `Device (${ip})`,
              ip,
              port: lsInfo.port || candidatePort,
              deviceType: lsInfo.platform || 'mobile',
              fingerprint: lsInfo.fingerprint || '',
              alias: lsInfo.displayName
            });
            break;
          }
        } catch (err) {
          logIgnored(`probe ${ip}:${candidatePort}`, err);
        }
      }
    };

    const probeLocalSend = async () => {
      try {
        const sendInfo = await this.httpGetFast(`http://${ip}:53317/api/localsend/v2/info`, 350);
        if (sendInfo && sendInfo.alias && !this.isSelfPeer(ip, sendInfo.port || 53317, sendInfo.fingerprint)) {
          this.handlePeerFound({
            deviceId: sendInfo.fingerprint || `localsend-${ip}`,
            displayName: sendInfo.alias,
            ip,
            port: sendInfo.port || 53317,
            deviceType: sendInfo.deviceType || 'mobile',
            fingerprint: sendInfo.fingerprint || '',
            alias: sendInfo.alias
          });
          this.registerWithPeer(ip, sendInfo.port || 53317).catch((err) => logIgnored(`register with ${ip}`, err));
        }
      } catch (err) {
        logIgnored(`probe ${ip}`, err);
      }
    };

    await Promise.all([probeLocalShare(), probeLocalSend()]);
  }

  async registerWithPeer(ip, port) {
    try {
      const body = JSON.stringify({
        alias: this.selfDevice.displayName,
        version: '2.2',
        deviceModel: 'PC',
        deviceType: 'desktop',
        fingerprint: this.fingerprint,
        port: this.selfDevice.port,
        protocol: 'http',
        download: true
      });
      await this.httpRequest({
        hostname: ip,
        port,
        path: '/api/localsend/v2/register',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        timeout: 1000
      }, body);
    } catch (err) {
      // Best-effort registration
      logIgnored(`register with ${ip}`, err);
    }
  }

  pruneStalePeers() {
    const cutoff = Date.now() - (protocol.kPeerStaleMs || 45000);
    let removed = false;
    for (const [key, peer] of this.peers.entries()) {
      if (this.connectedPeer && (this.connectedPeer.deviceId === peer.deviceId || this.connectedPeer.address === peer.address)) {
        continue;
      }
      if ((peer.lastSeen || 0) < cutoff) {
        this.peers.delete(key);
        removed = true;
      }
    }
    if (removed) {
      this.broadcastEvent('peer_lost', {});
    }
  }

  async probeSubnet() {
    const interfaces = os.networkInterfaces();
    const prefixes = new Set();

    for (const name of Object.keys(interfaces)) {
      if (/vethernet|wsl|hyper-v|virtual|vmware|vbox|docker|tunnel|loopback|zerotier|tailscale|hamachi|wireguard|^wg\d|openvpn|\btun\d|\btap\d|warp|mullvad|proton|nord|^veth|^br-/i.test(name)) {
        continue;
      }
      for (const iface of interfaces[name]) {
        if (iface.family === 'IPv4' && !iface.internal) {
          const parts = iface.address.split('.');
          if (parts.length === 4) {
            prefixes.add(`${parts[0]}.${parts[1]}.${parts[2]}.`);
          }
        }
      }
    }

    if (prefixes.size === 0) {
      prefixes.add('192.168.1.');
    }

    this.localIps = getAllLocalIps();

    // Probe the last-connected device immediately before sweeping the subnet.
    if (this.lastConnectedPeer && this.lastConnectedPeer.address && !this.localIps.has(this.lastConnectedPeer.address)) {
      await this.probeSingleIp(this.lastConnectedPeer.address);
    }

    for (const prefix of prefixes) {
      const ips = [];
      for (let i = 1; i <= 254; i++) {
        const ip = `${prefix}${i}`;
        if (!this.localIps.has(ip) && (!this.lastConnectedPeer || ip !== this.lastConnectedPeer.address)) {
          ips.push(ip);
        }
      }

      // Concurrently probe in batches of 48 for fast discovery (~1.9s full sweep).
      const batchSize = 48;
      for (let i = 0; i < ips.length; i += batchSize) {
        const batch = ips.slice(i, i + batchSize);
        await Promise.all(batch.map((ip) => this.probeSingleIp(ip)));
      }
    }
  }

  async scanSubnet() {
    if (this.isScanning) return;
    this.isScanning = true;
    const nextLocalIp = getPrimaryLocalIp();
    if (nextLocalIp && nextLocalIp !== this.localIp) {
      this.localIp = nextLocalIp;
      if (this.selfDevice) this.selfDevice.address = nextLocalIp;
      this.broadcastEvent('self_updated', { address: nextLocalIp });
    }
    this.broadcastEvent('scan_state', { scanning: true });

    if (this.localsendGateway && typeof this.localsendGateway.broadcastAnnouncement === 'function') {
      this.localsendGateway.broadcastAnnouncement();
    }

    try {
      await this.probeSubnet();
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn('Subnet probe warning:', err);
    } finally {
      this.isScanning = false;
      this.broadcastEvent('scan_state', { scanning: false });
    }
  }

  broadcastEvent(type, data) {
    const payload = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of this.sseClients) {
      try {
        client.write(payload);
      } catch (_err) {
        this.sseClients.delete(client);
      }
    }
  }

  /**
   * URL the app window loads. It carries the control token once; the server
   * swaps it for an HttpOnly cookie and redirects to "/".
   * @returns {string}
   */
  getControlUrl() {
    return `http://127.0.0.1:${this.controlPort}/?token=${this.controlToken}`;
  }

  /**
   * Only loopback Host headers are accepted, which blocks DNS-rebinding pages.
   * @param {string|undefined} host
   * @returns {boolean}
   */
  isAllowedControlHost(host) {
    const value = String(host || '').toLowerCase();
    return value === `127.0.0.1:${this.controlPort}` || value === `localhost:${this.controlPort}`;
  }

  /**
   * @param {import('http').IncomingMessage} req
   * @returns {boolean}
   */
  hasControlAuth(req) {
    const header = req.headers[CONTROL_TOKEN_HEADER];
    if (typeof header === 'string' && safeEqual(header, this.controlToken)) return true;
    for (const part of String(req.headers.cookie || '').split(';')) {
      const eq = part.indexOf('=');
      if (eq > 0 && part.slice(0, eq).trim() === CONTROL_COOKIE &&
          safeEqual(part.slice(eq + 1).trim(), this.controlToken)) {
        return true;
      }
    }
    return false;
  }

  /**
   * @param {string} target
   * @returns {(err: any) => void}
   */
  openReporter(target) {
    return (err) => {
      // explorer.exe exits with code 1 even when it opened the item.
      if (err && !(process.platform === 'win32' && err.code === 1)) {
        console.warn('Failed to open path:', target, err.message);
      }
    };
  }

  /**
   * Open a folder in the OS file manager, without a shell.
   * @param {string} dir
   */
  openFolder(dir) {
    const report = this.openReporter(dir);
    if (process.platform === 'win32') {
      execFile('explorer.exe', [dir], report);
    } else if (process.platform === 'darwin') {
      execFile('open', [dir], report);
    } else {
      execFile('xdg-open', [dir], report);
    }
  }

  /**
   * Reveal (select) a file in the OS file manager. Received files are never
   * executed, so a peer cannot get a script run by sending it.
   * @param {string} target
   */
  revealInFolder(target) {
    const report = this.openReporter(target);
    if (process.platform === 'win32') {
      execFile('explorer.exe', [`/select,"${target}"`], { windowsVerbatimArguments: true }, report);
    } else if (process.platform === 'darwin') {
      execFile('open', ['-R', target], report);
    } else {
      execFile('xdg-open', [path.dirname(target)], report);
    }
  }

  async startControlServer() {
    const publicDir = path.join(__dirname, '..', 'public');

    const handleControlRequest = async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const pathname = url.pathname;
      const method = req.method.toUpperCase();

      // This API can send any local file, read the clipboard and approve transfers,
      // so it answers only this app's own window: loopback Host (blocks DNS
      // rebinding), no CORS headers (blocks other websites), and the per-launch token.
      if (!this.isAllowedControlHost(req.headers.host)) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('Forbidden');
        return;
      }

      if (method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      const queryToken = url.searchParams.get('token');
      if (queryToken !== null) {
        if (!safeEqual(queryToken, this.controlToken)) {
          res.writeHead(403, { 'Content-Type': 'text/plain' });
          res.end('Invalid token');
          return;
        }
        res.writeHead(302, {
          'Set-Cookie': `${CONTROL_COOKIE}=${this.controlToken}; HttpOnly; SameSite=Strict; Path=/`,
          'Cache-Control': 'no-store',
          Location: '/'
        });
        res.end();
        return;
      }

      if ((pathname.startsWith('/api/') || pathname === '/events') && !this.hasControlAuth(req)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }

      // API Endpoints
      if (pathname === '/api/self' && method === 'GET') {
        const currentIp = getPrimaryLocalIp();
        if (currentIp) {
          this.localIp = currentIp;
          if (this.selfDevice) this.selfDevice.address = currentIp;
        }
        const qrPayload = JSON.stringify({
          address: this.localIp,
          port: this.selfDevice.port,
          deviceId: this.selfDevice.deviceId,
          displayName: this.selfDevice.displayName,
          fingerprint: this.fingerprint,
          code: this.pairingCode
        });
        let qrSvg = '';
        try {
          qrSvg = generateQrSvg(qrPayload, {
            margin: 1,
            dark: '#111827',
            light: '#ffffff'
          });
        } catch (err) {
          console.warn('QR code generation failed:', err.message);
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ...this.selfDevice.toJSON(),
          storageDir: this.storageDir,
          pairingCode: this.pairingCode,
          qrPayload,
          qrSvg
        }));
        return;
      }

      if (pathname === '/api/clipboard-history' && method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(this.clipboardHistory));
        return;
      }

      if (pathname === '/api/peers' && method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(Array.from(this.peers.values())));
        return;
      }

      if (pathname === '/api/scan' && method === 'POST') {
        this.scanSubnet();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'scanning' }));
        return;
      }

      if (pathname === '/api/manual-peer' && method === 'POST') {
        const body = await this.readJson(req);
        if (body && body.ip) {
          const peer = {
            deviceId: `manual-${body.ip}:${body.port || 53318}`,
            displayName: body.name || `Device (${body.ip})`,
            address: normalizeIp(body.ip),
            port: parseInt(body.port, 10) || 53318,
            platform: 'device',
            fingerprint: body.fingerprint || '',
            lastSeen: Date.now()
          };
          // Route through handlePeerFound so adding this machine's own address
          // cannot bypass the self-filter and surface the PC in its own radar.
          if (this.isSelfRecord(peer)) {
            res.writeHead(409, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'That address belongs to this device' }));
            return;
          }
          const savedPeer = this.upsertPeerRecord(peer) || peer;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'added', peer: savedPeer }));
          return;
        }
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Missing IP' }));
        return;
      }

      if (pathname === '/api/send' && method === 'POST') {
        const body = await this.readJson(req);
        if (!body || !body.peer || !body.files || !body.files.length) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Missing peer or files' }));
          return;
        }
        try {
          const result = await this.sendFilesToPeer(body.peer, body.files);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(result));
        } catch (err) {
          if (err.code !== 'ESENDPATH') throw err;
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
        return;
      }

      if (pathname === '/api/respond-request' && method === 'POST') {
        const body = await this.readJson(req);
        if (!body || !body.requestId) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Missing requestId' }));
          return;
        }
        const resolved = this.respondToRequest(body.requestId, Boolean(body.accepted));
        res.writeHead(resolved ? 200 : 404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: resolved ? 'resolved' : 'not_found' }));
        return;
      }

      if (pathname === '/api/paired-devices' && method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          autoAcceptPaired: this.autoAcceptPaired,
          devices: this.transferGateway ? this.transferGateway.listPairedDevices() : []
        }));
        return;
      }

      if (pathname === '/api/paired-devices/forget' && method === 'POST') {
        const body = await this.readJson(req);
        const forgotten = this.transferGateway && body ? this.transferGateway.forgetPairedDevice(body.id) : null;
        if (!forgotten) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'No such paired device' }));
          return;
        }
        for (const [key, token] of this.issuedPeerTokens) {
          if (!this.transferGateway.hasAccessToken(token)) this.issuedPeerTokens.delete(key);
        }
        // Drop the live link too, so the forgotten device can't keep using it.
        if (this.connectedPeer && forgotten.deviceId && this.connectedPeer.deviceId === forgotten.deviceId) {
          this.connectedPeer = null;
          if (this.transferGateway) this.transferGateway.connectedPeer = null;
          this.broadcastEvent('live_disconnected', {});
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ forgotten: true }));
        return;
      }

      if (pathname === '/api/settings' && method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          displayName: this.selfDevice.displayName,
          autoAcceptPaired: this.autoAcceptPaired,
          keepAlive: this.keepAlive,
          runInBackground: this.runInBackground
        }));
        return;
      }

      if (pathname === '/api/settings' && method === 'POST') {
        const body = await this.readJson(req);
        let changed = false;
        if (body && typeof body.displayName === 'string') {
          const updatedName = this.setDisplayName(body.displayName);
          if (!updatedName) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Device name cannot be empty' }));
            return;
          }
          changed = true;
        }
        if (body && typeof body.autoAcceptPaired === 'boolean') {
          this.autoAcceptPaired = body.autoAcceptPaired;
          this.state.autoAcceptPaired = body.autoAcceptPaired;
          changed = true;
        }
        if (body && typeof body.keepAlive === 'boolean') {
          this.keepAlive = body.keepAlive;
          this.state.keepAlive = body.keepAlive;
          changed = true;
        }
        if (body && typeof body.runInBackground === 'boolean') {
          this.runInBackground = body.runInBackground;
          this.state.runInBackground = body.runInBackground;
          changed = true;
        }
        if (changed) {
          this.saveState();
          if (this.onSettingsChanged) {
            this.onSettingsChanged({
              displayName: this.selfDevice.displayName,
              autoAcceptPaired: this.autoAcceptPaired,
              keepAlive: this.keepAlive,
              runInBackground: this.runInBackground
            });
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          displayName: this.selfDevice.displayName,
          autoAcceptPaired: this.autoAcceptPaired,
          keepAlive: this.keepAlive,
          runInBackground: this.runInBackground
        }));
        return;
      }

      if (pathname === '/api/transfers' && method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(this.transfers));
        return;
      }

      if (pathname === '/api/received' && method === 'GET') {
        const files = await this.listReceivedFilesAsync();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(files));
        return;
      }

      // Remote Filesystem Explorer proxies (PC UI -> remote peer /v1/fs/*)
      if (pathname === '/api/remote-fs/list' && method === 'GET') {
        const ip = url.searchParams.get('ip');
        const port = url.searchParams.get('port') || '53318';
        const remotePath = url.searchParams.get('path') || '';
        if (!ip || !this.isSafeProxyTarget(ip, port)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid or missing proxy target' }));
          return;
        }
        const result = await this.remoteListDir(ip, port, remotePath);
        res.writeHead(result.statusCode, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result.body));
        return;
      }

      if (pathname === '/api/remote-fs/copy' && method === 'POST') {
        const body = await this.readJson(req);
        if (!body || !body.ip || !body.sourcePath || !this.isSafeProxyTarget(body.ip, body.port || 53318)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid ip or missing sourcePath' }));
          return;
        }
        const result = await this.remotePostJson(body.ip, body.port, '/v1/fs/copy', {
          sourcePath: body.sourcePath,
          destinationPath: body.destinationPath
        });
        res.writeHead(result.statusCode, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result.body));
        return;
      }

      if (pathname === '/api/remote-fs/delete' && method === 'POST') {
        const body = await this.readJson(req);
        if (!body || !body.ip || !body.path || !this.isSafeProxyTarget(body.ip, body.port || 53318)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid ip or missing path' }));
          return;
        }
        const result = await this.remotePostJson(body.ip, body.port, '/v1/fs/delete', { path: body.path });
        res.writeHead(result.statusCode, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result.body));
        return;
      }

      if (pathname === '/api/remote-fs/pull' && method === 'POST') {
        const body = await this.readJson(req);
        if (!body || !body.ip || !body.path || !this.isSafeProxyTarget(body.ip, body.port || 53318)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid ip or missing path' }));
          return;
        }
        try {
          const saved = await this.pullRemoteFile(body.ip, body.port, body.path, body.name, body.size);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, savedPath: saved }));
        } catch (err) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
        return;
      }

      if (pathname === '/api/remote-categories' && method === 'GET') {
        const ip = url.searchParams.get('ip') || (this.connectedPeer ? this.connectedPeer.address : null);
        const port = parseInt(url.searchParams.get('port'), 10) || (this.connectedPeer ? this.connectedPeer.port : 53318);
        const type = url.searchParams.get('type') || 'photos';
        const limit = url.searchParams.get('limit') || '200';
        const offset = url.searchParams.get('offset') || '0';
        if (!ip || !this.isSafeProxyTarget(ip, port)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'No peer connected or invalid target' }));
          return;
        }
        const qs = `type=${encodeURIComponent(type)}&limit=${encodeURIComponent(limit)}&offset=${encodeURIComponent(offset)}`;
        const result = await this.remoteGetJson(ip, port, `/v1/fs/categories?${qs}`, 30000);
        res.writeHead(result.statusCode || 502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result.body || { type, total: 0, entries: [] }));
        return;
      }

      if (pathname === '/api/remote-category-counts' && method === 'GET') {
        const ip = url.searchParams.get('ip') || (this.connectedPeer ? this.connectedPeer.address : null);
        const port = parseInt(url.searchParams.get('port'), 10) || (this.connectedPeer ? this.connectedPeer.port : 53318);
        if (!ip || !this.isSafeProxyTarget(ip, port)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'No peer connected or invalid target' }));
          return;
        }
        const result = await this.remoteGetJson(ip, port, '/v1/fs/category-counts', 30000);
        res.writeHead(result.statusCode || 502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result.body || {
          images: 0,
          videos: 0,
          audio: 0,
          documents: 0,
          archives: 0,
          apks: 0,
          whatsapp: 0,
          downloads: 0,
          bluetooth: 0
        }));
        return;
      }

      if (pathname === '/api/remote-search' && method === 'GET') {
        const ip = url.searchParams.get('ip') || (this.connectedPeer ? this.connectedPeer.address : null);
        const port = parseInt(url.searchParams.get('port'), 10) || (this.connectedPeer ? this.connectedPeer.port : 53318);
        const q = url.searchParams.get('q') || '';
        if (!ip || !this.isSafeProxyTarget(ip, port)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'No peer connected or invalid target' }));
          return;
        }
        const result = await this.remoteGetJson(ip, port, `/v1/fs/search?q=${encodeURIComponent(q)}`, 30000);
        res.writeHead(result.statusCode || 502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result.body || { query: q, count: 0, entries: [] }));
        return;
      }

      if (pathname === '/api/remote-telemetry' && method === 'GET') {
        const ip = url.searchParams.get('ip') || (this.connectedPeer ? this.connectedPeer.address : null);
        const port = parseInt(url.searchParams.get('port'), 10) || (this.connectedPeer ? this.connectedPeer.port : 53318);
        if (!ip) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'No peer connected or ip supplied' }));
          return;
        }
        const fast = await this.httpGetFast(`http://${ip}:${port}/v1/telemetry`, 2500, this.getPeerAuthHeaders(ip, port));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(fast || { error: 'Telemetry unavailable' }));
        return;
      }

      if (pathname === '/api/remote-fs/thumbnail' && method === 'GET') {
        const ip = url.searchParams.get('ip') || (this.connectedPeer ? this.connectedPeer.address : null);
        const port = parseInt(url.searchParams.get('port'), 10) || (this.connectedPeer ? this.connectedPeer.port : 53318);
        const remotePath = url.searchParams.get('path');
        if (!ip || !remotePath || !this.isSafeProxyTarget(ip, port)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid or missing proxy target' }));
          return;
        }
        const proxyReq = http.request({
          hostname: ip,
          port,
          path: `/v1/fs/thumbnail?path=${encodeURIComponent(remotePath)}`,
          method: 'GET',
          headers: this.getPeerAuthHeaders(ip, port),
          agent: this.mediaAgent,
          timeout: 15000
        }, (proxyRes) => {
          const safeHeaders = { 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': 'sandbox' };
          for (const key of ['content-type', 'content-length', 'cache-control', 'etag']) {
            if (proxyRes.headers[key] !== undefined) safeHeaders[key] = proxyRes.headers[key];
          }
          res.writeHead(proxyRes.statusCode || 502, safeHeaders);
          proxyRes.on('error', () => {
            if (!res.writableEnded) res.destroy();
          });
          proxyRes.pipe(res);
        });
        res.on('close', () => {
          if (!res.writableEnded) proxyReq.destroy();
        });
        proxyReq.on('timeout', () => proxyReq.destroy(new Error('Thumbnail proxy timed out')));
        proxyReq.on('error', () => {
          if (!res.headersSent) {
            res.writeHead(502);
            res.end();
          }
        });
        proxyReq.end();
        return;
      }

      if (pathname === '/api/remote-fs/stream' && method === 'GET') {
        const ip = url.searchParams.get('ip') || (this.connectedPeer ? this.connectedPeer.address : null);
        const port = parseInt(url.searchParams.get('port'), 10) || (this.connectedPeer ? this.connectedPeer.port : 53318);
        const remotePath = url.searchParams.get('path');
        if (!ip || !remotePath || !this.isSafeProxyTarget(ip, port)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid or missing proxy target' }));
          return;
        }
        const headers = { ...this.getPeerAuthHeaders(ip, port) };
        if (req.headers.range) headers.Range = req.headers.range;
        const proxyReq = http.request({
          hostname: ip,
          port,
          path: `/v1/fs/stream?path=${encodeURIComponent(remotePath)}`,
          method: 'GET',
          headers,
          agent: this.mediaAgent,
          timeout: 60000
        }, (proxyRes) => {
          const safeHeaders = { 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': 'sandbox' };
          for (const key of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control', 'etag']) {
            if (proxyRes.headers[key] !== undefined) safeHeaders[key] = proxyRes.headers[key];
          }
          res.writeHead(proxyRes.statusCode || 502, safeHeaders);
          proxyRes.on('error', () => {
            if (!res.writableEnded) res.destroy();
          });
          proxyRes.pipe(res);
        });
        res.on('close', () => {
          if (!res.writableEnded) proxyReq.destroy();
        });
        proxyReq.on('timeout', () => proxyReq.destroy(new Error('Stream proxy timed out')));
        proxyReq.on('error', () => {
          if (!res.headersSent) {
            res.writeHead(502);
            res.end();
          }
        });
        proxyReq.end();
        return;
      }

      // Connect without Wi-Fi (BLE handshake in the renderer, crypto + Wi-Fi join here)
      if (pathname.startsWith('/api/offline/')) {
        const sendJson = (status, payload) => {
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(payload));
        };
        const sendError = (err) => sendJson(400, {
          error: err && err.message ? err.message : String(err),
          code: (err && err.code) || 'ERR_OFFLINE',
          settingsUri: err && err.details ? err.details.settingsUri : undefined
        });
        try {
          if (pathname === '/api/offline/status' && method === 'GET') {
            sendJson(200, this.offlineSession.getState());
            return;
          }
          if (pathname === '/api/offline/begin' && method === 'POST') {
            const body = await this.readJson(req);
            sendJson(200, this.offlineSession.begin(body && body.info));
            return;
          }
          if (pathname === '/api/offline/creds' && method === 'POST') {
            const body = await this.readJson(req);
            // Joining takes several seconds; progress arrives as offline_state events.
            const joining = this.offlineSession.acceptCredentials(body && body.blob);
            joining.catch((err) => logIgnored('offline join', err));
            // Decryption errors surface right away; everything after is reported by events.
            await Promise.race([joining, new Promise((resolve) => setImmediate(resolve))]);
            sendJson(202, { accepted: true });
            return;
          }
          if (pathname === '/api/offline/manual' && method === 'POST') {
            const body = await this.readJson(req);
            const joining = this.offlineSession.joinManual(body || {});
            joining.catch((err) => logIgnored('offline manual join', err));
            await Promise.race([joining, new Promise((resolve) => setImmediate(resolve))]);
            sendJson(202, { accepted: true });
            return;
          }
          if (pathname === '/api/offline/cancel' && method === 'POST') {
            const body = await this.readJson(req);
            this.offlineSession.cancel(body && body.reason);
            sendJson(200, this.offlineSession.getState());
            return;
          }
          if (pathname === '/api/offline/end' && method === 'POST') {
            if (this.offlineSession.isHotspotPeer(this.connectedPeer)) {
              const peer = this.connectedPeer;
              this.connectedPeer = null;
              if (this.transferGateway) this.transferGateway.connectedPeer = null;
              await this.remotePostJson(peer.address, peer.port, '/v1/live/disconnect', {
                deviceId: this.selfDevice.deviceId
              }).catch((err) => logIgnored('offline live disconnect notify', err));
              this.broadcastEvent('live_disconnected', {});
            }
            await this.offlineSession.end();
            sendJson(200, this.offlineSession.getState());
            return;
          }
          sendJson(404, { error: 'Unknown offline endpoint' });
        } catch (err) {
          sendError(err);
        }
        return;
      }

      // Live Link & Bi-directional Clipboard Sync
      if (pathname === '/api/live/connect' && method === 'POST') {
        const body = await this.readJson(req);
        if (!body || !body.peer || !this.isSafeProxyTarget(body.peer.address, body.peer.port || 53318)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid or missing peer' }));
          return;
        }
        const peer = body.peer;
        this.localIp = getPrimaryLocalIp();
        if (this.selfDevice) this.selfDevice.address = this.localIp;
        const connectRes = await this.remotePostJson(peer.address, peer.port || 53318, '/v1/live/connect', {
          deviceId: this.selfDevice.deviceId,
          displayName: this.selfDevice.displayName,
          address: peer.viaHotspot ? '' : this.localIp,
          port: this.selfDevice.port,
          platform: 'desktop',
          accessToken: this.peerAccessToken(peer),
          clipboardSync: true
        }, this.getPeerAuthHeaders(peer), 40000);
        if (connectRes.statusCode === 401 || connectRes.statusCode === 403) {
          this.rememberPeerAccessToken(peer, '');
        }
        if (connectRes.statusCode === 200) {
          if (connectRes.body && typeof connectRes.body.accessToken === 'string' && connectRes.body.accessToken) {
            this.rememberPeerAccessToken(peer, connectRes.body.accessToken);
          }
          this.missedPings = 0;
          this.userDisconnected = false;
          const merged = this.upsertPeerRecord(peer) || peer;
          this.connectedPeer = merged;
          if (this.transferGateway) {
            this.transferGateway.connectedPeer = merged;
          }
          if (connectRes.body && connectRes.body.currentClipboard) {
            const incoming = connectRes.body.currentClipboard;
            this.lastClipboardHash = crypto.createHash('sha256').update(incoming).digest('hex');
            this.setClipboardText(incoming);
            this.addClipboardHistory(incoming, this.lastClipboardHash, 'remote');
          }
          this.saveLastConnectedPeer(merged);
          this.broadcastEvent('live_connected', { peer: this.connectedPeer });
          if (this.onLiveStateChanged) this.onLiveStateChanged(this.connectedPeer);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ connected: true, peer: this.connectedPeer }));
        } else {
          const msg = (connectRes.body && connectRes.body.error) || 'Failed to connect to peer';
          res.writeHead(connectRes.statusCode || 502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: msg }));
        }
        return;
      }

      if (pathname === '/api/live/disconnect' && method === 'POST') {
        this.disconnectLivePeer();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ disconnected: true }));
        return;
      }

      if (pathname === '/api/live/status' && method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          connected: !!this.connectedPeer,
          peer: this.connectedPeer,
          clipboardSync: this.liveClipboardEnabled
        }));
        return;
      }

      if (pathname === '/api/live/toggle-clipboard' && method === 'POST') {
        const body = await this.readJson(req);
        if (body && typeof body.enabled === 'boolean') {
          this.liveClipboardEnabled = body.enabled;
        } else {
          this.liveClipboardEnabled = !this.liveClipboardEnabled;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ enabled: this.liveClipboardEnabled }));
        return;
      }

      // Clipboard sync proxies
      if (pathname === '/api/remote-clipboard/push' && method === 'POST') {
        const body = await this.readJson(req);
        if (!body || !body.ip || !this.isSafeProxyTarget(body.ip, body.port || 53318)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid or missing ip' }));
          return;
        }
        const text = body.text !== undefined ? String(body.text) : this.getClipboardText();
        const hash = crypto.createHash('sha256').update(text).digest('hex');
        this.lastClipboardHash = hash;
        this.addClipboardHistory(text, hash, 'local');
        this.broadcastEvent('clipboard_sync', {
          text,
          hash,
          sender: 'local',
          history: this.clipboardHistory
        });
        const result = await this.remotePostJson(body.ip, body.port, '/v1/clipboard', {
          text,
          hash,
          senderDeviceId: this.selfDevice.deviceId,
          sender: this.selfDevice.displayName
        });
        res.writeHead(result.statusCode, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result.body));
        return;
      }

      if (pathname === '/api/remote-clipboard/pull' && method === 'POST') {
        const body = await this.readJson(req);
        if (!body || !body.ip) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Missing ip' }));
          return;
        }
        const result = await this.remoteGetJson(body.ip, body.port, '/v1/clipboard');
        if (result.statusCode !== 200 || !result.body) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Failed to fetch remote clipboard' }));
          return;
        }
        const text = typeof result.body.text === 'string' ? result.body.text : '';
        this.lastClipboardHash = crypto.createHash('sha256').update(text).digest('hex');
        this.setClipboardText(text);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ text }));
        return;
      }

      if (pathname === '/api/clipboard' && method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ text: this.getClipboardText(), timestamp: Date.now() }));
        return;
      }

      if (pathname === '/api/open-folder' && method === 'POST') {
        this.openFolder(this.storageDir);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'opened', path: this.storageDir }));
        return;
      }

      if (pathname === '/api/received/file' && method === 'GET') {
        const reqPath = url.searchParams.get('path') || '';
        const target = reqPath ? path.resolve(reqPath) : '';
        if (!target || !fsService.isPathAllowed(target, [this.storageDir]) || !fs.existsSync(target) || fs.statSync(target).isDirectory()) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'File not found' }));
          return;
        }
        const rawMime = fsService.getMimeType(target);
        const isActiveType = /html|svg|xml|javascript/i.test(rawMime);
        const stat = fs.statSync(target);
        const headers = {
          'Content-Type': isActiveType ? 'application/octet-stream' : rawMime,
          'Content-Length': stat.size,
          'Cache-Control': 'private, max-age=300',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': 'sandbox'
        };
        if (isActiveType) {
          const safeName = path.basename(target).replace(/[\r\n"\\]/g, '_');
          headers['Content-Disposition'] = `attachment; filename="${safeName}"`;
        }
        res.writeHead(200, headers);
        fs.createReadStream(target).pipe(res);
        return;
      }

      if (pathname === '/api/open-file' && method === 'POST') {
        const body = await this.readJson(req);
        const target = body && typeof body.filePath === 'string' ? path.resolve(body.filePath) : '';
        // Only received files, and they are revealed rather than executed.
        if (target && fsService.isPathAllowed(target, [this.storageDir]) && fs.existsSync(target)) {
          this.revealInFolder(target);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'opened' }));
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'File not found' }));
        return;
      }

      if (pathname === '/api/received/delete' && method === 'POST') {
        const body = await this.readJson(req);
        const rawPath = body && typeof body.path === 'string' ? body.path : '';
        const real = this.resolveSafeReceivedFile(rawPath);
        if (!real) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'File not found' }));
          return;
        }
        fs.unlinkSync(real);
        this.broadcastEvent('received_updated', { deletedPath: real });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ deleted: true, path: real }));
        return;
      }

      if (pathname === '/api/received/send' && method === 'POST') {
        const body = await this.readJson(req);
        const rawPath = body && typeof body.path === 'string' ? body.path : '';
        if (!body || !body.peer || !rawPath) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Missing peer or path' }));
          return;
        }
        const real = this.resolveSafeReceivedFile(rawPath);
        if (!real) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'File not found' }));
          return;
        }
        const stat = fs.statSync(real);
        this.allowSendPaths([real]);
        const result = await this.sendFilesToPeer(body.peer, [{
          name: path.basename(real),
          path: real,
          size: stat.size
        }]);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
        return;
      }

      // Server-Sent Events (SSE) Stream
      if (pathname === '/events' && method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive'
        });
        res.write('\n');
        this.sseClients.add(res);

        req.on('close', () => {
          this.sseClients.delete(res);
        });
        return;
      }

      // Static File Server (never outside desktop/public)
      let filePath = path.join(publicDir, pathname === '/' ? 'index.html' : pathname);
      if (!fsService.isPathAllowed(filePath, [publicDir]) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        filePath = path.join(publicDir, 'index.html');
      }

      const ext = path.extname(filePath).toLowerCase();
      const contentTypes = {
        '.html': 'text/html',
        '.css': 'text/css',
        '.js': 'application/javascript',
        '.json': 'application/json',
        '.png': 'image/png',
        '.svg': 'image/svg+xml'
      };

      try {
        const data = fs.readFileSync(filePath);
        res.writeHead(200, { 'Content-Type': contentTypes[ext] || 'application/octet-stream' });
        res.end(data);
      } catch (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not Found');
      }
    };

    this.controlServer = http.createServer((req, res) => {
      handleControlRequest(req, res).catch((err) => {
        console.error('Control API request failed:', err);
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Internal error' }));
        } else {
          res.destroy();
        }
      });
    });

    const recordPort = () => {
      const addr = this.controlServer.address();
      if (addr && typeof addr === 'object') this.controlPort = addr.port;
      return this.controlPort;
    };

    return new Promise((resolve, reject) => {
      this.controlServer.on('error', (err) => {
        if (err.code === 'EADDRINUSE' && this.controlPort === DESKTOP_HTTP_PORT) {
          this.controlPort = DESKTOP_HTTP_PORT + 1;
          try {
            this.controlServer.listen(this.controlPort, '127.0.0.1', () => {
              resolve(recordPort());
            });
            return;
          } catch (retryErr) {
            reject(retryErr);
            return;
          }
        }
        reject(err);
      });

      this.controlServer.listen(this.controlPort, '127.0.0.1', () => {
        resolve(recordPort());
      });
    });
  }

  /**
   * Resolve a received-file path only when both the lexical path and its
   * realpath sit inside `storageDir` and point to a regular file.
   * @param {string} targetPath
   * @returns {string} Canonical path or empty string.
   */
  resolveSafeReceivedFile(targetPath) {
    if (typeof targetPath !== 'string' || !targetPath || !this.storageDir) return '';
    try {
      const rootReal = fs.realpathSync.native(path.resolve(this.storageDir));
      const lexical = path.resolve(targetPath);
      if (!fsService.isPathAllowed(lexical, [this.storageDir])) return '';
      const real = fs.realpathSync.native(lexical);
      if (real === rootReal || !fsService.isPathAllowed(real, [rootReal])) return '';
      const stat = fs.statSync(real);
      return stat.isFile() ? real : '';
    } catch (err) {
      logIgnored('resolve received file', err);
      return '';
    }
  }

  listReceivedFiles() {
    if (!fs.existsSync(this.storageDir)) return [];
    try {
      const entries = fs.readdirSync(this.storageDir);
      return entries
        .filter((name) => !name.endsWith(protocol.kPartialSuffix))
        .map((name) => {
          const fullPath = path.join(this.storageDir, name);
          const stat = fs.statSync(fullPath);
          return {
            name,
            path: fullPath,
            size: stat.size,
            receivedAt: stat.mtimeMs
          };
        })
        .sort((a, b) => b.receivedAt - a.receivedAt);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn('Failed to read received directory:', err);
      return [];
    }
  }

  async listReceivedFilesAsync() {
    try {
      const entries = await fs.promises.readdir(this.storageDir);
      const valid = entries.filter((name) => !name.endsWith(protocol.kPartialSuffix));
      const files = await Promise.all(valid.map(async (name) => {
        const fullPath = path.join(this.storageDir, name);
        try {
          const stat = await fs.promises.stat(fullPath);
          return {
            name,
            path: fullPath,
            size: stat.size,
            receivedAt: stat.mtimeMs
          };
        } catch (err) {
          logIgnored('stat received file', err);
          return null;
        }
      }));
      return files.filter(Boolean).sort((a, b) => b.receivedAt - a.receivedAt);
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        console.warn('Failed to read received directory:', err);
      }
      return [];
    }
  }

  readJson(req) {
    return new Promise((resolve) => {
      const chunks = [];
      let size = 0;
      let tooLarge = false;
      req.on('data', (chunk) => {
        if (tooLarge) return;
        size += chunk.length;
        if (size > MAX_JSON_BODY_BYTES) {
          tooLarge = true;
          console.warn('Rejected an oversized JSON payload');
          resolve(null);
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (tooLarge) return;
        const data = Buffer.concat(chunks).toString('utf8');
        try {
          resolve(JSON.parse(data));
        } catch (err) {
          // eslint-disable-next-line no-console
          console.warn('Invalid JSON payload received:', err);
          resolve(null);
        }
      });
      req.on('error', (err) => {
        // eslint-disable-next-line no-console
        console.warn('Request read error:', err);
        resolve(null);
      });
    });
  }

  httpRequest(options, body) {
    // Always advertise the body length. Node defaults to chunked transfer-encoding
    // when it is omitted, and the Android server (as well as several third-party
    // LocalShare peers) only reads Content-Length, which truncated every request body.
    const opts = { agent: this.transferAgent, highWaterMark: 1024 * 1024, ...options };
    const isStream = body && typeof body.pipe === 'function';
    if (body && !isStream) {
      const length = Buffer.isBuffer(body) ? body.length : Buffer.byteLength(String(body));
      opts.headers = { ...(options.headers || {}), 'Content-Length': String(length) };
    }
    return new Promise((resolve, reject) => {
      const maxBytes = 4 * 1024 * 1024;
      const req = http.request(opts, (res) => {
        if (isStream && res.statusCode && res.statusCode >= 300) {
          body.unpipe(req);
          body.destroy();
        }
        let data = '';
        let received = 0;
        res.on('data', (c) => {
          received += c.length;
          if (received > maxBytes) {
            req.destroy(new Error('Response body too large'));
            return;
          }
          data += c;
        });
        res.on('end', () => {
          let parsed = null;
          try {
            parsed = data ? JSON.parse(data) : {};
          } catch (_err) {
            parsed = data;
          }
          resolve({ statusCode: res.statusCode, headers: res.headers, body: parsed });
        });
        res.on('error', reject);
      });
      req.on('socket', (socket) => {
        socket.setNoDelay(true);
      });
      req.on('error', reject);
      if (options.timeout) {
        req.on('timeout', () => req.destroy(new Error('Request timed out')));
      }
      if (isStream) {
        body.on('error', (err) => req.destroy(err));
        body.pipe(req);
      } else if (body) {
        req.write(body);
        req.end();
      } else {
        req.end();
      }
    });
  }

  async sendFilesToPeer(peer, fileList) {
    const files = [];
    for (const file of Array.isArray(fileList) ? fileList : []) {
      const realPath = file ? this.resolveAllowedSendPath(file.path) : '';
      if (!realPath) {
        const name = file && typeof file.name === 'string' && file.name ? file.name : 'unknown file';
        throw Object.assign(
          new Error(`Refusing to send "${name}": choose it in the app first`),
          { code: 'ESENDPATH' }
        );
      }
      // Read the authorized canonical path, not the renderer-supplied one.
      files.push({ ...file, path: realPath });
    }
    const sessionId = `sess-${crypto.randomBytes(6).toString('hex')}`;
    const transferEntry = {
      id: sessionId,
      peer: peer.displayName || peer.address,
      files: files.map((f) => f.name),
      localPath: files.length === 1 ? files[0].path : '',
      totalBytes: files.reduce((sum, f) => sum + (f.size || 0), 0),
      bytesTransferred: 0,
      progress: 0,
      status: 'connecting',
      startTime: Date.now()
    };
    this.recordTransfer(transferEntry);
    this.broadcastEvent('transfer_update', transferEntry);

    (async () => {
      try {
        transferEntry.status = 'transferring';
        const isLocalSend = peer.platform === 'localsend' || peer.port === 53317;
        if (isLocalSend) {
          await this.sendViaLocalSend(peer, files, transferEntry);
        } else {
          await this.sendViaLocalShare(peer, files, transferEntry, sessionId);
        }
        transferEntry.status = 'completed';
        transferEntry.progress = 100;
        transferEntry.bytesTransferred = transferEntry.totalBytes;
        this.broadcastEvent('transfer_update', transferEntry);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error('File transfer failed:', err);
        transferEntry.status = 'failed';
        transferEntry.error = err.message || 'Transfer failed';
        this.broadcastEvent('transfer_update', transferEntry);
      }
    })();

    return { sessionId, status: 'started' };
  }

  async sendViaLocalShare(peer, fileList, transferEntry, sessionId) {
    const fileDescriptors = [];
    for (let i = 0; i < fileList.length; i++) {
      const f = fileList[i];
      // Scope fileId to the session so an aborted upload never collides with
      // the next transfer or resumes stale partial bytes from a different file.
      const fileId = `${sessionId}-file-${i + 1}`;
      f.fileId = fileId;
      fileDescriptors.push(new FileDescriptor({
        fileId,
        fileName: f.name,
        fileSize: f.size,
        mimeType: f.type || 'application/octet-stream',
        sha256: ''
      }));
    }

    const sessionReq = new SessionRequest({
      sessionId,
      sender: this.selfDevice,
      files: fileDescriptors
    });

    const sessionRes = await this.httpRequest({
      hostname: peer.address,
      port: peer.port,
      path: '/v1/session',
      method: 'POST',
      timeout: 45000,
      headers: { 'Content-Type': 'application/json', ...this.getPeerAuthHeaders(peer) }
    }, JSON.stringify(sessionReq.toJSON()));

    if (sessionRes.statusCode !== 200 || !sessionRes.body || !sessionRes.body.accepted) {
      throw new Error(`Session rejected by peer (${sessionRes.statusCode})`);
    }

    // Receivers that advertise `stream` take each file as one continuous request,
    // which keeps the link busy instead of waiting for a reply every few MB.
    const useStream = sessionRes.body.stream === true;
    const sessionToken = typeof sessionRes.body.sessionToken === 'string' ? sessionRes.body.sessionToken : '';
    const resume = (sessionRes.body && sessionRes.body.resume) || {};

    try {
      for (const f of fileList) {
        if (!f.path || !fs.existsSync(f.path)) {
          throw new Error(`Local file not found: ${f.name}`);
        }
        const finalSha256 = useStream
          ? await this.streamFileToPeer(peer, sessionId, f, Number(resume[f.fileId]) || 0, transferEntry, sessionToken)
          : await this.chunkFileToPeer(peer, sessionId, f, transferEntry, sessionToken);

        const commitReq = new CommitRequest({
          sessionId,
          fileId: f.fileId,
          sha256: finalSha256,
          lastChunk: true
        });
        const commitHeaders = { 'Content-Type': 'application/json' };
        if (sessionToken) commitHeaders['x-localshare-session-token'] = sessionToken;
        const commitRes = await this.httpRequest({
          hostname: peer.address,
          port: peer.port,
          path: '/v1/file/commit',
          method: 'POST',
          timeout: 120000,
          headers: commitHeaders
        }, JSON.stringify(commitReq.toJSON()));

        if (commitRes.statusCode !== 200 || !commitRes.body || commitRes.body.verified !== true) {
          throw new Error(`Failed to commit file ${f.name} (HTTP ${commitRes.statusCode})`);
        }
      }
    } catch (err) {
      // Tell the receiver to drop the active session and partial files immediately
      // instead of holding the session slot until TTL expiry.
      const cancelHeaders = { 'Content-Type': 'application/json' };
      if (sessionToken) cancelHeaders['x-localshare-session-token'] = sessionToken;
      this.httpRequest({
        hostname: peer.address,
        port: peer.port,
        path: '/v1/cancel',
        method: 'POST',
        timeout: 5000,
        headers: cancelHeaders
      }, JSON.stringify({ sessionId })).catch((cancelErr) => logIgnored('notify receiver cancel', cancelErr));
      throw err;
    }
  }

  /**
   * Record progress on a transfer entry and push it to the UI at most every 150 ms.
   * @param {object} transferEntry
   * @param {boolean} [force]
   */
  reportSendProgress(transferEntry, force = false) {
    const now = Date.now();
    if (!force && now - (transferEntry.lastBroadcast || 0) < 150) return;
    transferEntry.lastBroadcast = now;
    const elapsed = (now - transferEntry.startTime) / 1000;
    transferEntry.speed = elapsed > 0 ? transferEntry.bytesTransferred / elapsed : 0;
    transferEntry.progress = Math.min(99, Math.round((transferEntry.bytesTransferred / (transferEntry.totalBytes || 1)) * 100));
    this.broadcastEvent('transfer_update', transferEntry);
  }

  /**
   * Upload one file as a single streamed request (PUT /v1/stream), hashing as it reads.
   * @param {object} peer
   * @param {string} sessionId
   * @param {{ path: string, fileId: string }} f
   * @param {number} startOffset - Bytes the receiver already has.
   * @param {object} transferEntry
   * @returns {Promise<string>} SHA-256 of the whole file.
   */
  async streamFileToPeer(peer, sessionId, f, startOffset, transferEntry, sessionToken = '') {
    const READ_BYTES = 2 * 1024 * 1024;
    const size = fs.statSync(f.path).size;
    const offset = Math.max(0, Math.min(startOffset, size));
    const hash = crypto.createHash('sha256');

    // The commit hash covers the whole file, so a resumed upload hashes the prefix locally.
    if (offset > 0) {
      for await (const chunk of fs.createReadStream(f.path, { start: 0, end: offset - 1, highWaterMark: READ_BYTES })) {
        hash.update(chunk);
      }
      transferEntry.bytesTransferred += offset;
    }

    const source = fs.createReadStream(f.path, { start: offset, highWaterMark: READ_BYTES });
    source.on('data', (chunk) => {
      hash.update(chunk);
      transferEntry.bytesTransferred += chunk.length;
      this.reportSendProgress(transferEntry);
    });

    const result = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: peer.address,
        port: peer.port,
        path: '/v1/stream',
        method: 'PUT',
        agent: this.transferAgent,
        highWaterMark: 1024 * 1024,
        timeout: 60000,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(size - offset),
          [protocol.kHeaderSessionId]: sessionId,
          'x-file-id': f.fileId,
          'x-offset': String(offset),
          ...(sessionToken ? { 'x-localshare-session-token': sessionToken } : {}),
          ...this.getPeerAuthHeaders(peer)
        }
      }, (res) => {
        if (res.statusCode !== 200) {
          // Receiver refused early: stop reading the file.
          source.unpipe(req);
          source.destroy();
        }
        let body = '';
        res.on('data', (d) => { body += d; });
        res.on('end', () => {
          // An early refusal leaves the request body unfinished; don't return that socket to the pool.
          if (res.statusCode !== 200) req.destroy();
          resolve({ statusCode: res.statusCode, body });
        });
        res.on('error', reject);
      });
      req.on('socket', (socket) => {
        socket.setNoDelay(true);
        socket.setKeepAlive(true, 10000);
      });
      req.on('timeout', () => req.destroy(new Error('Upload stalled for 60 seconds')));
      req.on('error', reject);
      source.on('error', (err) => req.destroy(err));
      source.pipe(req);
    });

    if (result.statusCode !== 200) {
      throw new Error(`Upload of ${f.name || f.fileId} failed: HTTP ${result.statusCode}`);
    }
    this.reportSendProgress(transferEntry, true);
    return hash.digest('hex');
  }

  /**
   * Upload one file as sequential 4 MB chunks (PUT /v1/chunk), for receivers
   * that don't advertise streamed uploads.
   * @param {object} peer
   * @param {string} sessionId
   * @param {{ path: string, fileId: string }} f
   * @param {object} transferEntry
   * @returns {Promise<string>} SHA-256 of the whole file.
   */
  async chunkFileToPeer(peer, sessionId, f, transferEntry, sessionToken = '') {
    const chunkSize = 4 * 1024 * 1024;
    const hash = crypto.createHash('sha256');
    let offset = 0;
    for await (const chunk of fs.createReadStream(f.path, { highWaterMark: chunkSize })) {
      hash.update(chunk);
      const chunkRes = await this.httpRequest({
        hostname: peer.address,
        port: peer.port,
        path: '/v1/chunk',
        method: 'PUT',
        timeout: 60000,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(chunk.length),
          [protocol.kHeaderSessionId]: sessionId,
          'x-file-id': f.fileId,
          'x-offset': String(offset),
          ...(sessionToken ? { 'x-localshare-session-token': sessionToken } : {})
        }
      }, chunk);

      if (chunkRes.statusCode !== 200) {
        throw new Error(`Failed to upload chunk at offset ${offset}`);
      }
      offset += chunk.length;
      transferEntry.bytesTransferred += chunk.length;
      this.reportSendProgress(transferEntry, true);
    }
    return hash.digest('hex');
  }

  async sendViaLocalSend(peer, fileList, transferEntry) {
    const filesMap = {};
    for (let i = 0; i < fileList.length; i++) {
      const f = fileList[i];
      const fileId = `ls-file-${i + 1}`;
      f.fileId = fileId;
      filesMap[fileId] = {
        id: fileId,
        fileName: f.name,
        size: f.size,
        fileType: f.type || 'application/octet-stream'
      };
    }

    const prepareBody = {
      info: {
        alias: this.selfDevice.displayName,
        version: '2.0',
        deviceModel: 'PC',
        deviceType: 'desktop',
        fingerprint: this.fingerprint,
        port: this.selfDevice.port,
        protocol: 'http',
        download: true
      },
      files: filesMap
    };

    const prepRes = await this.httpRequest({
      hostname: peer.address,
      port: peer.port,
      path: '/api/localsend/v2/prepare-upload',
      method: 'POST',
      timeout: 45000,
      headers: { 'Content-Type': 'application/json' }
    }, JSON.stringify(prepareBody));

    if (prepRes.statusCode !== 200 || !prepRes.body) {
      throw new Error(`LocalSend upload rejected (${prepRes.statusCode})`);
    }

    const sessionId = prepRes.body.sessionId;
    const tokens = prepRes.body.files || {};

    for (const f of fileList) {
      if (!f.path || !fs.existsSync(f.path)) {
        throw new Error(`Local file not found: ${f.name}`);
      }
      const stat = fs.statSync(f.path);
      const token = tokens[f.fileId] || '';
      const readStream = fs.createReadStream(f.path, { highWaterMark: 2 * 1024 * 1024 });

      const uploadRes = await this.httpRequest({
        hostname: peer.address,
        port: peer.port,
        path: `/api/localsend/v2/upload?sessionId=${encodeURIComponent(sessionId)}&fileId=${encodeURIComponent(f.fileId)}&token=${encodeURIComponent(token)}`,
        method: 'POST',
        timeout: 120000,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(stat.size)
        }
      }, readStream);

      if (uploadRes.statusCode !== 200) {
        throw new Error(`Failed to upload ${f.name} to LocalSend peer`);
      }

      transferEntry.bytesTransferred += stat.size;
      const elapsed = (Date.now() - transferEntry.startTime) / 1000;
      transferEntry.speed = elapsed > 0 ? transferEntry.bytesTransferred / elapsed : 0;
      transferEntry.progress = Math.min(99, Math.round((transferEntry.bytesTransferred / (transferEntry.totalBytes || 1)) * 100));
      this.broadcastEvent('transfer_update', transferEntry);
    }
  }

  /**
   * GET a JSON payload from a remote peer, returning a normalized result.
   * @param {string} ip
   * @param {string|number} port
   * @param {string} remotePath
   * @returns {Promise<{ statusCode: number, body: any }>}
   */
  remoteGetJson(ip, port, remotePath, timeoutMs = 5000) {
    const parsedPort = parseInt(String(port), 10) || TRANSFER_PORT;
    return this.httpRequest({
      hostname: ip,
      port: parsedPort,
      path: remotePath,
      method: 'GET',
      headers: this.getPeerAuthHeaders(ip, parsedPort),
      timeout: timeoutMs
    }).catch((err) => ({ statusCode: 502, body: { error: err.message } }));
  }

  /**
   * POST a JSON payload to a remote peer, returning a normalized result.
   * @param {string} ip
   * @param {string|number} port
   * @param {string} remotePath
   * @param {object} payload
   * @param {Record<string, string>} [extraHeaders]
   * @returns {Promise<{ statusCode: number, body: any }>}
   */
  remotePostJson(ip, port, remotePath, payload, extraHeaders = {}, timeoutMs = 10000) {
    const body = JSON.stringify(payload);
    const parsedPort = parseInt(String(port), 10) || TRANSFER_PORT;
    return this.httpRequest({
      hostname: ip,
      port: parsedPort,
      path: remotePath,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        ...this.getPeerAuthHeaders(ip, parsedPort),
        ...extraHeaders
      },
      timeout: timeoutMs
    }, body).catch((err) => ({ statusCode: 502, body: { error: err.message } }));
  }

  /**
   * List a directory on a remote peer.
   * @param {string} ip
   * @param {string|number} port
   * @param {string} remotePath
   * @returns {Promise<{ statusCode: number, body: any }>}
   */
  remoteListDir(ip, port, remotePath) {
    if (!ip) {
      return Promise.resolve({ statusCode: 400, body: { error: 'Missing ip' } });
    }
    const query = `?path=${encodeURIComponent(remotePath || '')}`;
    return this.remoteGetJson(ip, port, `/v1/fs/list${query}`);
  }

  /**
   * Stream a remote file into the local Downloads/LocalShare folder.
   * @param {string} ip
   * @param {string|number} port
   * @param {string} remotePath
   * @param {string} [name]
   * @param {number} [size]
   * @returns {Promise<string>} Absolute path of the saved file.
   */
  pullRemoteFile(ip, port, remotePath, name, size) {
    const fileName = fsService.sanitizeFileName(name || remotePath, 'download.bin');
    const destPath = fsService.uniquePath(path.join(this.storageDir, fileName));
    const partPath = `${destPath}.localshare.part`;
    const transferEntry = {
      id: `pull-${crypto.randomBytes(6).toString('hex')}`,
      peer: ip,
      files: [fileName],
      totalBytes: Number(size) || 0,
      bytesTransferred: 0,
      progress: 0,
      status: 'transferring',
      startTime: Date.now()
    };
    this.recordTransfer(transferEntry);
    this.broadcastEvent('transfer_update', transferEntry);

    return new Promise((resolve, reject) => {
      let settled = false;
      let out = null;
      const cleanupPart = () => {
        if (out) {
          try { out.destroy(); } catch (_err) { /* closing failed stream */ }
          out = null;
        }
        try {
          if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
        } catch (err) {
          logIgnored('remove failed pull part file', err);
        }
      };
      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanupPart();
        transferEntry.status = 'failed';
        this.broadcastEvent('transfer_update', transferEntry);
        reject(err);
      };

      const parsedPort = parseInt(String(port), 10) || TRANSFER_PORT;
      const req = http.get({
        hostname: ip,
        port: parsedPort,
        path: `/v1/fs/download?path=${encodeURIComponent(remotePath)}`,
        headers: this.getPeerAuthHeaders(ip, parsedPort),
        agent: this.transferAgent,
        highWaterMark: 1024 * 1024,
        timeout: 30000
      }, (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          fail(new Error(`Remote download failed: HTTP ${res.statusCode}`));
          return;
        }
        const headerLen = Number(res.headers['content-length']);
        const total = Number.isFinite(headerLen) && headerLen > 0 ? headerLen : transferEntry.totalBytes;
        transferEntry.totalBytes = total;
        out = fs.createWriteStream(partPath, { highWaterMark: 2 * 1024 * 1024 });
        res.on('data', (chunk) => {
          transferEntry.bytesTransferred += chunk.length;
          this.reportSendProgress(transferEntry);
        });
        res.on('aborted', () => fail(new Error('Remote download aborted')));
        res.on('error', fail);
        res.pipe(out);
        out.on('finish', () => {
          if (settled) return;
          if (!res.complete || (headerLen > 0 && transferEntry.bytesTransferred !== headerLen)) {
            fail(new Error(`Remote download truncated (${transferEntry.bytesTransferred}/${headerLen || total} bytes)`));
            return;
          }
          try {
            const finalPath = fsService.uniquePath(destPath);
            fs.renameSync(partPath, finalPath);
            settled = true;
            transferEntry.status = 'completed';
            transferEntry.progress = 100;
            transferEntry.bytesTransferred = transferEntry.totalBytes || transferEntry.bytesTransferred;
            transferEntry.savedPath = finalPath;
            this.broadcastEvent('transfer_update', transferEntry);
            this.broadcastEvent('received_updated', { savedPath: finalPath });
            resolve(finalPath);
          } catch (err) {
            fail(err);
          }
        });
        out.on('error', fail);
      });
      req.on('socket', (socket) => {
        socket.setNoDelay(true);
        socket.setKeepAlive(true, 10000);
      });
      req.on('timeout', () => {
        req.destroy(new Error('Remote download timed out'));
      });
      req.on('error', fail);
    });
  }

  async stop() {
    if (this.discoveryInterval) {
      clearInterval(this.discoveryInterval);
      this.discoveryInterval = null;
    }
    // Never leave the PC stuck on a phone hotspot after the app closes.
    let restoreTimer = null;
    try {
      await Promise.race([
        this.offlineSession.end(),
        new Promise((resolve) => { restoreTimer = setTimeout(resolve, 5000); })
      ]);
    } catch (err) {
      logIgnored('restore Wi-Fi on shutdown', err);
    } finally {
      if (restoreTimer) clearTimeout(restoreTimer);
    }
    if (this.clipboardPollInterval) {
      clearInterval(this.clipboardPollInterval);
      this.clipboardPollInterval = null;
    }
    if (this.keepAliveInterval) {
      clearInterval(this.keepAliveInterval);
      this.keepAliveInterval = null;
    }
    if (this.controlAgent) this.controlAgent.destroy();
    if (this.mediaAgent) this.mediaAgent.destroy();
    if (this.transferAgent) this.transferAgent.destroy();
    // Decline every prompt still waiting for an answer. Clearing only the timers left
    // those requests hanging forever, so the servers never closed and the process
    // stayed alive in the background with no window.
    for (const entry of Array.from(this.pendingApprovals.values())) {
      clearTimeout(entry.timer);
      try {
        entry.resolve(false);
      } catch (err) {
        logIgnored('decline pending prompt on stop', err);
      }
    }
    this.pendingApprovals.clear();
    for (const client of this.sseClients) {
      try {
        client.end();
      } catch (err) {
        logIgnored('close event stream', err);
      }
    }
    this.sseClients.clear();

    const closeControlServer = () => new Promise((resolve) => {
      const server = this.controlServer;
      server.close(() => resolve());
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    });
    await Promise.all([
      this.transferGateway ? this.transferGateway.stop() : null,
      this.localsendGateway ? this.localsendGateway.stop() : null,
      this.controlServer ? closeControlServer() : null
    ]);
  }
}

if (require.main === module) {
  const engine = new DesktopEngine();
  engine.start().catch((err) => {
    // eslint-disable-next-line no-console
    console.error('Failed to start LocalShare Desktop Engine:', err);
    process.exit(1);
  });

  process.on('SIGINT', async () => {
    await engine.stop();
    process.exit(0);
  });
  process.on('SIGTERM', async () => {
    await engine.stop();
    process.exit(0);
  });
}

module.exports = { DesktopEngine };
