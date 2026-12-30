const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { LocalSendGateway } = require('../../nodejs-assets/nodejs-project/localsend-gateway');

function listenOnRandomPort(server, host = '0.0.0.0') {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => resolve(server.address().port));
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server || !server.listening) {
      resolve();
      return;
    }
    server.close(() => resolve());
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  });
}

function makeRequest(options, postData) {
  return new Promise((resolve, reject) => {
    const req = http.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => {
        data += chunk;
      });
      res.on('end', () => {
        try {
          const json = data ? JSON.parse(data) : {};
          resolve({ statusCode: res.statusCode, headers: res.headers, body: json });
        } catch {
          resolve({ statusCode: res.statusCode, headers: res.headers, rawBody: data });
        }
      });
    });

    req.on('error', reject);

    if (postData) {
      if (Buffer.isBuffer(postData) || typeof postData === 'string') {
        req.write(postData);
      } else {
        req.write(JSON.stringify(postData));
      }
    }
    req.end();
  });
}

describe('LocalSend v2.2 Interop Real-HTTP Integration Tests (§9, §12.2)', () => {
  let server;
  let testPort;
  let testDir;

  beforeAll(async () => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localsend-integ-'));
    server = new LocalSendGateway({
      port: 0, // dynamic port
      storageDir: testDir,
      alias: 'LocalShare Test Host'
    });
    await server.start();
    testPort = server.httpServer.address().port;
  });

  afterAll(async () => {
    await server.stop();
    if (fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });

  test('GET /api/localsend/v2/info returns valid v2.2 metadata', async () => {
    const res = await makeRequest({
      hostname: '127.0.0.1',
      port: testPort,
      path: '/api/localsend/v2/info',
      method: 'GET'
    });

    expect(res.statusCode).toBe(200);
    expect(res.body.version).toBe('2.2');
    expect(res.body.alias).toBe('LocalShare Test Host');
    expect(res.body.protocol).toBe('http');
  });

  test('LocalSend file upload flow lands file verified on disk', async () => {
    const fileBytes = Buffer.from('Hello from LocalSend client test payload!');
    const fileId = 'ls-file-1';
    const fileName = 'hello_localsend.txt';

    // 1. Prepare upload
    const prepareRes = await makeRequest({
      hostname: '127.0.0.1',
      port: testPort,
      path: '/api/localsend/v2/prepare-upload',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }
    }, {
      info: {
        alias: 'External LocalSend App',
        deviceModel: 'Linux PC'
      },
      files: {
        [fileId]: {
          id: fileId,
          fileName,
          size: fileBytes.length,
          fileType: 'text/plain'
        }
      }
    });

    expect(prepareRes.statusCode).toBe(200);
    const { sessionId, files } = prepareRes.body;
    expect(sessionId).toBeDefined();
    const token = files[fileId];
    expect(token).toBeDefined();

    // 2. Upload file bytes
    const uploadRes = await makeRequest({
      hostname: '127.0.0.1',
      port: testPort,
      path: `/api/localsend/v2/upload?sessionId=${sessionId}&fileId=${fileId}&token=${token}`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': fileBytes.length
      }
    }, fileBytes);

    expect(uploadRes.statusCode).toBe(200);
    expect(uploadRes.body.status).toBe('ok');

    // 3. Verify file exists on disk
    const savedPath = path.join(testDir, fileName);
    expect(fs.existsSync(savedPath)).toBe(true);
    const diskContent = fs.readFileSync(savedPath);
    expect(diskContent.equals(fileBytes)).toBe(true);
  });

  test('the discovery announcement advertises the actual HTTP port', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'localsend-announce-'));
    const gateway = new LocalSendGateway({
      port: 0,
      discoveryPort: 53317,
      enableMulticast: false,
      storageDir: dir
    });
    try {
      await gateway.start();
      const announcement = gateway.buildAnnouncement();
      expect(announcement.port).toBe(gateway.port);
      expect(announcement.port).toBe(gateway.httpServer.address().port);
      expect(announcement.announcement).toBe(true);
    } finally {
      await gateway.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the LocalSend HTTP server falls back to the next candidate port', async () => {
    const blocker = http.createServer();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'localsend-port-'));
    let gateway;
    try {
      const busyPort = await listenOnRandomPort(blocker);
      gateway = new LocalSendGateway({
        port: busyPort,
        portCandidates: [busyPort, 0],
        enableMulticast: false,
        storageDir: dir
      });

      await gateway.start();
      expect(gateway.port).not.toBe(busyPort);
      expect(gateway.port).toBeGreaterThan(0);
    } finally {
      if (gateway) await gateway.stop();
      await closeServer(blocker);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('prepare-upload returns 507 when the declared bytes do not fit', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'localsend-disk-'));
    const gateway = new LocalSendGateway({
      port: 0,
      enableMulticast: false,
      minFreeBytes: Number.MAX_SAFE_INTEGER,
      storageDir: dir
    });
    try {
      await gateway.start();
      const res = await makeRequest({
        hostname: '127.0.0.1',
        port: gateway.port,
        path: '/api/localsend/v2/prepare-upload',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      }, {
        info: { alias: 'No Space Sender' },
        files: { 'ls-nospace': { id: 'ls-nospace', fileName: 'big.bin', size: 1024, fileType: 'application/octet-stream' } }
      });

      expect(res.statusCode).toBe(507);
      expect(res.body.error).toContain('disk space');
      expect(gateway.sessions.size).toBe(0);
    } finally {
      await gateway.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('cancel stops an in-flight upload and deletes the partial file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'localsend-cancel-'));
    const gateway = new LocalSendGateway({ port: 0, enableMulticast: false, storageDir: dir });
    let uploadReq;
    try {
      await gateway.start();
      const fileId = 'ls-cancel';
      const fileName = 'cancel-me.bin';
      const prep = await makeRequest({
        hostname: '127.0.0.1',
        port: gateway.port,
        path: '/api/localsend/v2/prepare-upload',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      }, {
        info: { alias: 'Cancel Sender' },
        files: { [fileId]: { id: fileId, fileName, size: 1024 * 1024, fileType: 'application/octet-stream' } }
      });
      expect(prep.statusCode).toBe(200);
      const { sessionId, files } = prep.body;

      uploadReq = http.request({
        hostname: '127.0.0.1',
        port: gateway.port,
        path: `/api/localsend/v2/upload?sessionId=${sessionId}&fileId=${fileId}&token=${files[fileId]}`,
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': 1024 * 1024 }
      });
      let uploadError = null;
      uploadReq.on('error', (err) => { uploadError = err; });
      uploadReq.write(Buffer.alloc(64 * 1024, 7));
      await new Promise((resolve) => setTimeout(resolve, 100));

      const cancel = await makeRequest({
        hostname: '127.0.0.1',
        port: gateway.port,
        path: `/api/localsend/v2/cancel?sessionId=${sessionId}`,
        method: 'POST'
      });
      expect(cancel.statusCode).toBe(200);
      expect(cancel.body.ok).toBe(true);
      expect(gateway.sessions.has(sessionId)).toBe(false);

      uploadReq.destroy();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(fs.readdirSync(dir).filter((name) => name.startsWith('cancel-me'))).toEqual([]);
      expect(uploadError === null || typeof uploadError.message === 'string').toBe(true);
    } finally {
      if (uploadReq && !uploadReq.destroyed) uploadReq.destroy();
      await gateway.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('pruneExpiredSessions drops an idle upload session', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'localsend-prune-'));
    const gateway = new LocalSendGateway({ port: 0, enableMulticast: false, storageDir: dir });
    try {
      await gateway.start();
      const prep = await makeRequest({
        hostname: '127.0.0.1',
        port: gateway.port,
        path: '/api/localsend/v2/prepare-upload',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      }, {
        info: { alias: 'Idle Sender' },
        files: { 'ls-idle': { id: 'ls-idle', fileName: 'idle.bin', size: 10, fileType: 'application/octet-stream' } }
      });
      const { sessionId } = prep.body;
      gateway.sessions.get(sessionId).lastActivityAt = Date.now() - gateway.sessionTtlMs - 1;

      expect(gateway.pruneExpiredSessions()).toBe(1);
      expect(gateway.sessions.has(sessionId)).toBe(false);
    } finally {
      await gateway.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('an upload cannot leave the storage folder, and its token is single-use', async () => {
    const bytes = Buffer.from('escape attempt');
    const fileId = 'ls-evil';
    const prep = await makeRequest({
      hostname: '127.0.0.1',
      port: testPort,
      path: '/api/localsend/v2/prepare-upload',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }
    }, {
      info: { alias: 'Hostile Sender' },
      files: {
        [fileId]: { id: fileId, fileName: '../../escaped_localsend.txt', size: bytes.length, fileType: 'text/plain' }
      }
    });
    expect(prep.statusCode).toBe(200);
    const { sessionId, files } = prep.body;
    const upload = () => makeRequest({
      hostname: '127.0.0.1',
      port: testPort,
      path: `/api/localsend/v2/upload?sessionId=${sessionId}&fileId=${fileId}&token=${files[fileId]}`,
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': bytes.length }
    }, bytes);

    const first = await upload();
    expect(first.statusCode).toBe(200);
    expect(fs.existsSync(path.join(testDir, 'escaped_localsend.txt'))).toBe(true);
    expect(fs.existsSync(path.resolve(testDir, '..', '..', 'escaped_localsend.txt'))).toBe(false);

    const replay = await upload();
    expect(replay.statusCode).toBe(403);
  });
});
