const { ReceiveController } = require('../../src/engine/receiveController');
const { EngineEventEmitter, EngineEventType } = require('../../src/engine/EngineEvents');
const { TrustStore, InMemoryTrustPersistence } = require('../../src/engine/trustStore');
const { PairingEngine } = require('../../src/engine/pairing');

describe('ReceiveController Incoming Session Tests (§6, §8)', () => {
  function buildController() {
    const events = new EngineEventEmitter();
    const trustStore = new TrustStore(new InMemoryTrustPersistence());
    const pairing = new PairingEngine(trustStore, {
      autoAcceptTrusted: true,
      autoAcceptAll: false
    });
    const controller = new ReceiveController({ events, trustStore, pairing });
    return { events, trustStore, pairing, controller };
  }

  test('Accepts a native Android { sessionId, rawJson } payload without crashing', async () => {
    const { events, trustStore, controller } = buildController();
    await trustStore.trust('sender-device-1', 'FP-SENDER');

    const rawJson = JSON.stringify({
      sessionId: 'sess-native-1',
      sender: {
        deviceId: 'sender-device-1',
        displayName: 'PC Host',
        address: '192.168.1.20',
        port: 53318,
        fingerprint: 'FP-SENDER',
        platform: 'desktop'
      },
      files: [
        { fileId: 'f-1', fileName: 'photo.jpg', fileSize: 2048, mimeType: 'image/jpeg', sha256: 'abc' }
      ],
      pin: null
    });

    let queued = null;
    events.on(EngineEventType.TRANSFER_QUEUED, (t) => { queued = t; });

    const result = await controller.handleIncomingSession({ sessionId: 'sess-native-1', rawJson });

    expect(result.accepted).toBe(true);
    expect(queued).not.toBeNull();
    expect(queued.direction).toBe('receive');
    expect(queued.fileName).toBe('photo.jpg');
    expect(queued.totalBytes).toBe(2048);
  });

  test('Rejects malformed rawJson instead of throwing', async () => {
    const { controller } = buildController();
    const result = await controller.handleIncomingSession({ sessionId: 'bad', rawJson: '{not-json' });
    expect(result.accepted).toBe(false);
    expect(result.reason).toBe('invalid_payload');
  });

  test('Rejects a session with no sender device id instead of crashing', async () => {
    const { controller } = buildController();
    const result = await controller.handleIncomingSession({ sessionId: 'no-sender', files: [] });
    expect(result.accepted).toBe(false);
    expect(result.reason).toBe('invalid_payload');
  });

  test('Still accepts a pre-parsed PC session object', async () => {
    const { trustStore, controller } = buildController();
    await trustStore.trust('pc-device', 'FP-PC');

    const result = await controller.handleIncomingSession({
      sessionId: 'sess-pc-1',
      sender: { deviceId: 'pc-device', fingerprint: 'FP-PC', displayName: 'PC', port: 53318 },
      files: [{ fileId: 'f-1', fileName: 'doc.pdf', fileSize: 10, sha256: 'x' }]
    });

    expect(result.accepted).toBe(true);
  });

  test('pruneExpiredSessions drops an idle session and emits a failure', async () => {
    const { events, trustStore, controller } = buildController();
    await trustStore.trust('stale-device', 'FP-STALE');
    await controller.handleIncomingSession({
      sessionId: 'sess-stale',
      sender: { deviceId: 'stale-device', fingerprint: 'FP-STALE', displayName: 'Stale', port: 53318 },
      files: [{ fileId: 'f-stale', fileName: 'stale.bin', fileSize: 10, sha256: 'x' }]
    });
    const session = controller.incomingSessions.get('sess-stale');
    session.lastActivityAt = Date.now() - controller.sessionTtlMs - 1;

    let failed = null;
    events.on(EngineEventType.TRANSFER_FAILED, (payload) => { failed = payload; });

    expect(controller.pruneExpiredSessions()).toBe(1);
    expect(controller.incomingSessions.has('sess-stale')).toBe(false);
    expect(failed).not.toBeNull();
    expect(failed.sessionId).toBe('sess-stale');
    expect(failed.errorMessage).toBe('Session expired');
  });

  test('handleFileReceived keeps multi-file session alive until all files finish', async () => {
    const { events, trustStore, controller } = buildController();
    await trustStore.trust('multi-device', 'FP-MULTI');
    await controller.handleIncomingSession({
      sessionId: 'sess-multi',
      sender: { deviceId: 'multi-device', fingerprint: 'FP-MULTI', displayName: 'Multi', port: 53318 },
      files: [
        { fileId: 'f-1', fileName: 'one.bin', fileSize: 10, sha256: 'x' },
        { fileId: 'f-2', fileName: 'two.bin', fileSize: 20, sha256: 'y' }
      ]
    });

    const emitted = [];
    events.on(EngineEventType.TRANSFER_COMPLETED, (p) => emitted.push(p));

    controller.handleFileReceived({
      sessionId: 'sess-multi',
      fileId: 'f-1',
      fileName: 'one.bin',
      savedPath: '/tmp/one.bin',
      fileSize: 10,
      totalBytes: 30
    });
    expect(controller.incomingSessions.has('sess-multi')).toBe(true);
    expect(emitted[0].status).toBe('in_progress');

    controller.handleFileReceived({
      sessionId: 'sess-multi',
      fileId: 'f-2',
      fileName: 'two.bin',
      savedPath: '/tmp/two.bin',
      fileSize: 20,
      totalBytes: 30
    });
    expect(controller.incomingSessions.has('sess-multi')).toBe(false);
    expect(emitted[1].status).toBe('completed');
  });

  test('Phone-to-phone live-conn requests emit direct approve instead of pin display deadlock', async () => {
    const { NativeBridge } = require('../../src/native/NativeBridge');
    const origAvail = NativeBridge.isAvailable;
    const origRespond = NativeBridge.respondToSession;
    NativeBridge.isAvailable = () => true;
    NativeBridge.respondToSession = () => Promise.resolve(true);
    try {
      const { events, controller } = buildController();
      const challenges = [];
      events.on(EngineEventType.PIN_CHALLENGE_REQUESTED, (c) => challenges.push(c));

      await controller.handleIncomingSession({
        sessionId: 'live-conn-abc123',
        sender: { deviceId: 'phone-b', displayName: 'Phone B', fingerprint: 'FP-B', platform: 'android', port: 53318 },
        files: [{ fileId: 'live-link', fileName: 'Live connection & file access', fileSize: 0 }]
      });

      const last = challenges[challenges.length - 1];
      expect(last).toBeDefined();
      expect(last.mode).toBe('approve');
      expect(last.sessionId).toBe('live-conn-abc123');
      expect(controller.pendingApprovals.has('live-conn-abc123')).toBe(true);
    } finally {
      NativeBridge.isAvailable = origAvail;
      NativeBridge.respondToSession = origRespond;
    }
  });

  test('handleFileReceived clears the tracked session', async () => {
    const { trustStore, controller } = buildController();
    await trustStore.trust('done-device', 'FP-DONE');
    await controller.handleIncomingSession({
      sessionId: 'sess-done',
      sender: { deviceId: 'done-device', fingerprint: 'FP-DONE', displayName: 'Done', port: 53318 },
      files: [{ fileId: 'f-done', fileName: 'done.bin', fileSize: 10, sha256: 'x' }]
    });

    controller.handleFileReceived({
      sessionId: 'sess-done',
      fileId: 'f-done',
      fileName: 'done.bin',
      savedPath: '/tmp/done.bin',
      fileSize: 10,
      totalBytes: 10
    });

    expect(controller.incomingSessions.has('sess-done')).toBe(false);
  });

  test('direct Wi-Fi upgrade token is device-scoped, retry-safe within TTL, and cleared on session finish', async () => {
    const { controller } = buildController();
    controller.registerOneTimeUpgradeToken('upg-12345', 'phone-a', 180000);

    // Wrong device must fail WITHOUT deleting the legitimate device's token.
    const wrongDevice = await controller.handleIncomingSession({
      sessionId: 'sess-wrong',
      pin: 'upg-12345',
      sender: { deviceId: 'phone-evil', fingerprint: 'FP-E', displayName: 'Evil', port: 53318 },
      files: [{ fileId: 'f-1', fileName: 'big.bin', fileSize: 1024 }]
    });
    expect(wrongDevice.accepted).toBe(false);
    expect(controller.upgradeTokens.has('upg-12345')).toBe(true);

    // Legitimate device succeeds on first attempt AND on a transient handshake retry within TTL.
    const first = await controller.handleIncomingSession({
      sessionId: 'sess-ok',
      pin: 'upg-12345',
      sender: { deviceId: 'phone-a', fingerprint: 'FP-A', displayName: 'Phone A', port: 53318 },
      files: [{ fileId: 'f-2', fileName: 'big.bin', fileSize: 1024 }]
    });
    expect(first.accepted).toBe(true);

    const retry = await controller.handleIncomingSession({
      sessionId: 'sess-ok',
      pin: 'upg-12345',
      sender: { deviceId: 'phone-a', fingerprint: 'FP-A', displayName: 'Phone A', port: 53318 },
      files: [{ fileId: 'f-2', fileName: 'big.bin', fileSize: 1024 }]
    });
    expect(retry.accepted).toBe(true);

    // Completing the bound session releases the token so future replay fails.
    controller.handleFileReceived({
      sessionId: 'sess-ok',
      fileId: 'f-2',
      fileName: 'big.bin',
      savedPath: '/tmp/big.bin',
      fileSize: 1024,
      totalBytes: 1024
    });
    expect(controller.upgradeTokens.has('upg-12345')).toBe(false);

    const replay = await controller.handleIncomingSession({
      sessionId: 'sess-replay',
      pin: 'upg-12345',
      sender: { deviceId: 'phone-a', fingerprint: 'FP-A', displayName: 'Phone A', port: 53318 },
      files: [{ fileId: 'f-3', fileName: 'big.bin', fileSize: 1024 }]
    });
    expect(replay.accepted).toBe(false);
  });
});
