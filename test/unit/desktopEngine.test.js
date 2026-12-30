const fs = require('fs');
const os = require('os');
const path = require('path');
const { DesktopEngine } = require('../../desktop/engine/desktop-node');

describe('DesktopEngine Self-Discovery Filter Tests (§8)', () => {
  let engine;
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-desk-unit-'));
    engine = new DesktopEngine({ stateFile: path.join(tmpDir, 'state.json') });
    engine.peers.clear();
  });

  afterEach(async () => {
    if (engine) await engine.stop();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('isSelfPeer identifies own fingerprint regardless of address', () => {
    expect(engine.isSelfPeer('192.168.9.9', 53318, engine.fingerprint)).toBe(true);
  });

  test('isSelfPeer identifies own loopback address on own gateway ports', () => {
    expect(engine.isSelfPeer('127.0.0.1', 53318, '')).toBe(true);
    expect(engine.isSelfPeer('127.0.0.1', 53317, '')).toBe(true);
  });

  test('isSelfPeer does not flag genuine remote peers', () => {
    expect(engine.isSelfPeer('10.99.99.99', 53318, 'FP-OTHER')).toBe(false);
  });

  test('handlePeerFound ignores this PC by deviceId', () => {
    let count = 0;
    engine.broadcastEvent = () => { count += 1; };
    engine.handlePeerFound({ deviceId: engine.deviceId, ip: '10.1.2.3', port: 53318 });
    expect(engine.peers.size).toBe(0);
    expect(count).toBe(0);
  });

  test('handlePeerFound ignores this PC by fingerprint', () => {
    engine.handlePeerFound({ fingerprint: engine.fingerprint, address: '10.1.2.3', port: 53318 });
    expect(engine.peers.size).toBe(0);
  });

  test('handlePeerFound ignores this PC by displayName', () => {
    engine.handlePeerFound({ alias: engine.selfDevice.displayName, ip: '10.1.2.3', port: 53318 });
    expect(engine.peers.size).toBe(0);
  });

  test('handlePeerFound ignores any local interface IP (loopback here)', () => {
    engine.handlePeerFound({ ip: '127.0.0.1', port: 53318, alias: 'Me' });
    expect(engine.peers.size).toBe(0);
  });

  test('requestIncomingApproval resolves accepted when user accepts', async () => {
    const events = [];
    engine.broadcastEvent = (type, data) => events.push({ type, data });

    const promise = engine.requestIncomingApproval({
      sessionId: 's1',
      sender: { deviceId: 'ph-1', displayName: 'Pixel' },
      files: [{ fileId: 'f1', fileName: 'a.txt', fileSize: 100 }]
    });

    const reqEvent = events.find((e) => e.type === 'incoming_request');
    expect(reqEvent).toBeDefined();
    expect(reqEvent.data.senderName).toBe('Pixel');
    expect(reqEvent.data.fileCount).toBe(1);
    expect(reqEvent.data.totalBytes).toBe(100);

    expect(engine.respondToRequest(reqEvent.data.requestId, true)).toBe(true);
    await expect(promise).resolves.toEqual({ accepted: true });
  });

  test('requestIncomingApproval resolves rejected when user declines', async () => {
    const events = [];
    engine.broadcastEvent = (type, data) => events.push({ type, data });

    const promise = engine.requestIncomingApproval({ files: {} });
    const reqEvent = events.find((e) => e.type === 'incoming_request');
    engine.respondToRequest(reqEvent.data.requestId, false);
    await expect(promise).resolves.toEqual({ accepted: false, reason: 'rejected_by_user' });
  });

  test('respondToRequest returns false for unknown requestId', () => {
    expect(engine.respondToRequest('nope', true)).toBe(false);
  });

  test('handlePeerFound registers a genuine remote peer (accepts address field)', () => {
    const events = [];
    engine.broadcastEvent = (type, data) => events.push({ type, data });

    engine.handlePeerFound({
      address: '10.99.99.99',
      port: 53317,
      fingerprint: 'FP-PHONE',
      alias: 'Pixel (Android)'
    });

    expect(engine.peers.size).toBe(1);
    const peer = engine.peers.get('FP-PHONE');
    expect(peer.address).toBe('10.99.99.99');
    expect(peer.displayName).toBe('Pixel (Android)');
    expect(events.some((e) => e.type === 'peer_found')).toBe(true);
  });

  test('deduplicates same device across LocalShare (53318), LocalSend (53317), and live connect', () => {
    engine.handlePeerFound({
      deviceId: 'ls-android-77',
      displayName: 'Pixel 8',
      address: '10.99.99.50',
      port: 53318,
      platform: 'android',
      fingerprint: 'FP-PIXEL-8'
    });
    expect(engine.peers.size).toBe(1);

    // LocalSend multicast sighting of the same IP/fingerprint must not create a second entry or downgrade port
    engine.handlePeerFound({
      deviceId: '10.99.99.50',
      alias: 'Pixel 8',
      address: '10.99.99.50',
      port: 53317,
      platform: 'localsend',
      fingerprint: 'FP-PIXEL-8'
    });
    expect(engine.peers.size).toBe(1);
    const [only] = Array.from(engine.peers.values());
    expect(only.port).toBe(53318);
    expect(only.platform).toBe('android');

    // Live connect without fingerprint must update the existing entry instead of creating a duplicate
    engine.upsertPeerRecord({
      deviceId: 'ls-android-77',
      displayName: 'Pixel 8',
      address: '10.99.99.50',
      port: 53318,
      platform: 'android'
    });
    expect(engine.peers.size).toBe(1);
  });

  test('setDisplayName updates selfDevice and rejects blank names', () => {
    expect(engine.setDisplayName('   ')).toBeNull();
    expect(engine.setDisplayName('  Rohan Studio PC  ')).toBe('Rohan Studio PC');
    expect(engine.selfDevice.displayName).toBe('Rohan Studio PC');
  });

  test('disconnectLivePeer clears connectedPeer and sets userDisconnected', () => {
    engine.connectedPeer = { deviceId: 'ph-1', address: '10.0.0.2', port: 53318 };
    engine.disconnectLivePeer();
    expect(engine.connectedPeer).toBeNull();
    expect(engine.userDisconnected).toBe(true);
  });

  test('allowSendPaths accepts regular files and rejects directories, missing paths, and non-strings', () => {
    const file = path.join(tmpDir, 'allowed.txt');
    fs.writeFileSync(file, 'hello');

    const added = engine.allowSendPaths([file, tmpDir, path.join(tmpDir, 'missing.txt'), 42]);

    expect(added).toEqual([fs.realpathSync.native(file)]);
    expect(engine.isSendPathAllowed(file)).toBe(true);
    expect(engine.isSendPathAllowed(tmpDir)).toBe(false);
    expect(engine.isSendPathAllowed(path.join(tmpDir, 'missing.txt'))).toBe(false);
  });

  test('sendFilesToPeer refuses a path the user never selected', async () => {
    const file = path.join(tmpDir, 'secret.txt');
    fs.writeFileSync(file, 'secret');

    await expect(engine.sendFilesToPeer(
      { address: '127.0.0.1', port: 1, displayName: 'Peer' },
      [{ name: 'secret.txt', path: file, size: 6 }]
    )).rejects.toMatchObject({ code: 'ESENDPATH' });
    expect(engine.transfers).toHaveLength(0);
  });

  test('resolveSafeReceivedFile allows files inside storageDir and rejects outside paths and directories', () => {
    const storageDir = path.join(tmpDir, 'received');
    fs.mkdirSync(storageDir, { recursive: true });
    const insideFile = path.join(storageDir, 'photo.jpg');
    const outsideFile = path.join(tmpDir, 'outside.txt');
    fs.writeFileSync(insideFile, 'img');
    fs.writeFileSync(outsideFile, 'out');
    engine.storageDir = storageDir;

    expect(engine.resolveSafeReceivedFile(insideFile)).toBe(fs.realpathSync.native(insideFile));
    expect(engine.resolveSafeReceivedFile(storageDir)).toBe('');
    expect(engine.resolveSafeReceivedFile(outsideFile)).toBe('');
    expect(engine.resolveSafeReceivedFile(path.join(storageDir, '..', 'outside.txt'))).toBe('');
  });

  test('recordTransfer caps history at 100 entries and updates existing records in place', () => {
    for (let i = 0; i < 120; i++) {
      engine.recordTransfer({ id: `tx-${i}`, fileName: `file-${i}.txt`, status: 'completed', timestamp: i });
    }
    expect(engine.transfers).toHaveLength(100);
    expect(engine.transfers[0].id).toBe('tx-119');

    engine.recordTransfer({ id: 'tx-119', status: 'failed' });
    expect(engine.transfers).toHaveLength(100);
    expect(engine.transfers[0].status).toBe('failed');
  });

  test('rememberPeerAccessToken persists token and supplies getPeerAuthHeaders', () => {
    const peer = { deviceId: 'dev-auth-1', address: '10.10.0.5', port: 53318 };
    engine.rememberPeerAccessToken(peer, 'secret-tok-123');
    expect(engine.getPeerAuthHeaders(peer)).toEqual({ 'x-localshare-token': 'secret-tok-123' });
    expect(engine.state.peerAccessTokens['id:dev-auth-1']).toBe('secret-tok-123');

    engine.rememberPeerAccessToken(peer, '');
    expect(engine.getPeerAuthHeaders(peer)).toEqual({});
  });

  test('listReceivedFilesAsync reads stored files asynchronously', async () => {
    const storageDir = path.join(tmpDir, 'recv-async');
    fs.mkdirSync(storageDir, { recursive: true });
    fs.writeFileSync(path.join(storageDir, 'doc.pdf'), 'pdfbytes');
    engine.storageDir = storageDir;

    const list = await engine.listReceivedFilesAsync();
    expect(list).toHaveLength(1);
    expect(list[0].name).toBe('doc.pdf');
    expect(list[0].size).toBe(8);
  });

  test('sendViaLocalShare uses session-scoped fileIds and notifies /v1/cancel on unverified commit', async () => {
    const http = require('http');
    const srcFile = path.join(tmpDir, 'payload.bin');
    fs.writeFileSync(srcFile, Buffer.from('hello-localshare'));
    const seen = [];
    let cancelReceived = null;
    const cancelPromise = new Promise((resolve) => { cancelReceived = resolve; });
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        seen.push({ url: req.url, body: raw, headers: req.headers });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (req.url === '/v1/session') {
          res.end(JSON.stringify({ accepted: true, stream: true, sessionToken: 'tok-xyz', resume: {} }));
        } else if (req.url === '/v1/stream') {
          res.end(JSON.stringify({ received: 16 }));
        } else if (req.url === '/v1/file/commit') {
          res.end(JSON.stringify({ verified: false }));
        } else if (req.url === '/v1/cancel') {
          res.end(JSON.stringify({ cancelled: true }));
          cancelReceived(raw);
        } else {
          res.end('{}');
        }
      });
    });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    try {
      const entry = { bytesTransferred: 0, totalBytes: 16, startTime: Date.now() };
      await expect(engine.sendViaLocalShare(
        { address: '127.0.0.1', port, displayName: 'Phone' },
        [{ name: 'payload.bin', path: srcFile, size: 16, type: 'application/octet-stream' }],
        entry,
        'sess-scope-1'
      )).rejects.toThrow(/Failed to commit/);
      const cancelBody = JSON.parse(await cancelPromise);
      expect(cancelBody).toEqual({ sessionId: 'sess-scope-1' });
      const sessReq = JSON.parse(seen.find((r) => r.url === '/v1/session').body);
      expect(sessReq.files[0].fileId).toBe('sess-scope-1-file-1');
      const cancelReq = seen.find((r) => r.url === '/v1/cancel');
      expect(cancelReq.headers['x-localshare-session-token']).toBe('tok-xyz');
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });
});
