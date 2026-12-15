import { defaultLogger } from '../utils/logger';

const logger = defaultLogger;
const MAX_ATTEMPTS = 3;
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const MAX_ACTIVE_CHALLENGES = 64;
const MAX_TRACKED_DEVICES = 1024;
const GLOBAL_FAILURE_WINDOW_MS = 5 * 60 * 1000;
const MAX_GLOBAL_FAILURES = 20;
const ATTEMPTS_STORAGE_KEY = 'localshare:pairing:failed-attempts';

/**
 * Perform constant-time string comparison to prevent timing attacks on PIN verification.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function constantTimeCompare(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') {
    return false;
  }
  const lengthA = a.length;
  const lengthB = b.length;
  let diff = lengthA ^ lengthB;

  const maxLen = Math.max(lengthA, lengthB);
  for (let i = 0; i < maxLen; i++) {
    const charA = i < lengthA ? a.charCodeAt(i) : 0;
    const charB = i < lengthB ? b.charCodeAt(i) : 0;
    diff |= charA ^ charB;
  }

  return diff === 0;
}

/**
 * Generate a random 6-digit numeric PIN.
 * @returns {string} 6-digit PIN string (e.g. "492015").
 */
export function generatePin() {
  const cryptoObj = typeof global !== 'undefined' ? /** @type {*} */ (global).crypto : null;
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    const range = 900000;
    const max = Math.floor(0x100000000 / range) * range;
    const buf = new Uint32Array(1);
    let value;
    do {
      cryptoObj.getRandomValues(buf);
      value = buf[0];
    } while (value >= max);
    return String(100000 + (value % range));
  }

  throw new Error('No CSPRNG available for PIN generation');
}

/**
 * Pairing engine managing trust evaluation, PIN challenges, and anti-brute-force rate limiting.
 */
export class PairingEngine {
  /**
   * @param {import('./trustStore').TrustStore} trustStore
   * @param {object} [options]
   * @param {boolean} [options.autoAcceptTrusted=false]
   * @param {boolean} [options.autoAcceptAll=false]
   * @param {(challenge: object) => void} [options.onChallenge]
   * @param {() => Promise<string>|string} [options.pinGenerator]
   * @param {{ getItem: (key: string) => Promise<string|null>, setItem: (key: string, value: string) => Promise<void> }} [options.persistence]
   */
  constructor(trustStore, options = {}) {
    this.trustStore = trustStore;
    this.settings = {
      // The default wire transport is plaintext HTTP, so a claimed fingerprint
      // is not proof of identity. Require the PIN unless the user opts in.
      autoAcceptTrusted: options.autoAcceptTrusted !== undefined ? options.autoAcceptTrusted : false,
      autoAcceptAll: options.autoAcceptAll !== undefined ? options.autoAcceptAll : false
    };
    this.onChallenge = options.onChallenge || null;
    this.pinGenerator = options.pinGenerator || generatePin;
    this.persistence = options.persistence || (trustStore && trustStore.persistence) || null;

    /** @type {Map<string, number>} deviceId -> consecutive failed attempt count */
    this.failedAttempts = new Map();

    /** @type {Map<string, { expectedPin: string, fingerprint: string, createdAt: number }>} deviceId -> active challenge */
    this.activeChallenges = new Map();
    /** @type {number[]} timestamps of recent wrong PINs across all device IDs */
    this.globalFailures = [];
    this._attemptsLoaded = false;
    this._evaluateChain = Promise.resolve();
  }

  _pruneChallenges(now) {
    for (const [deviceId, challenge] of this.activeChallenges.entries()) {
      if (now - challenge.createdAt > CHALLENGE_TTL_MS) {
        this.activeChallenges.delete(deviceId);
      }
    }
    while (this.activeChallenges.size >= MAX_ACTIVE_CHALLENGES) {
      let oldestId = null;
      let oldestAt = Infinity;
      for (const [deviceId, challenge] of this.activeChallenges.entries()) {
        if (challenge.createdAt < oldestAt) {
          oldestAt = challenge.createdAt;
          oldestId = deviceId;
        }
      }
      if (!oldestId) break;
      this.activeChallenges.delete(oldestId);
    }
  }

  _pruneGlobalFailures(now) {
    this.globalFailures = this.globalFailures.filter(
      (timestamp) => now - timestamp < GLOBAL_FAILURE_WINDOW_MS
    );
  }

  _trackDevice(deviceId, count) {
    this.failedAttempts.set(deviceId, count);
    while (this.failedAttempts.size > MAX_TRACKED_DEVICES) {
      const oldestId = this.failedAttempts.keys().next().value;
      this.failedAttempts.delete(oldestId);
    }
  }

  async _ensureAttemptsLoaded() {
    if (this._attemptsLoaded || !this.persistence) {
      this._attemptsLoaded = true;
      return;
    }
    this._attemptsLoaded = true;
    try {
      const raw = await this.persistence.getItem(ATTEMPTS_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      for (const [key, value] of Object.entries(parsed)) {
        const count = Number(value);
        if (Number.isFinite(count) && count > 0) {
          this.failedAttempts.set(key, count);
        }
      }
    } catch (err) {
      logger.warn('Failed loading pairing attempts:', err.message);
    }
  }

  async _persistAttempts() {
    if (!this.persistence) return;
    try {
      const serialized = {};
      for (const [key, value] of this.failedAttempts.entries()) {
        serialized[key] = value;
      }
      await this.persistence.setItem(ATTEMPTS_STORAGE_KEY, JSON.stringify(serialized));
    } catch (err) {
      logger.warn('Failed persisting pairing attempts:', err.message);
    }
  }

  /**
   * Update pairing policy settings.
   * @param {Partial<{ autoAcceptTrusted: boolean, autoAcceptAll: boolean }>} newSettings
   */
  updateSettings(newSettings) {
    this.settings = { ...this.settings, ...newSettings };
    logger.info('Updated pairing settings:', this.settings);
  }

  /**
   * Evaluate a pairing request for a device.
   * @param {string} deviceId
   * @param {string} fingerprint
   * @param {string} [candidatePin]
   * @returns {Promise<{ action: 'accept' | 'challenge' | 'reject', reason?: string, pin?: string }>}
   */
  evaluate(deviceId, fingerprint, candidatePin) {
    const run = () => this._evaluate(deviceId, fingerprint, candidatePin);
    const task = this._evaluateChain.then(run, run);
    this._evaluateChain = task.then(() => {}, () => {});
    return task;
  }

  /**
   * @param {string} deviceId
   * @param {string} fingerprint
   * @param {string} [candidatePin]
   * @returns {Promise<{ action: 'accept' | 'challenge' | 'reject', reason?: string, pin?: string }>}
   */
  async _evaluate(deviceId, fingerprint, candidatePin) {
    if (!deviceId) {
      return { action: 'reject', reason: 'invalid_device_id' };
    }

    await this._ensureAttemptsLoaded();

    const now = Date.now();
    this._pruneChallenges(now);
    this._pruneGlobalFailures(now);

    // Check failed attempts lockout (persisted across restarts)
    const attempts = this.failedAttempts.get(deviceId) || 0;
    if (attempts >= MAX_ATTEMPTS) {
      logger.warn(`Device ${deviceId} locked out due to too many failed PIN attempts`);
      return { action: 'reject', reason: 'too_many_attempts' };
    }

    // Check if device is already trusted
    let isTrusted = false;
    try {
      isTrusted = await this.trustStore.verify(deviceId, fingerprint);
    } catch (err) {
      logger.warn(`Trust verification failed for ${deviceId}:`, err.message);
      return { action: 'reject', reason: 'fingerprint_mismatch' };
    }

    if (isTrusted && this.settings.autoAcceptTrusted) {
      this.failedAttempts.delete(deviceId);
      await this._persistAttempts();
      return { action: 'accept' };
    }

    if (this.settings.autoAcceptAll) {
      this.failedAttempts.delete(deviceId);
      await this._persistAttempts();
      if (fingerprint) {
        await this.trustStore.trust(deviceId, fingerprint);
      }
      return { action: 'accept' };
    }

    // A rotating set of unknown device IDs must not bypass the per-device lockout.
    if (this.globalFailures.length >= MAX_GLOBAL_FAILURES) {
      return { action: 'reject', reason: 'rate_limited' };
    }

    // Device is unknown or requires PIN confirmation
    let active = this.activeChallenges.get(deviceId);

    // If no candidate PIN provided, reuse an unexpired challenge for the same
    // peer instead of rotating the PIN on every repeated handshake.
    if (!candidatePin) {
      const generated = active && active.fingerprint === (fingerprint || '')
        ? active.expectedPin
        : String(await this.pinGenerator());
      if (!active || active.expectedPin !== generated) {
        this._pruneChallenges(now);
        this.activeChallenges.set(deviceId, {
          expectedPin: generated,
          fingerprint: fingerprint || '',
          createdAt: now
        });
      }

      if (this.onChallenge) {
        this.onChallenge({
          deviceId,
          fingerprint,
          expectedPin: generated,
          mode: 'display'
        });
      }

      return { action: 'challenge', pin: generated };
    }

    // Candidate PIN was supplied — verify it
    const expected = active ? active.expectedPin : null;
    if (!expected) {
      return { action: 'reject', reason: 'no_active_challenge' };
    }

    const matches = constantTimeCompare(String(candidatePin), expected);
    if (matches) {
      // Success: reset attempts, clean challenge, trust device, accept
      this.failedAttempts.delete(deviceId);
      this.activeChallenges.delete(deviceId);
      this.globalFailures = [];
      const trustFingerprint = (active && active.fingerprint) || fingerprint;
      if (trustFingerprint) {
        await this.trustStore.trust(deviceId, trustFingerprint);
      }
      await this._persistAttempts();
      logger.info(`Device ${deviceId} successfully authenticated via PIN.`);
      return { action: 'accept' };
    }

    // Wrong PIN: increment attempt count
    const nextAttempts = attempts + 1;
    this._trackDevice(deviceId, nextAttempts);
    this.globalFailures.push(now);
    this._pruneGlobalFailures(now);
    await this._persistAttempts();
    logger.warn(`Device ${deviceId} provided wrong PIN. Attempt ${nextAttempts} of ${MAX_ATTEMPTS}`);

    if (nextAttempts >= MAX_ATTEMPTS) {
      this.activeChallenges.delete(deviceId);
      return { action: 'reject', reason: 'too_many_attempts' };
    }

    return { action: 'reject', reason: 'invalid_pin' };
  }

  /**
   * Verify a PIN against the fingerprint captured when the challenge was issued.
   * @param {string} deviceId
   * @param {string} pin
   */
  respondToChallenge(deviceId, pin) {
    const challenge = this.activeChallenges.get(deviceId);
    if (!challenge) {
      return Promise.resolve({ action: 'reject', reason: 'no_active_challenge' });
    }
    return this.evaluate(deviceId, challenge.fingerprint, pin);
  }

  /**
   * Drop a pending challenge without changing trust or attempt state.
   * @param {string} deviceId
   */
  clearChallenge(deviceId) {
    this.activeChallenges.delete(deviceId);
  }

  /**
   * Reset attempt count for a device (e.g. on manual unblock).
   * @param {string} deviceId
   */
  async resetAttempts(deviceId) {
    this.failedAttempts.delete(deviceId);
    this.activeChallenges.delete(deviceId);
    await this._persistAttempts();
  }
}
