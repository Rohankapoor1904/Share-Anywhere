import { EngineEventType } from './EngineEvents';
import { SessionRequest } from './models';
import { NativeBridge } from '../native/NativeBridge';
import { defaultLogger } from '../utils/logger';

const logger = defaultLogger;

/**
 * Normalize an incoming session payload into a SessionRequest.
 * The Android native server emits `{ sessionId, rawJson }`, while the PC
 * gateway emits the already-parsed SessionRequest object. Both are accepted.
 * @param {object} raw
 * @returns {SessionRequest|null}
 */
function normalizeIncomingSession(raw) {
  if (!raw) return null;
  let payload = raw;
  if (raw.rawJson) {
    try {
      payload = JSON.parse(raw.rawJson);
    } catch (err) {
      logger.error('Failed to parse incoming session JSON:', err);
      return null;
    }
  }
  if (!payload || typeof payload !== 'object') return null;
  return SessionRequest.fromJSON(payload);
}

export class ReceiveController {
  /**
   * @param {object} options
   * @param {import('./EngineEvents').EngineEventEmitter} options.events
   * @param {import('./trustStore').TrustStore} options.trustStore
   * @param {import('./pairing').PairingEngine} options.pairing
   * @param {number} [options.sessionTtlMs] - Idle incoming sessions older than this are dropped.
   */
  constructor({ events, trustStore, pairing, sessionTtlMs = 10 * 60 * 1000 }) {
    this.events = events;
    this.trustStore = trustStore;
    this.pairing = pairing;
    this.sessionTtlMs = Number.isFinite(sessionTtlMs) && sessionTtlMs > 0
      ? sessionTtlMs
      : 10 * 60 * 1000;

    /** @type {Map<string, object>} */
    this.incomingSessions = new Map();
    /** @type {Map<string, object>} */
    this.pendingApprovals = new Map();
    /** Retry-safe tokens authorizing direct 5GHz Wi-Fi upgrade sessions already approved via Nearby UKEY2. */
    /** @type {Map<string, { deviceId: string, expiresAt: number, sessionIds: Set<string> }>} */
    this.upgradeTokens = new Map();
    /** @type {number[]} */
    this._invalidUpgradeTokenAttempts = [];
    this.pruneTimer = setInterval(
      () => this.pruneExpiredSessions(),
      Math.min(60000, Math.max(1000, this.sessionTtlMs))
    );
    if (this.pruneTimer.unref) this.pruneTimer.unref();
  }

  /**
   * Register a retry-safe upgrade token issued to a Nearby peer after the user approved
   * the transfer over UKEY2, allowing the upgraded direct 5GHz Wi-Fi session (and transient
   * handshake retries) to start without showing a duplicate approval prompt.
   * @param {string} token
   * @param {string} deviceId
   * @param {number} [ttlMs=180000]
   */
  registerOneTimeUpgradeToken(token, deviceId, ttlMs = 180000) {
    if (!token || !deviceId) return;
    this.upgradeTokens.set(String(token), {
      deviceId: String(deviceId),
      expiresAt: Date.now() + Math.max(5000, ttlMs),
      sessionIds: new Set()
    });
  }

  _consumeUpgradeToken(token, deviceId, sessionId = '') {
    if (!token || !deviceId) return false;
    const now = Date.now();
    this._invalidUpgradeTokenAttempts = this._invalidUpgradeTokenAttempts.filter((t) => now - t < 60000);
    if (this._invalidUpgradeTokenAttempts.length >= 20) return false;

    const key = String(token);
    const entry = this.upgradeTokens.get(key);
    if (!entry) {
      return false;
    }
    if (now > entry.expiresAt) {
      this.upgradeTokens.delete(key);
      return false;
    }
    if (entry.deviceId !== String(deviceId)) {
      // Never delete a legitimate device's token on a spoofed/mismatched attempt.
      this._invalidUpgradeTokenAttempts.push(now);
      logger.warn(`Rejected mismatched upgrade token attempt from ${deviceId}`);
      return false;
    }
    if (sessionId) {
      entry.sessionIds.add(String(sessionId));
    }
    return true;
  }

  _releaseUpgradeTokensForSession(sessionId) {
    if (!sessionId) return;
    const sid = String(sessionId);
    for (const [token, entry] of [...this.upgradeTokens.entries()]) {
      if (entry.sessionIds && entry.sessionIds.has(sid)) {
        entry.sessionIds.delete(sid);
        if (entry.sessionIds.size === 0) {
          this.upgradeTokens.delete(token);
        }
      }
    }
  }

  /**
   * Evaluate incoming session request from remote peer.
   * @param {object} rawSessionReq - Parsed SessionRequest (PC) or { sessionId, rawJson } (Android).
   * @returns {Promise<{ accepted: boolean, reason?: string }>}
   */
  async handleIncomingSession(rawSessionReq) {
    const sessionReq = normalizeIncomingSession(rawSessionReq);
    if (!sessionReq || !sessionReq.sender || !sessionReq.sender.deviceId) {
      logger.warn('Invalid incoming session payload (missing sender device id):', rawSessionReq);
      return { accepted: false, reason: 'invalid_payload' };
    }

    const sender = sessionReq.sender;
    const upgradedViaToken = this._consumeUpgradeToken(sessionReq.pin, sender.deviceId, sessionReq.sessionId);
    const result = upgradedViaToken
      ? { action: 'accept', reason: undefined }
      : await this.pairing.evaluate(
        sender.deviceId,
        sender.fingerprint,
        sessionReq.pin
      );

    // User approval gate: the native server is blocking on respondToSession().
    // Honor PairingEngine decisions strictly (never let autoAcceptAll bypass
    // lockout or fingerprint mismatch). For live-connect requests and desktop
    // senders that have no PIN entry UI, show the direct Approve dialog instead
    // of a display-only PIN challenge that would otherwise time out after 30s.
    const isLiveConn = Boolean(sessionReq.sessionId && String(sessionReq.sessionId).startsWith('live-conn-'));
    const isPinlessApproval = (isLiveConn || sender.platform === 'desktop') && !sessionReq.pin && result.action === 'challenge';
    if (NativeBridge.isAvailable() && sessionReq.sessionId) {
      if (result.action === 'accept') {
        this._respondToNative(sessionReq.sessionId, true);
      } else if (result.action === 'challenge' && !isPinlessApproval) {
        // The PIN is shown by the pairing challenge event; release the sender now
        // so it can prompt for the PIN instead of holding the socket open.
        this._respondToNative(sessionReq.sessionId, false, 'pin_required');
      } else if (result.action === 'reject') {
        this._respondToNative(sessionReq.sessionId, false, result.reason || 'rejected');
      } else {
        this.pendingApprovals.set(sessionReq.sessionId, sessionReq);
        if (isPinlessApproval) this.pairing.clearChallenge(sender.deviceId);
        this.events.emit(EngineEventType.PIN_CHALLENGE_REQUESTED, {
          mode: 'approve',
          sessionId: sessionReq.sessionId,
          deviceId: sender.deviceId,
          displayName: sender.displayName,
          files: sessionReq.files || [],
          totalBytes: (sessionReq.files || []).reduce((acc, f) => acc + (f.fileSize || 0), 0)
        });
      }
    }

    if (isLiveConn) {
      return { accepted: result.action === 'accept', reason: result.reason };
    }

    if (result.action === 'accept') {
      const now = Date.now();
      const remainingFileIds = new Set(
        (sessionReq.files || []).map((f) => f && f.fileId).filter(Boolean)
      );
      this.incomingSessions.set(sessionReq.sessionId, {
        ...sessionReq,
        receivedAt: now,
        lastActivityAt: now,
        remainingFileIds
      });
      this.events.emit(EngineEventType.TRANSFER_QUEUED, {
        sessionId: sessionReq.sessionId,
        fileName: sessionReq.files && sessionReq.files.length === 1
          ? sessionReq.files[0].fileName
          : `${sessionReq.files ? sessionReq.files.length : 0} files`,
        totalBytes: (sessionReq.files || []).reduce((acc, f) => acc + (f.fileSize || 0), 0),
        transferredBytes: 0,
        direction: 'receive',
        status: 'in_progress'
      });
      return { accepted: true };
    }

    if (result.action === 'challenge') {
      // PIN challenge initiated
      return { accepted: false, reason: 'pin_required' };
    }

    return { accepted: false, reason: result.reason || 'rejected' };
  }

  /**
   * Resolve a pending native approval prompt (Android foreground HTTP handler).
   * @param {string} sessionId
   * @param {boolean} accepted
   */
  respondToSession(sessionId, accepted) {
    const pending = this.pendingApprovals.get(sessionId);
    this.pendingApprovals.delete(sessionId);
    this._respondToNative(sessionId, accepted);
    if (accepted && pending && !String(sessionId).startsWith('live-conn-') && !this.incomingSessions.has(sessionId)) {
      const now = Date.now();
      const remainingFileIds = new Set(
        (pending.files || []).map((f) => f && f.fileId).filter(Boolean)
      );
      this.incomingSessions.set(sessionId, {
        ...pending,
        receivedAt: now,
        lastActivityAt: now,
        remainingFileIds
      });
      this.events.emit(EngineEventType.TRANSFER_QUEUED, {
        sessionId,
        fileName: pending.files && pending.files.length === 1
          ? pending.files[0].fileName
          : `${pending.files ? pending.files.length : 0} files`,
        totalBytes: (pending.files || []).reduce((acc, f) => acc + (f.fileSize || 0), 0),
        transferredBytes: 0,
        direction: 'receive',
        status: 'in_progress'
      });
    }
  }

  _respondToNative(sessionId, accepted, reason = '') {
    try {
      NativeBridge.respondToSession(sessionId, accepted, reason);
    } catch (err) {
      logger.warn(`Failed to respond to native session ${sessionId}:`, err.message);
    }
  }

  /**
   * Called by NativeBridge or Node Gateway when chunk progress occurs.
   */
  handleChunkProgress(payload) {
    const { sessionId, fileId, fileName, transferredBytes, totalBytes, speed, direction, status } = payload;
    const session = this.incomingSessions.get(sessionId);
    if (session) session.lastActivityAt = Date.now();
    this.events.emit(EngineEventType.TRANSFER_PROGRESS, {
      sessionId,
      fileId,
      fileName,
      transferredBytes,
      totalBytes,
      speed,
      direction: direction || 'receive',
      status: status || 'in_progress'
    });
  }

  /**
   * Called when a file finishes receiving and passes hash verification.
   */
  handleFileReceived(payload) {
    const { sessionId, fileId, fileName, savedPath, fileSize, totalBytes, remainingFiles } = payload;
    const session = this.incomingSessions.get(sessionId);
    let sessionDone = true;
    if (typeof remainingFiles === 'number') {
      sessionDone = remainingFiles <= 0;
    } else if (session && session.remainingFileIds instanceof Set && session.remainingFileIds.size > 0) {
      if (fileId) session.remainingFileIds.delete(fileId);
      sessionDone = session.remainingFileIds.size === 0;
    }
    if (sessionDone) {
      this.incomingSessions.delete(sessionId);
      this._releaseUpgradeTokensForSession(sessionId);
    } else if (session) {
      session.lastActivityAt = Date.now();
    }
    logger.info(`File ${fileName} successfully received and verified at ${savedPath}`);
    this.events.emit(EngineEventType.TRANSFER_COMPLETED, {
      sessionId,
      fileId,
      fileName,
      totalBytes: totalBytes || fileSize,
      transferredBytes: totalBytes || fileSize,
      filePath: savedPath,
      status: sessionDone ? 'completed' : 'in_progress',
      direction: 'receive',
      file: {
        id: fileId,
        name: fileName,
        path: savedPath,
        size: fileSize,
        receivedAt: Date.now()
      }
    });
  }

  /**
   * Called when an incoming transfer fails or is cancelled.
   */
  handleTransferFailed(sessionId, errorMessage) {
    this.incomingSessions.delete(sessionId);
    this._releaseUpgradeTokensForSession(sessionId);
    this.events.emit(EngineEventType.TRANSFER_FAILED, {
      sessionId,
      errorMessage,
      direction: 'receive'
    });
  }

  /**
   * Drop incoming sessions that have had no progress for `sessionTtlMs`.
   * @param {number} [now]
   * @returns {number} Number of sessions dropped.
   */
  pruneExpiredSessions(now = Date.now()) {
    let removed = 0;
    for (const [token, entry] of [...this.upgradeTokens.entries()]) {
      if (now > entry.expiresAt) {
        this.upgradeTokens.delete(token);
      }
    }
    this._invalidUpgradeTokenAttempts = this._invalidUpgradeTokenAttempts.filter((t) => now - t < 60000);
    for (const [sessionId, session] of [...this.incomingSessions]) {
      const lastActivity = Number(session.lastActivityAt || session.receivedAt) || 0;
      if (lastActivity > 0 && now - lastActivity > this.sessionTtlMs) {
        this.incomingSessions.delete(sessionId);
        this._releaseUpgradeTokensForSession(sessionId);
        this.events.emit(EngineEventType.TRANSFER_FAILED, {
          sessionId,
          errorMessage: 'Session expired',
          direction: 'receive'
        });
        removed += 1;
      }
    }
    return removed;
  }

  /** Stop the expiry timer when the engine shuts down. */
  dispose() {
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
    this.incomingSessions.clear();
    this.pendingApprovals.clear();
    this.upgradeTokens.clear();
  }
}

