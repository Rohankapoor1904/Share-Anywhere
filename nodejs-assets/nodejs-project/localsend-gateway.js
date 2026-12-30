const http = require('http');
const dgram = require('dgram');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const fsService = require('./fs-service');

const LOCALSEND_PORT = 53317;
const LOCALSEND_PORT_FALLBACKS = [LOCALSEND_PORT, 53327, 53337];
const MAX_JSON_BODY_BYTES = 4 * 1024 * 1024;
const MAX_ACTIVE_SESSIONS = 64;
const DEFAULT_SESSION_TTL_MS = 10 * 60 * 1000;
const DEFAULT_DISK_RESERVE_BYTES = 64 * 1024 * 1024;
const SAFE_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * Report an expected, non-fatal network error (multicast unsupported, a stray
 * UDP packet). Printed only with LOCALSHARE_DEBUG so normal operation stays quiet.
 * @param {string} context
 * @param {any} err
 */
function logIgnored(context, err) {
  if (process.env.LOCALSHARE_DEBUG) {
    console.warn(`[LocalSendGateway] ${context}:`, err && err.message ? err.message : err);
  }
}
const MULTICAST_ADDR = '224.0.0.167';

class LocalSendGateway {
  /**
   * @param {object} [options]
   * @param {number} [options.port=53317]
   * @param {number[]} [options.portCandidates] - Ordered HTTP ports to try; defaults to 53317/53327/53337.
   * @param {number} [options.discoveryPort=53317] - UDP discovery port, independent of the HTTP port.
   * @param {number} [options.minFreeBytes] - Free space kept in reserve before accepting an upload.
   * @param {number} [options.sessionTtlMs] - Idle sessions older than this are cancelled.
   * @param {string} [options.storageDir]
   * @param {string} [options.alias='LocalShare Device']
   * @param {string} [options.deviceType='mobile']
   * @param {string} [options.fingerprint]
   * @param {boolean} [options.enableMulticast]
   * @param {(peer: object) => void} [options.onPeerFound]
   * @param {(req: object) => Promise<{ accepted: boolean }>} [options.onUploadRequest]
   * @param {(fileInfo: object) => void} [options.onFileReceived]
   */
  constructor(options = {}) {
    const requestedPort = options.port !== undefined ? options.port : LOCALSEND_PORT;
    this.port = requestedPort;
    const candidates = Array.isArray(options.portCandidates)
      ? options.portCandidates.filter((p) => Number.isInteger(p) && p >= 0 && p <= 65535)
      : (requestedPort === LOCALSEND_PORT ? LOCALSEND_PORT_FALLBACKS : [requestedPort]);
    this.portCandidates = candidates.includes(requestedPort) ? candidates : [requestedPort, ...candidates];
    this.discoveryPort = options.discoveryPort !== undefined ? options.discoveryPort : LOCALSEND_PORT;
    this.minFreeBytes = Number.isFinite(options.minFreeBytes)
      ? Math.max(0, options.minFreeBytes)
      : DEFAULT_DISK_RESERVE_BYTES;
    this.sessionTtlMs = Number.isFinite(options.sessionTtlMs) && options.sessionTtlMs > 0
      ? options.sessionTtlMs
      : DEFAULT_SESSION_TTL_MS;
    this.storageDir = options.storageDir || path.join(__dirname, 'temp_storage');
    this.alias = options.alias || 'LocalShare Device';
    this.deviceType = options.deviceType || 'mobile';
    this.fingerprint = options.fingerprint || crypto.randomBytes(16).toString('hex');
    this.enableMulticast = options.enableMulticast !== undefined ? options.enableMulticast : (this.port !== 0);
    this.onPeerFound = options.onPeerFound || (() => {});
    this.onUploadRequest = options.onUploadRequest || (async () => ({ accepted: true }));
    this.onFileReceived = options.onFileReceived || null;

    this.httpServer = null;
    this.udpSocket = null;
    this.sessions = new Map();
    /** @type {Map<string, Set<import('fs').WriteStream>>} */
    this.uploadStreams = new Map();
    /** @type {Map<string, Set<string>>} */
    this.uploadPaths = new Map();
    this.sessionSweepTimer = null;

    if (!fs.existsSync(this.storageDir)) {
      fs.mkdirSync(this.storageDir, { recursive: true });
    }
  }

  /**
   * Start LocalSend HTTP server and multicast listener.
   */
  async start() {
    if (this.sessionSweepTimer) {
      clearInterval(this.sessionSweepTimer);
      this.sessionSweepTimer = null;
    }
    await this.startHttpServer();
    if (this.enableMulticast) {
      try {
        this.startMulticast();
      } catch (err) {
        // Multicast may fail on restricted platforms or loopback test environments; HTTP is primary
        logIgnored('multicast start', err);
      }
    }
    this.sessionSweepTimer = setInterval(
      () => this.pruneExpiredSessions(),
      Math.min(60000, Math.max(1000, this.sessionTtlMs))
    );
    if (this.sessionSweepTimer.unref) this.sessionSweepTimer.unref();
  }

  /**
   * Stop LocalSend servers.
   */
  async stop() {
    if (this.sessionSweepTimer) {
      clearInterval(this.sessionSweepTimer);
      this.sessionSweepTimer = null;
    }
    // LocalSend uploads cannot resume after restart, so drop their partial files now.
    for (const sessionId of [...this.sessions.keys()]) {
      this.cancelSession(sessionId);
    }
    if (this.httpServer) {
      const server = this.httpServer;
      this.httpServer = null;
      if (server.listening) {
        await new Promise((resolve) => {
          server.close(() => resolve());
          // Don't let an open upload or keep-alive socket block shutdown.
          if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        });
      }
    }
    if (this.udpSocket) {
      const socket = this.udpSocket;
      this.udpSocket = null;
      try {
        socket.close();
      } catch (err) {
        // UDP socket might already be closed
        logIgnored('udp close', err);
      }
    }
  }

  startHttpServer() {
    return new Promise((resolve, reject) => {
      const createServer = () => {
        // requestTimeout 0: a single large upload may legitimately take longer than 5 minutes.
        const server = http.createServer({ requestTimeout: 0 }, (req, res) => {
          this.handleHttp(req, res).catch((err) => {
            console.error('[LocalSendGateway] Unhandled request error:', err);
            if (!res.headersSent) {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'Internal server error' }));
            } else {
              res.destroy();
            }
          });
        });
        server.on('connection', (socket) => {
          socket.setNoDelay(true);
          socket.setKeepAlive(true, 10000);
        });
        return server;
      };

      let index = 0;
      let settled = false;
      const tryListen = () => {
        if (settled) return;
        if (index >= this.portCandidates.length) {
          settled = true;
          this.httpServer = null;
          reject(Object.assign(new Error('No available LocalSend HTTP port'), { code: 'EADDRINUSE' }));
          return;
        }
        const candidate = this.portCandidates[index++];
        const server = createServer();
        this.httpServer = server;
        const onError = (err) => {
          server.removeListener('error', onError);
          if (/** @type {any} */ (err).code === 'EADDRINUSE' || /** @type {any} */ (err).code === 'EACCES') {
            tryListen();
            return;
          }
          settled = true;
          this.httpServer = null;
          reject(err);
        };
        server.once('error', onError);
        server.listen(candidate, '0.0.0.0', () => {
          server.removeListener('error', onError);
          if (settled) return;
          settled = true;
          const addr = server.address();
          this.port = typeof addr === 'object' && addr ? addr.port : candidate;
          server.on('error', (err) => {
            console.error('[LocalSendGateway] HTTP server error:', err.message);
          });
          resolve();
        });
      };
      tryListen();
    });
  }

  startMulticast() {
    this.udpSocket = dgram.createSocket({ type: 'udp4', reuseAddr: true });

    // Without a listener, a socket error (port in use, send failure) crashes the process.
    this.udpSocket.on('error', (err) => {
      console.warn('[LocalSendGateway] UDP socket error:', err.message);
    });

    this.udpSocket.on('message', (msg, rinfo) => {
      try {
        const payload = JSON.parse(msg.toString('utf8'));
        const isSelf = payload.fingerprint === this.fingerprint || payload.alias === this.alias;
        if (payload.alias && !isSelf) {
          this.onPeerFound({
            deviceId: payload.fingerprint || rinfo.address,
            displayName: payload.alias,
            address: rinfo.address,
            port: payload.port || LOCALSEND_PORT,
            platform: 'localsend',
            fingerprint: payload.fingerprint,
            protocolVersion: 2
          });
        }
      } catch (err) {
        logIgnored('non-JSON UDP packet', err);
      }
    });

    this.udpSocket.bind(this.discoveryPort, () => {
      try {
        this.udpSocket.setBroadcast(true);
        // Do not receive our own multicast announcements back as a peer
        this.udpSocket.setMulticastLoopback(false);
        this.udpSocket.addMembership(MULTICAST_ADDR);
      } catch (err) {
        // Interface may not support multicast membership; broadcast remains active
        logIgnored('multicast membership', err);
      }
    });
  }

  /**
   * LocalSend discovery payload. `port` is the actual HTTP port, which may differ
   * from the fixed UDP discovery port after an EADDRINUSE fallback.
   * @returns {object}
   */
  buildAnnouncement() {
    return {
      alias: this.alias,
      version: '2.2',
      deviceModel: 'LocalShare',
      deviceType: this.deviceType,
      fingerprint: this.fingerprint,
      port: this.port,
      protocol: 'http',
      download: true,
      announcement: true
    };
  }

  /**
   * Broadcast LocalSend presence announcement over UDP multicast and broadcast.
   */
  broadcastAnnouncement() {
    if (!this.udpSocket || !this.discoveryPort) return;

    const message = JSON.stringify(this.buildAnnouncement());

    // Send to the fixed discovery port; `port` in the payload advertises the HTTP port.
    this.udpSocket.send(message, 0, message.length, this.discoveryPort, MULTICAST_ADDR);

    // Also send to local broadcast address for routers with multicast filtering
    try {
      this.udpSocket.send(message, 0, message.length, this.discoveryPort, '255.255.255.255');
    } catch (err) {
      logIgnored('broadcast send', err);
    }
  }

  announcePresence() {
    this.broadcastAnnouncement();
  }

  /**
   * Stop tracking an upload. When `removeFile` is true, delete the destination
   * file too (aborted/failed/cancelled uploads must not leave a partial file).
   * @param {string} sessionId
   * @param {string} destPath
   * @param {import('fs').WriteStream|null} fileStream
   * @param {boolean} removeFile
   */
  releaseUpload(sessionId, destPath, fileStream, removeFile) {
    if (fileStream) {
      const streams = this.uploadStreams.get(sessionId);
      if (streams) {
        streams.delete(fileStream);
        if (streams.size === 0) this.uploadStreams.delete(sessionId);
      }
    }
    const paths = this.uploadPaths.get(sessionId);
    if (paths) {
      paths.delete(destPath);
      if (paths.size === 0) this.uploadPaths.delete(sessionId);
    }
    if (!removeFile) return;
    try {
      if (fs.existsSync(destPath)) fs.unlinkSync(destPath);
    } catch (err) {
      logIgnored('upload cleanup', err);
    }
  }

  /**
   * Remove an upload session, destroy its active streams, and delete partial files.
   * @param {string} sessionId
   * @returns {{ ok: boolean, sessionId: string, removedFiles: string[] }}
   */
  cancelSession(sessionId) {
    if (!SAFE_ID_PATTERN.test(String(sessionId || ''))) {
      return { ok: false, sessionId: String(sessionId || ''), removedFiles: [] };
    }
    this.sessions.delete(sessionId);
    const streams = this.uploadStreams.get(sessionId);
    if (streams) {
      for (const stream of streams) stream.destroy();
      this.uploadStreams.delete(sessionId);
    }
    const paths = this.uploadPaths.get(sessionId);
    const removedFiles = [];
    if (paths) {
      for (const destPath of paths) {
        try {
          if (fs.existsSync(destPath)) {
            fs.unlinkSync(destPath);
            removedFiles.push(path.basename(destPath));
          }
        } catch (err) {
          logIgnored('cancel upload cleanup', err);
        }
      }
      this.uploadPaths.delete(sessionId);
    }
    return { ok: true, sessionId, removedFiles };
  }

  /**
   * Cancel sessions with no activity for `sessionTtlMs`.
   * @param {number} [now]
   * @returns {number}
   */
  pruneExpiredSessions(now = Date.now()) {
    let removed = 0;
    for (const [sessionId, session] of [...this.sessions]) {
      const lastActivity = Number(session.lastActivityAt || session.createdAt) || 0;
      if (lastActivity > 0 && now - lastActivity > this.sessionTtlMs) {
        this.cancelSession(sessionId);
        removed += 1;
      }
    }
    return removed;
  }

  async handleHttp(req, res) {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const method = req.method.toUpperCase();
    const pathname = url.pathname;

    try {
      if (pathname === '/api/localsend/v2/info' && method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          alias: this.alias,
          version: '2.2',
          deviceModel: 'LocalShare Client',
          deviceType: this.deviceType,
          fingerprint: this.fingerprint,
          port: this.port,
          protocol: 'http',
          download: true
        }));
        return;
      }

      if (pathname === '/api/localsend/v2/register' && method === 'POST') {
        const body = await this.readJsonBody(req);
        this.onPeerFound({
          deviceId: body.fingerprint || req.socket.remoteAddress,
          displayName: body.alias || 'LocalSend Peer',
          address: req.socket.remoteAddress,
          port: body.port || LOCALSEND_PORT,
          platform: 'localsend',
          fingerprint: body.fingerprint,
          protocolVersion: 2
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }

      if (pathname === '/api/localsend/v2/prepare-upload' && method === 'POST') {
        const body = await this.readJsonBody(req);
        const filesObj = body.files || {};
        let totalBytes = 0;
        for (const file of Object.values(filesObj)) {
          totalBytes += Math.max(0, Number(file && file.size) || 0);
        }
        if (!fsService.hasDiskSpace(this.storageDir, totalBytes, this.minFreeBytes)) {
          res.writeHead(507, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            error: 'Not enough free disk space',
            requiredBytes: totalBytes,
            freeBytes: fsService.getFreeDiskSpace(this.storageDir)
          }));
          return;
        }
        if (this.sessions.size >= MAX_ACTIVE_SESSIONS) {
          this.pruneExpiredSessions();
          if (this.sessions.size >= MAX_ACTIVE_SESSIONS) {
            res.writeHead(429, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Too many active upload sessions' }));
            return;
          }
        }

        const evalRes = await this.onUploadRequest(body);
        if (!evalRes.accepted) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Transfer rejected' }));
          return;
        }

        const sessionId = crypto.randomBytes(8).toString('hex');
        const tokenMap = {};

        for (const fileId of Object.keys(filesObj)) {
          tokenMap[fileId] = crypto.randomBytes(16).toString('hex');
        }

        this.sessions.set(sessionId, {
          info: body.info,
          files: filesObj,
          tokens: tokenMap,
          createdAt: Date.now(),
          lastActivityAt: Date.now()
        });

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          sessionId,
          files: tokenMap
        }));
        return;
      }

      if (pathname === '/api/localsend/v2/upload' && method === 'POST') {
        const sessionId = url.searchParams.get('sessionId');
        const fileId = url.searchParams.get('fileId');
        const token = url.searchParams.get('token');

        const session = this.sessions.get(sessionId);
        const expectedToken = session && fileId && Object.prototype.hasOwnProperty.call(session.tokens, fileId)
          ? session.tokens[fileId]
          : null;
        if (!expectedToken || !token || expectedToken !== token) {
          req.resume();
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid sessionId or token' }));
          return;
        }
        session.lastActivityAt = Date.now();
        // Upload tokens are single-use.
        delete session.tokens[fileId];

        // The sender controls fileName: keep only a safe base name so it cannot
        // climb out of the storage folder, and never overwrite an existing file.
        const fileMeta = session.files[fileId] || {};
        const fallbackName = fsService.sanitizeFileName(`${fileId}.bin`, 'upload.bin');
        const safeName = fsService.sanitizeFileName(fileMeta.fileName, fallbackName);
        const destPath = fsService.uniquePath(path.join(this.storageDir, safeName));
        const fileStream = fs.createWriteStream(destPath, { highWaterMark: 2 * 1024 * 1024 });
        const streams = this.uploadStreams.get(sessionId) || new Set();
        streams.add(fileStream);
        this.uploadStreams.set(sessionId, streams);
        const paths = this.uploadPaths.get(sessionId) || new Set();
        paths.add(destPath);
        this.uploadPaths.set(sessionId, paths);

        let finished = false;
        const abortUpload = () => {
          if (finished) return;
          finished = true;
          this.releaseUpload(sessionId, destPath, fileStream, true);
          fileStream.destroy();
        };

        req.on('error', (err) => {
          abortUpload();
          fileStream.destroy(err);
        });
        req.on('aborted', abortUpload);
        req.on('close', () => {
          if (!req.complete) abortUpload();
        });
        req.on('data', () => { session.lastActivityAt = Date.now(); });
        req.pipe(fileStream);

        fileStream.on('finish', () => {
          if (finished) return;
          finished = true;
          this.releaseUpload(sessionId, destPath, fileStream, false);
          if (this.onFileReceived) {
            let fileSize = 0;
            try {
              fileSize = fs.statSync(destPath).size;
            } catch (err) {
              console.warn('[LocalSendGateway] Could not stat received file:', err.message);
            }
            this.onFileReceived({
              sessionId,
              fileId,
              fileName: path.basename(destPath),
              savedPath: destPath,
              fileSize
            });
          }
          if (!res.destroyed && !res.writableEnded) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: 'ok', fileId }));
          }
        });

        fileStream.on('error', (err) => {
          req.unpipe(fileStream);
          req.resume();
          if (!finished) {
            finished = true;
            this.releaseUpload(sessionId, destPath, fileStream, true);
          }
          if (!res.headersSent && !res.destroyed && !res.writableEnded) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }

      if (pathname === '/api/localsend/v2/cancel' && method === 'POST') {
        const sessionId = url.searchParams.get('sessionId');
        if (!sessionId || !SAFE_ID_PATTERN.test(sessionId)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid sessionId' }));
          return;
        }
        const result = this.cancelSession(sessionId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', ...result }));
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Endpoint not found' }));
    } catch (err) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.writeHead(err.statusCode || 500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
  }

  readJsonBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      let settled = false;
      req.on('data', (chunk) => {
        if (settled) return;
        size += chunk.length;
        if (size > MAX_JSON_BODY_BYTES) {
          settled = true;
          req.resume();
          reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (settled) return;
        settled = true;
        const data = Buffer.concat(chunks).toString('utf8');
        try {
          resolve(data ? JSON.parse(data) : {});
        } catch (err) {
          reject(Object.assign(new Error(`Invalid JSON: ${err.message}`), { statusCode: 400 }));
        }
      });
      req.on('error', (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      });
    });
  }
}

module.exports = {
  LocalSendGateway,
  LOCALSEND_PORT
};
