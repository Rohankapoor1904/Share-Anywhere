import { EngineEventType } from './EngineEvents';
import { kDefaultChunkSize, kHeaderSessionId } from '../utils/protocol';
import {
  SessionRequest,
  FileDescriptor,
  CommitRequest
} from './models';
import {
  TrustMismatchError,
  PairingRejectedError,
  TransferCancelledError,
  IntegrityCheckFailedError
} from '../utils/errors';
import { NativeBridge } from '../native/NativeBridge';
import { peerAuthHeaders } from './remoteFs';
import { defaultLogger } from '../utils/logger';

const logger = defaultLogger;

const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/**
 * Decode a base64 string into raw bytes without relying on Buffer/atob (Hermes-safe).
 * @param {string} base64
 * @returns {Uint8Array}
 */
function decodeBase64(base64) {
  const clean = String(base64).replace(/[^A-Za-z0-9+/]/g, '');
  const bytes = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let p = 0;
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < clean.length; i++) {
    const idx = BASE64_CHARS.indexOf(clean[i]);
    if (idx === -1) continue;
    buffer = (buffer << 6) | idx;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[p++] = (buffer >> bits) & 0xff;
    }
  }
  return bytes.slice(0, p);
}

/**
 * Normalize a content:// or file:// URI into a filesystem path usable by react-native-fs.
 * @param {object} file
 * @returns {string}
 */
function resolveLocalPath(file) {
  const raw = file.path || file.uri || file.id || '';
  return raw.startsWith('file://') ? raw.slice('file://'.length) : raw;
}

/**
 * Build the plain header object for the native chunk uploader.
 * @param {string} sessionId
 * @param {object} desc
 * @param {number} offset
 * @returns {{ [k: string]: string }}
 */
function chunkHeaders(sessionId, desc, offset) {
  return {
    [kHeaderSessionId]: sessionId,
    'x-file-id': desc.fileId,
    'x-offset': String(offset)
  };
}

/**
 * fetch() with an upper-bound timeout while still respecting an external AbortSignal.
 * @param {string} url
 * @param {object} options
 * @param {number} timeoutMs
 * @param {AbortSignal} [externalSignal]
 */
async function fetchWithTimeout(url, options, timeoutMs, externalSignal) {
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/**
 * Read a byte range from a local file via react-native-fs (real OS filesystem access).
 * @param {object} file
 * @param {number} offset
 * @param {number} length
 * @returns {Promise<Uint8Array>}
 */
async function readFileChunk(file, offset, length) {
  const absPath = resolveLocalPath(file);
  if (!absPath) {
    throw new Error(`Missing local file path for ${file.name}`);
  }
  // eslint-disable-next-line global-require
  const RNFS = require('react-native-fs');
  const base64 = await RNFS.read(absPath, length, offset);
  return decodeBase64(base64);
}

/**
 * Compute the streaming SHA-256 of a local file using the native hashing module.
 * @param {object} file
 * @returns {Promise<string>}
 */
async function computeFileSha256(file) {
  if (file.sha256) return file.sha256;
  const target = file.path || file.uri || file.id || '';
  if (!target) return '';
  const result = await NativeBridge.computeFileHash(target);
  return result && result.sha256 ? result.sha256 : '';
}

export class SendController {
  /**
   * @param {object} options
   * @param {import('./EngineEvents').EngineEventEmitter} options.events
   * @param {import('./trustStore').TrustStore} options.trustStore
   * @param {import('./pairing').PairingEngine} options.pairing
   * @param {object} options.selfDevice
   * @param {import('./nearbyController').NearbyController} [options.nearby] - Offline transport.
   */
  constructor({ events, trustStore, pairing, selfDevice, nearby }) {
    this.events = events;
    this.trustStore = trustStore;
    this.pairing = pairing;
    this.selfDevice = selfDevice;
    this.nearby = nearby || null;

    /** @type {Map<string, { abortController: AbortController, isCancelled: boolean, cancelUrl?: string, remoteSessionId?: string, sessionToken?: string }>} */
    this.activeTransfers = new Map();
    /** @type {Map<string, { peer: object, files: Array<object> }>} */
    this.recentOutgoing = new Map();
    /** @type {Map<string, { peer: object, files: Array<object> }>} deviceId -> send awaiting a PIN */
    this.pendingSends = new Map();
  }

  /**
   * Retry a send the receiver answered with a PIN challenge.
   * @param {string} deviceId
   * @param {string} pin
   */
  async submitPin(deviceId, pin) {
    const pending = this.pendingSends.get(deviceId);
    if (!pending) {
      throw new Error(`No pending send awaiting a PIN for ${deviceId}`);
    }
    this.pendingSends.delete(deviceId);
    return this.send(pending.peer, pending.files, { pin });
  }

  cancelPendingPin(deviceId) {
    this.pendingSends.delete(deviceId);
  }

  _rememberOutgoing(sessionId, peer, files) {
    this.recentOutgoing.set(sessionId, { peer, files });
    while (this.recentOutgoing.size > 50) {
      const oldestKey = this.recentOutgoing.keys().next().value;
      if (oldestKey) this.recentOutgoing.delete(oldestKey);
    }
  }

  /**
   * Re-attempt a previously failed/cancelled outgoing transfer session.
   * @param {string} sessionId
   */
  async retryTransfer(sessionId) {
    const prev = this.recentOutgoing.get(sessionId);
    if (!prev) throw new Error(`No retryable outgoing transfer found for session ${sessionId}`);
    return this.send(prev.peer, prev.files);
  }

  /**
   * Cancel an ongoing transfer session.
   * @param {string} sessionId
   */
  cancelTransfer(sessionId) {
    if (NativeBridge.isAvailable() && typeof NativeBridge.cancelSession === 'function') {
      try {
        NativeBridge.cancelSession(sessionId);
      } catch (err) {
        logger.warn('Failed to invoke native cancelSession:', err.message);
      }
    }
    /** @type {{ abortController: AbortController, isCancelled: boolean, cancelUrl?: string, remoteSessionId?: string, sessionToken?: string } | undefined} */
    const active = this.activeTransfers.get(sessionId);
    if (active) {
      active.isCancelled = true;
      active.abortController.abort();
      if (active.cancelUrl) this._notifyRemoteCancel(active.cancelUrl, active.remoteSessionId, active.sessionToken);
      this.activeTransfers.delete(sessionId);
      this.events.emit(EngineEventType.TRANSFER_CANCELLED, { sessionId });
      logger.info(`Transfer session ${sessionId} cancelled by user`);
    }
  }

  /**
   * Tell the receiver to drop its session and partial files. Best effort: the
   * local transfer is already aborted, so a failed notification must not throw.
   * @param {string} cancelUrl
   * @param {string} [remoteSessionId]
   */
  _notifyRemoteCancel(cancelUrl, remoteSessionId, sessionToken = '') {
    const body = remoteSessionId ? JSON.stringify({ sessionId: remoteSessionId }) : undefined;
    const options = { method: 'POST', keepalive: true };
    const headers = {};
    if (body) {
      headers['Content-Type'] = 'application/json';
      options.body = body;
    }
    if (sessionToken) {
      headers['x-localshare-session-token'] = sessionToken;
    }
    if (Object.keys(headers).length > 0) options.headers = headers;
    fetch(cancelUrl, options).catch((err) => {
      logger.warn('Failed to notify peer about cancellation:', err.message);
    });
  }

  /**
   * Send files to a peer (Native LocalShare TLS, LocalSend v2.2, or Nearby when there is no shared Wi-Fi).
   * @param {object} peer - Target peer.
   * @param {Array<object>} files - Staged file descriptors.
   */
  async send(peer, files, options = {}) {
    // Nearby peers have no IP address, so they branch off before the address check.
    if (peer && peer.transport === 'nearby') {
      if (!this.nearby) {
        throw new Error('Offline sharing (Nearby) is not available on this device');
      }
      return this.nearby.send(peer, files);
    }
    if (!peer || !peer.address || !peer.port) {
      throw new Error('Invalid peer target: address and port required');
    }
    if (!files || files.length === 0) {
      throw new Error('No files provided for send operation');
    }

    if (peer.platform === 'localsend' || peer.platform === 'localsend-https') {
      return this._sendLocalSend(peer, files);
    }
    return this._sendNative(peer, files, options);
  }

  /**
   * Native LocalShare TLS Transfer
   */
  async _sendNative(peer, files, options = {}) {
    const pairingPin = options.pin || null;
    const sessionId = `tx-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const abortController = new AbortController();
    /** @type {{ abortController: AbortController, isCancelled: boolean, cancelUrl?: string, remoteSessionId?: string, sessionToken?: string }} */
    const activeTransfer = { abortController, isCancelled: false };
    this.activeTransfers.set(sessionId, activeTransfer);
    this._rememberOutgoing(sessionId, peer, files);

    // Verify pinned certificate fingerprint if peer has advertised one
    if (peer.fingerprint) {
      try {
        const isVerified = await this.trustStore.verify(peer.deviceId, peer.fingerprint);
        if (!isVerified) {
          // Record or challenge if needed
        }
      } catch (err) {
        if (err instanceof TrustMismatchError) {
          this.activeTransfers.delete(sessionId);
          this.events.emit(EngineEventType.TRANSFER_FAILED, {
            sessionId,
            direction: 'send',
            errorMessage: err.message
          });
          throw err;
        }
      }
    }

    const descriptors = [];
    for (let idx = 0; idx < files.length; idx++) {
      const f = files[idx];
      let fileSize = Number(f.size) || 0;
      const sourceRef = f.path || f.uri || f.id || '';
      if (fileSize <= 0 && sourceRef && NativeBridge.isAvailable() && typeof NativeBridge.getFileSize === 'function') {
        try {
          fileSize = await NativeBridge.getFileSize(sourceRef);
          if (fileSize > 0) f.size = fileSize;
        } catch (err) {
          logger.warn(`Could not resolve size for ${f.name}:`, err.message);
        }
      }
      let sha256 = f.sha256 || '';
      // The native sender hashes while it sends, so only hash up front when it can't be used.
      const sendsNatively = NativeBridge.isAvailable() &&
        typeof NativeBridge.sendFileStream === 'function' &&
        Boolean(sourceRef);
      if (!sha256 && NativeBridge.isAvailable() && !sendsNatively) {
        try {
          sha256 = await computeFileSha256(f);
        } catch (err) {
          logger.warn(`Could not compute SHA-256 for ${f.name}:`, err.message);
        }
      }
      f.sha256 = sha256;
      descriptors.push(new FileDescriptor({
        fileId: `f-${sessionId}-${idx}`,
        fileName: f.name,
        fileSize,
        mimeType: f.type || 'application/octet-stream',
        sha256
      }));
    }

    const sessionReq = new SessionRequest({
      sessionId,
      sender: this.selfDevice,
      files: descriptors,
      pin: pairingPin
    });

    // Prefer the pinned TLS endpoint when the peer advertises one; otherwise fall
    // back to plain HTTP so older peers and the desktop gateway still work.
    const secure = Boolean(peer.securePort && peer.securePort > 0 && peer.fingerprint);
    const certPin = secure ? peer.fingerprint : null;
    const baseUrl = secure
      ? `https://${peer.address}:${peer.securePort}`
      : `${peer.useTls === true ? 'https' : 'http'}://${peer.address}:${peer.port}`;

    try {
      this.events.emit(EngineEventType.TRANSFER_QUEUED, {
        sessionId,
        fileName: files.length === 1 ? files[0].name : `${files.length} files`,
        totalBytes: files.reduce((acc, f) => acc + (f.size || 0), 0),
        transferredBytes: 0,
        direction: 'send',
        status: 'queued'
      });

      // 1. Handshake POST /v1/session (pinned TLS when the peer advertises it).
      const sessionResp = await this._postSessionRequest(baseUrl, sessionReq, peer, certPin, abortController);
      if (!sessionResp.accepted) {
        const reason = sessionResp.reason || 'Peer rejected session';
        if (reason === 'pin_required' || reason === 'invalid_pin') {
          this.activeTransfers.delete(sessionId);
          this.pendingSends.set(peer.deviceId, { peer, files });
          this.events.emit(EngineEventType.PIN_CHALLENGE_REQUESTED, {
            mode: 'enter',
            direction: 'send',
            deviceId: peer.deviceId,
            displayName: peer.displayName || peer.name || 'Peer',
            error: reason === 'invalid_pin' ? 'Incorrect PIN. Try again.' : null
          });
          return { status: 'pin_required', reason };
        }
        throw new PairingRejectedError(reason, peer.deviceId);
      }

      const resumeOffsets = sessionResp.resume || {};
      const sessionToken = typeof sessionResp.sessionToken === 'string' ? sessionResp.sessionToken : '';
      activeTransfer.remoteSessionId = sessionId;
      activeTransfer.sessionToken = sessionToken;
      activeTransfer.cancelUrl = `${baseUrl}/v1/cancel`;
      // Receivers that advertise `stream` take each file as one continuous upload.
      const useStream = sessionResp.stream === true;
      const parallelAllowed = sessionResp.parallelStreams === true;

      // 2. Transfer each file
      for (let idx = 0; idx < descriptors.length; idx++) {
        const desc = descriptors[idx];
        const sourceFile = files[idx];
        const sourceUri = sourceFile.path || sourceFile.uri || sourceFile.id || '';
        if (NativeBridge.isAvailable() && sourceUri && typeof NativeBridge.sendFileStream === 'function') {
          // Native sender: 4MB/1MB buffers, 4-stream parallel striping (>10 MB), retry/resume on transient drops
          await NativeBridge.sendFileStream(
            baseUrl,
            sessionId,
            desc.fileId,
            sourceUri,
            desc.fileName,
            desc.fileSize,
            resumeOffsets[desc.fileId] || 0,
            4 * 1024 * 1024,
            useStream,
            sessionToken,
            certPin || '',
            parallelAllowed
          );
        } else {
          await this._uploadFileChunks(
            baseUrl,
            sessionId,
            desc,
            sourceFile,
            resumeOffsets[desc.fileId] || 0,
            abortController,
            sessionToken,
            certPin
          );
        }
      }

      this.activeTransfers.delete(sessionId);
      this.events.emit(EngineEventType.TRANSFER_COMPLETED, {
        sessionId,
        direction: 'send'
      });
      logger.info(`Send session ${sessionId} completed successfully`);
    } catch (err) {
      this.activeTransfers.delete(sessionId);
      // Only send /v1/cancel on explicit user cancellation so partial files survive
      // transient Wi-Fi Direct / hotspot drops and can resume from last verified offset.
      if (activeTransfer.cancelUrl && activeTransfer.isCancelled) {
        this._notifyRemoteCancel(activeTransfer.cancelUrl, activeTransfer.remoteSessionId, activeTransfer.sessionToken);
      }
      if (abortController.signal.aborted) {
        throw new TransferCancelledError(sessionId);
      }
      this.events.emit(EngineEventType.TRANSFER_FAILED, {
        sessionId,
        direction: 'send',
        errorMessage: err.message
      });
      throw err;
    }
  }

  /**
   * POST the session request. Always routes through NativeBridge.sendSessionRequest()
   * on Android when available (even for plaintext HTTP) so OkHttp's BoundSocket calls
   * LocalNetworkBinder.bindSocket() and avoids cellular hijack on Wi-Fi Direct links.
   * Retries transient connect errors briefly while P2P routing settles.
   * @returns {Promise<object>}
   */
  async _postSessionRequest(baseUrl, sessionReq, peer, certPin, abortController) {
    const useNative = NativeBridge.isAvailable() && typeof NativeBridge.sendSessionRequest === 'function';
    if (certPin || useNative) {
      const payloadJson = JSON.stringify(sessionReq.toJSON());
      let lastErr;
      // Up to 10 retries with exponential backoff (300ms -> 1500ms, ~8s total) to let
      // OEM ARP/routing tables settle after DHCP completes on Hotspot / Wi-Fi Direct links.
      const maxAttempts = 10;
      let delayMs = 300;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (abortController.signal.aborted) {
          throw new TransferCancelledError(sessionReq.sessionId);
        }
        try {
          const bodyStr = await NativeBridge.sendSessionRequest(
            `${baseUrl}/v1/session`,
            certPin || null,
            payloadJson
          );
          return JSON.parse(bodyStr || '{}');
        } catch (err) {
          lastErr = err;
          const isHttpReject = err && typeof err.code === 'string' && err.code.startsWith('ERR_HTTP_');
          const msg = err && err.message ? String(err.message) : '';
          const isTransientNetErr = /ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|ConnectException|NoRouteToHost|SocketTimeout|failed to connect|Connection refused|Network is unreachable/i.test(msg);
          if (isHttpReject || attempt >= maxAttempts - 1 || (msg && !isTransientNetErr && attempt >= 3)) break;
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          delayMs = Math.min(1500, Math.round(delayMs * 1.45));
        }
      }
      throw lastErr;
    }
    const handshakeRes = await fetchWithTimeout(`${baseUrl}/v1/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...peerAuthHeaders(peer) },
      body: JSON.stringify(sessionReq.toJSON())
    }, 45000, abortController.signal);
    if (!handshakeRes.ok) {
      throw new Error(`Session handshake rejected by peer: HTTP ${handshakeRes.status}`);
    }
    return handshakeRes.json();
  }

  async _uploadFileChunks(baseUrl, sessionId, desc, sourceFile, startOffset, abortController, sessionToken = '', certPin = null) {
    const totalBytes = desc.fileSize;
    let offset = startOffset;
    const chunkSize = kDefaultChunkSize;
    let lastTime = Date.now();
    let bytesSinceLast = 0;

    while (offset < totalBytes) {
      if (abortController.signal.aborted) {
        throw new TransferCancelledError(sessionId);
      }

      const end = Math.min(offset + chunkSize, totalBytes);
      const chunkBytes = end - offset;
      const headers = chunkHeaders(sessionId, desc, offset);
      if (sessionToken) headers['x-localshare-session-token'] = sessionToken;
      if (certPin) headers['x-expected-fingerprint'] = certPin;

      const sourceUri = sourceFile.path || sourceFile.uri || sourceFile.id || '';
      if (NativeBridge.isAvailable() && sourceUri) {
        // Stream the real file slice straight from the Android URI/path in native code.
        await NativeBridge.uploadChunkFromUri(`${baseUrl}/v1/chunk`, sourceUri, offset, chunkBytes, headers);
      } else {
        // Fallback (Jest unit/integration tests, non-Android): read bytes and fetch.
        const chunkPayload = /** @type {any} */ (await readFileChunk(sourceFile, offset, chunkBytes));
        const putRes = await fetchWithTimeout(`${baseUrl}/v1/chunk`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(chunkBytes),
            ...headers
          },
          body: chunkPayload
        }, 60000, abortController.signal);

        if (!putRes.ok) {
          throw new Error(`Chunk upload failed at offset ${offset}: HTTP ${putRes.status}`);
        }
      }

      offset += chunkBytes;
      bytesSinceLast += chunkBytes;

      const now = Date.now();
      const elapsed = (now - lastTime) / 1000;
      let currentSpeed = 0;
      if (elapsed >= 0.5) {
        currentSpeed = Math.round(bytesSinceLast / elapsed);
        lastTime = now;
        bytesSinceLast = 0;
      }

      this.events.emit(EngineEventType.TRANSFER_PROGRESS, {
        sessionId,
        fileId: desc.fileId,
        fileName: desc.fileName,
        totalBytes,
        transferredBytes: offset,
        speed: currentSpeed,
        direction: 'send',
        status: 'in_progress'
      });
    }

    // Commit file
    const commitReq = new CommitRequest({
      sessionId,
      fileId: desc.fileId,
      sha256: desc.sha256,
      lastChunk: true
    });

    const commitHeaders = { 'Content-Type': 'application/json' };
    if (sessionToken) commitHeaders['x-localshare-session-token'] = sessionToken;
    let commitData;
    if (certPin) {
      const commitStr = await NativeBridge.sendSessionRequest(
        `${baseUrl}/v1/file/commit`,
        certPin,
        JSON.stringify(commitReq.toJSON())
      );
      commitData = JSON.parse(commitStr || '{}');
    } else {
      const commitRes = await fetchWithTimeout(`${baseUrl}/v1/file/commit`, {
        method: 'POST',
        headers: commitHeaders,
        body: JSON.stringify(commitReq.toJSON())
      }, 120000, abortController.signal);

      if (!commitRes.ok) {
        throw new Error(`File commit failed: HTTP ${commitRes.status}`);
      }
      commitData = await commitRes.json();
    }

    if (!commitData.verified) {
      throw new IntegrityCheckFailedError(desc.fileId, desc.sha256, 'remote_mismatch');
    }
  }

  /**
   * LocalSend v2.2 Client Transfer Protocol
   */
  async _sendLocalSend(peer, files) {
    const sessionId = `ls-tx-${Date.now()}`;
    const abortController = new AbortController();
    /** @type {{ abortController: AbortController, isCancelled: boolean, cancelUrl?: string, remoteSessionId?: string, sessionToken?: string }} */
    const activeTransfer = { abortController, isCancelled: false };
    this.activeTransfers.set(sessionId, activeTransfer);
    this._rememberOutgoing(sessionId, peer, files);

    const baseUrl = `http://${peer.address}:${peer.port || 53317}`;
    const filesMap = {};

    files.forEach((f, idx) => {
      const fileId = `ls-f-${idx}`;
      filesMap[fileId] = {
        id: fileId,
        fileName: f.name,
        size: f.size || 0,
        fileType: f.type || 'application/octet-stream',
        sha256: f.sha256 || null
      };
    });

    try {
      this.events.emit(EngineEventType.TRANSFER_QUEUED, {
        sessionId,
        fileName: files.length === 1 ? files[0].name : `${files.length} files`,
        totalBytes: files.reduce((acc, f) => acc + (f.size || 0), 0),
        transferredBytes: 0,
        direction: 'send',
        status: 'queued'
      });

      // 1. Prepare upload
      const prepareRes = await fetchWithTimeout(`${baseUrl}/api/localsend/v2/prepare-upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          info: {
            alias: this.selfDevice.displayName,
            deviceModel: 'LocalShare Client',
            deviceType: 'mobile',
            fingerprint: this.selfDevice.fingerprint,
            port: this.selfDevice.port,
            protocol: 'http',
            download: false
          },
          files: filesMap
        })
      }, 45000, abortController.signal);

      if (!prepareRes.ok) {
        throw new Error(`LocalSend prepare-upload rejected: HTTP ${prepareRes.status}`);
      }

      const prepData = await prepareRes.json();
      const remoteSessionId = prepData.sessionId;
      const fileTokens = prepData.files || {};
      activeTransfer.remoteSessionId = remoteSessionId;
      activeTransfer.cancelUrl =
        `${baseUrl}/api/localsend/v2/cancel?sessionId=${encodeURIComponent(remoteSessionId)}`;

      // 2. Upload each file
      for (const [fileId, fileMeta] of Object.entries(filesMap)) {
        const token = fileTokens[fileId] || '';
        const uploadUrl = `${baseUrl}/api/localsend/v2/upload?sessionId=${encodeURIComponent(remoteSessionId)}&fileId=${encodeURIComponent(fileId)}&token=${encodeURIComponent(token)}`;

        const fileIndex = Number(String(fileId).replace(/^ls-f-/, ''));
        const sourceFile = Number.isInteger(fileIndex) && files[fileIndex]
          ? files[fileIndex]
          : (files.find((f) => f.name === fileMeta.fileName) || files[0]);
        const sourceUri = sourceFile.path || sourceFile.uri || sourceFile.id || '';
        if (NativeBridge.isAvailable() && sourceUri && typeof NativeBridge.uploadFilePost === 'function') {
          await NativeBridge.uploadFilePost(uploadUrl, sourceUri, fileMeta.size);
        } else {
          const bodyBytes = /** @type {any} */ (await readFileChunk(sourceFile, 0, fileMeta.size));

          const uploadRes = await fetchWithTimeout(uploadUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/octet-stream',
              'Content-Length': String(fileMeta.size)
            },
            body: bodyBytes
          }, 120000, abortController.signal);

          if (!uploadRes.ok) {
            throw new Error(`LocalSend upload failed for ${fileMeta.fileName}: HTTP ${uploadRes.status}`);
          }
        }
      }

      this.activeTransfers.delete(sessionId);
      this.events.emit(EngineEventType.TRANSFER_COMPLETED, {
        sessionId,
        direction: 'send'
      });
    } catch (err) {
      this.activeTransfers.delete(sessionId);
      // Only send /v1/cancel on explicit user cancellation so partial files survive
      // transient Wi-Fi Direct / hotspot drops and can resume from last verified offset.
      if (activeTransfer.cancelUrl && activeTransfer.isCancelled) {
        this._notifyRemoteCancel(activeTransfer.cancelUrl, activeTransfer.remoteSessionId, activeTransfer.sessionToken);
      }
      if (abortController.signal.aborted) {
        throw new TransferCancelledError(sessionId);
      }
      this.events.emit(EngineEventType.TRANSFER_FAILED, {
        sessionId,
        direction: 'send',
        errorMessage: err.message
      });
      throw err;
    }
  }
}

