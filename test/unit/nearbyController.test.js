const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { NearbyController, NEARBY_AUTH_EVENT, DIRECT_WIFI_UPGRADE_FAILED_EVENT } = require('../../src/engine/nearbyController');
const { EngineEventEmitter, EngineEventType } = require('../../src/engine/EngineEvents');
const { TrustStore, InMemoryTrustPersistence } = require('../../src/engine/trustStore');
const { PairingEngine } = require('../../src/engine/pairing');
const { DeviceInfo } = require('../../src/engine/models');
const { encodeControl } = require('../../src/engine/nearbyProtocol');
const {
  PairingRejectedError,
  TransferCancelledError,
  IntegrityCheckFailedError,
  DirectWifiUpgradeFailedError
} = require('../../src/utils/errors');
const { createLoopbackLink, sha256File } = require('../helpers/nearbyLoopback');

const ALL_EVENTS = [...Object.values(EngineEventType), NEARBY_AUTH_EVENT];

function buildPhone(name, transport) {
  const events = new EngineEventEmitter();
  const trustStore = new TrustStore(new InMemoryTrustPersistence());
  const pairing = new PairingEngine(trustStore, { autoAcceptTrusted: true, autoAcceptAll: false });
  const selfDevice = new DeviceInfo({
    deviceId: `phone-${name}`,
    displayName: `Phone ${name}`,
    platform: 'android',
    fingerprint: `FP-${name}`
  });
  const log = [];
  for (const type of ALL_EVENTS) {
    events.on(type, (data) => log.push({ type, data }));
  }
  const controller = new NearbyController({ events, pairing, trustStore, selfDevice, transport });
  return { events, pairing, controller, log, of: (type) => log.filter((e) => e.type === type).map((e) => e.data) };
}

function waitFor(predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error('Timed out waiting for condition'));
      return setTimeout(tick, 5);
    };
    tick();
  });
}

function visibleFiles(dir) {
  return fs.readdirSync(dir).filter((name) => !name.startsWith('.'));
}

describe('NearbyController end-to-end over a loopback link (real files, real SHA-256)', () => {
  let root;
  let srcDir;
  let dirA;
  let dirB;
  let link;
  let phoneA;
  let phoneB;

  const writeSource = (name, bytes) => {
    const filePath = path.join(srcDir, name);
    fs.writeFileSync(filePath, crypto.randomBytes(bytes));
    return { name, size: bytes, path: filePath };
  };

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-nearby-'));
    srcDir = path.join(root, 'src');
    dirA = path.join(root, 'A');
    dirB = path.join(root, 'B');
    [srcDir, dirA, dirB].forEach((d) => fs.mkdirSync(d));
    link = createLoopbackLink(dirA, dirB);
    phoneA = buildPhone('A', link.a);
    phoneB = buildPhone('B', link.b);
    for (const phone of [phoneA, phoneB]) {
      await phone.controller.checkSupport();
      await phone.controller.startDiscovery();
    }
    await waitFor(() => phoneA.controller.hasEndpoint('EP-B') && phoneB.controller.hasEndpoint('EP-A'));
  });

  afterEach(async () => {
    await phoneA.controller.stop();
    await phoneB.controller.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const peerB = { deviceId: 'phone-B', endpointId: 'EP-B', transport: 'nearby' };

  test('discovery reports each phone with its advertised identity', () => {
    const epB = phoneA.controller.endpoints.get('EP-B');
    expect(epB.deviceId).toBe('phone-B');
    expect(epB.displayName).toBe('Phone B');
  });

  test('approved transfer delivers byte-identical files and both sides see the same code', async () => {
    phoneB.events.on(EngineEventType.PIN_CHALLENGE_REQUESTED, (challenge) => {
      phoneB.controller.respondToOffer(challenge.sessionId, true);
    });
    const one = writeSource('holiday.jpg', 300 * 1024 + 17);
    const two = writeSource('notes.txt', 1234);

    await phoneA.controller.send(peerB, [one, two]);

    const [challenge] = phoneB.of(EngineEventType.PIN_CHALLENGE_REQUESTED);
    expect(challenge.mode).toBe('approve');
    expect(challenge.transport).toBe('nearby');
    expect(challenge.displayName).toBe('Phone A');
    expect(challenge.files.map((f) => f.fileName)).toEqual(['holiday.jpg', 'notes.txt']);
    const senderAuth = phoneA.of(NEARBY_AUTH_EVENT).find((a) => !a.isIncoming);
    expect(challenge.authDigits).toMatch(/^\d{4}$/);
    expect(challenge.authDigits).toBe(senderAuth.authDigits);

    const received = phoneB.of(EngineEventType.TRANSFER_COMPLETED);
    expect(received).toHaveLength(2);
    for (const [index, source] of [one, two].entries()) {
      expect(received[index].direction).toBe('receive');
      expect(received[index].file.name).toBe(source.name);
      expect(await sha256File(received[index].file.path)).toBe(await sha256File(source.path));
    }
    expect(visibleFiles(dirB).sort()).toEqual(['holiday.jpg', 'notes.txt']);

    expect(phoneA.of(EngineEventType.TRANSFER_COMPLETED)).toEqual([
      expect.objectContaining({ direction: 'send' })
    ]);
    const sendProgress = phoneA.of(EngineEventType.TRANSFER_PROGRESS);
    expect(sendProgress.length).toBeGreaterThan(1);
    expect(sendProgress[sendProgress.length - 1].transferredBytes).toBe(two.size);
    expect(phoneB.of(EngineEventType.TRANSFER_PROGRESS).some((p) => p.direction === 'receive')).toBe(true);
  });

  test('declined offer rejects the send and writes nothing', async () => {
    phoneB.events.on(EngineEventType.PIN_CHALLENGE_REQUESTED, (challenge) => {
      phoneB.controller.respondToOffer(challenge.sessionId, false);
    });
    const src = writeSource('secret.pdf', 4096);

    await expect(phoneA.controller.send(peerB, [src])).rejects.toBeInstanceOf(PairingRejectedError);
    expect(visibleFiles(dirB)).toEqual([]);
    expect(phoneA.of(EngineEventType.TRANSFER_FAILED)).toHaveLength(1);
    expect(link.a.calls).not.toContain('prepareFile');
  });

  test('autoAcceptAll skips the prompt', async () => {
    phoneB.pairing.updateSettings({ autoAcceptAll: true });
    const src = writeSource('auto.bin', 2048);
    await phoneA.controller.send(peerB, [src]);
    expect(phoneB.of(EngineEventType.PIN_CHALLENGE_REQUESTED)).toHaveLength(0);
    expect(visibleFiles(dirB)).toEqual(['auto.bin']);
  });

  test('a corrupted file fails verification on both sides and is deleted', async () => {
    phoneB.pairing.updateSettings({ autoAcceptAll: true });
    link.link.corruptNext = true;
    const src = writeSource('video.mp4', 200 * 1024);

    await expect(phoneA.controller.send(peerB, [src])).rejects.toBeInstanceOf(IntegrityCheckFailedError);
    await waitFor(() => phoneB.of(EngineEventType.TRANSFER_FAILED).length === 1);
    expect(phoneB.of(EngineEventType.TRANSFER_COMPLETED)).toHaveLength(0);
    expect(visibleFiles(dirB)).toEqual([]);
    expect(link.b.calls).toContain('deleteSavedFile');
  });

  test('bytes that arrive before their fileStart are held and then saved', async () => {
    phoneB.pairing.updateSettings({ autoAcceptAll: true });
    // Control messages lag behind FILE payloads, so the file lands as an orphan first.
    link.link.controlDelayMs = 40;
    const src = writeSource('race.bin', 8192);
    await phoneA.controller.send(peerB, [src]);
    expect(visibleFiles(dirB)).toEqual(['race.bin']);
    expect(await sha256File(path.join(dirB, 'race.bin'))).toBe(await sha256File(src.path));
  });

  test('a FILE payload outside any approved transfer is cancelled and never saved', async () => {
    await phoneA.controller._ensureConnected('EP-B');
    const src = writeSource('malware.apk', 4096);
    const prep = await link.a.prepareFile(src.path);
    await link.a.sendControl('EP-B', encodeControl({
      t: 'fileStart',
      sessionId: 'nb-rogue-1',
      fileId: 'f-1',
      payloadId: prep.payloadId
    }));
    await link.a.sendPreparedFile('EP-B', prep.payloadId);

    await waitFor(() => link.b.calls.includes('cancelPayload'));
    await waitFor(() => link.a.inflight.size === 0);
    expect(link.b.calls).not.toContain('saveReceivedFile');
    expect(visibleFiles(dirB)).toEqual([]);
    expect(phoneB.of(EngineEventType.TRANSFER_COMPLETED)).toHaveLength(0);
  });

  test('sender cancel mid-transfer stops both sides', async () => {
    phoneB.pairing.updateSettings({ autoAcceptAll: true });
    link.link.chunkDelayMs = 5;
    const src = writeSource('big.iso', 4 * 1024 * 1024);
    phoneA.events.on(EngineEventType.TRANSFER_PROGRESS, (progress) => {
      if (progress.direction === 'send' && progress.transferredBytes > 0) {
        phoneA.controller.cancelSession(progress.sessionId);
      }
    });

    await expect(phoneA.controller.send(peerB, [src])).rejects.toBeInstanceOf(TransferCancelledError);
    expect(phoneA.of(EngineEventType.TRANSFER_CANCELLED)).toHaveLength(1);
    await waitFor(() => phoneB.of(EngineEventType.TRANSFER_CANCELLED).length === 1);
    await waitFor(() => link.a.inflight.size === 0);
    expect(visibleFiles(dirB)).toEqual([]);
    expect(phoneA.of(EngineEventType.TRANSFER_FAILED)).toHaveLength(0);
  });

  test('losing the link mid-transfer fails the session on both sides', async () => {
    phoneB.pairing.updateSettings({ autoAcceptAll: true });
    link.link.chunkDelayMs = 5;
    const src = writeSource('movie.mkv', 4 * 1024 * 1024);
    let dropped = false;
    phoneB.events.on(EngineEventType.TRANSFER_PROGRESS, (progress) => {
      if (!dropped && progress.direction === 'receive' && progress.transferredBytes > 0) {
        dropped = true;
        link.b.disconnect('EP-A');
      }
    });

    await expect(phoneA.controller.send(peerB, [src])).rejects.toThrow(/lost|could not deliver/i);
    await waitFor(() => phoneB.of(EngineEventType.TRANSFER_FAILED).length === 1);
    expect(visibleFiles(dirB)).toEqual([]);
  });

  test('sending to an endpoint that is out of range fails cleanly', async () => {
    await expect(
      phoneA.controller.send({ deviceId: 'ghost', endpointId: 'EP-Z', transport: 'nearby' }, [writeSource('x.bin', 10)])
    ).rejects.toThrow('no longer in range');
    expect(phoneA.of(EngineEventType.TRANSFER_FAILED)).toHaveLength(1);
  });
});

describe('NearbyController Wi-Fi upgrade handover & guardrails', () => {
  test('bandwidth wait uses remaining time from connectedAt and succeeds when HIGH arrives within 12s', async () => {
    const events = new EngineEventEmitter();
    const trustStore = new TrustStore(new InMemoryTrustPersistence());
    const pairing = new PairingEngine(trustStore, { autoAcceptAll: true });
    const controller = new NearbyController({
      events,
      pairing,
      trustStore,
      selfDevice: new DeviceInfo({ deviceId: 's', displayName: 'S', platform: 'android' }),
      transport: {
        supportsBandwidthUpgrade: true,
        subscribe: () => () => {}
      }
    });
    const ep = {
      endpointId: 'EP-1',
      deviceId: 'd1',
      bandwidthQuality: 'LOW',
      connectedAt: Date.now() - 4000, // 8s remaining in 12s window
      upgradeWaiter: null
    };
    const session = { waiters: new Set() };
    const waitPromise = controller._waitForBandwidthUpgrade(ep, session);
    setTimeout(() => {
      controller.endpoints.set('EP-1', ep);
      controller._onBandwidthChanged({ endpointId: 'EP-1', quality: 'HIGH' });
    }, 30);
    await waitPromise;
    expect(ep.bandwidthQuality).toBe('HIGH');

    // Once past 12s from connectedAt, wait returns immediately.
    ep.bandwidthQuality = 'LOW';
    ep.connectedAt = Date.now() - 13000;
    const t0 = Date.now();
    await controller._waitForBandwidthUpgrade(ep, session);
    expect(Date.now() - t0).toBeLessThan(100);
  });

  test('_sendOneFile does not perform a duplicate bandwidth wait', async () => {
    const events = new EngineEventEmitter();
    const trustStore = new TrustStore(new InMemoryTrustPersistence());
    const pairing = new PairingEngine(trustStore, { autoAcceptAll: true });
    const waitCalls = [];
    const controller = new NearbyController({
      events,
      pairing,
      trustStore,
      selfDevice: new DeviceInfo({ deviceId: 's', displayName: 'S', platform: 'android' }),
      transport: {
        supportsBandwidthUpgrade: true,
        prepareFile: async () => ({ payloadId: '101', totalBytes: 512 * 1024 }),
        sendControl: async () => true,
        sendPreparedFile: async () => true,
        subscribe: () => () => {}
      }
    });
    controller.endpoints.set('EP-1', { endpointId: 'EP-1', bandwidthQuality: 'LOW', connectedAt: Date.now(), upgradeWaiter: null });
    controller._waitForBandwidthUpgrade = async () => { waitCalls.push(1); };

    const session = { sessionId: 's1', endpointId: 'EP-1', waiters: new Set(), ackWaiters: new Map(), cancelledBy: '' };
    const desc = { fileId: 'f1', fileName: 'big.bin', fileSize: 512 * 1024, sha256: 'a'.repeat(64) };

    const sendPromise = controller._sendOneFile(session, desc, '/tmp/big.bin');
    setTimeout(() => {
      controller._onPayloadProgress({ payloadId: '101', bytesTransferred: desc.fileSize, totalBytes: desc.fileSize, speed: 1000, status: 'success', direction: 'send' });
      setTimeout(() => {
        const waiter = session.ackWaiters.get('f1');
        if (waiter) waiter.resolve({ ok: true });
      }, 10);
    }, 10);
    await sendPromise;
    expect(waitCalls).toHaveLength(0);
  });

  test('custom direct Wi-Fi upgrade disconnects Nearby BEFORE connectDirectWifi and toggles active state', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-upgrade-'));
    const dirA = path.join(root, 'A');
    const dirB = path.join(root, 'B');
    const srcDir = path.join(root, 'src');
    [dirA, dirB, srcDir].forEach((d) => fs.mkdirSync(d));
    const srcFile = path.join(srcDir, 'movie.mp4');
    fs.writeFileSync(srcFile, crypto.randomBytes(3 * 1024 * 1024));

    const order = [];
    const link = createLoopbackLink(dirA, dirB);
    link.a.supportsDirectWifiUpgrade = true;
    link.b.supportsDirectWifiUpgrade = true;
    link.a.supportsBandwidthUpgrade = false;
    link.b.supportsBandwidthUpgrade = false;

    const origDisconnect = link.a.disconnect.bind(link.a);
    link.a.disconnect = async (id) => {
      order.push('nearby_disconnect');
      return origDisconnect(id);
    };
    link.a.setTransferOrUpgradeActive = async (active) => {
      order.push(`a_active_${active}`);
    };
    link.b.setTransferOrUpgradeActive = async (active) => {
      order.push(`b_active_${active}`);
    };
    link.b.startDirectWifiGroup = async () => {
      order.push('b_start_group');
      return {
        networkName: 'DIRECT-LS-TEST',
        passphrase: 'SECRET',
        groupOwnerIp: '192.168.49.1',
        band: '5GHz',
        transportLabel: 'Wi-Fi Hotspot',
        interfaceName: 'ap0'
      };
    };
    link.b.removeDirectWifiGroup = async () => {
      order.push('b_remove_group');
    };
    link.a.connectDirectWifi = async () => {
      order.push('a_connect_direct_wifi');
      return { connected: true, interfaceName: 'wlan0' };
    };
    link.a.releaseDirectWifi = async () => {
      order.push('a_release_direct_wifi');
    };

    const eventsA = new EngineEventEmitter();
    const eventsB = new EngineEventEmitter();
    const trustA = new TrustStore(new InMemoryTrustPersistence());
    const trustB = new TrustStore(new InMemoryTrustPersistence());
    const pairingA = new PairingEngine(trustA, { autoAcceptAll: true });
    const pairingB = new PairingEngine(trustB, { autoAcceptAll: true });
    const registered = [];

    const ctrlA = new NearbyController({
      events: eventsA,
      pairing: pairingA,
      trustStore: trustA,
      selfDevice: new DeviceInfo({ deviceId: 'phone-A', displayName: 'A', platform: 'android' }),
      transport: link.a,
      onDirectWifiUpgradeSend: async (directPeer, files, token) => {
        order.push('direct_wifi_send');
        expect(directPeer.address).toBe('192.168.49.1');
        expect(token.length).toBeGreaterThanOrEqual(16);
      }
    });
    const ctrlB = new NearbyController({
      events: eventsB,
      pairing: pairingB,
      trustStore: trustB,
      selfDevice: new DeviceInfo({ deviceId: 'phone-B', displayName: 'B', platform: 'android', port: 53318 }),
      transport: link.b,
      onRegisterUpgradeToken: (token, devId, ttl) => registered.push({ token, devId, ttl }),
      tokenGenerator: async () => '0123456789abcdef0123456789abcdef'
    });

    try {
      await ctrlA.checkSupport();
      await ctrlB.checkSupport();
      await ctrlA.startDiscovery();
      await ctrlB.startDiscovery();
      await waitFor(() => ctrlA.hasEndpoint('EP-B') && ctrlB.hasEndpoint('EP-A'));

      await ctrlA.send(
        { deviceId: 'phone-B', endpointId: 'EP-B', transport: 'nearby' },
        [{ name: 'movie.mp4', size: 3 * 1024 * 1024, path: srcFile }]
      );

      expect(order.indexOf('a_active_true')).toBeGreaterThanOrEqual(0);
      expect(order.indexOf('b_active_true')).toBeGreaterThanOrEqual(0);
      expect(order.indexOf('nearby_disconnect')).toBeLessThan(order.indexOf('a_connect_direct_wifi'));
      expect(order.indexOf('a_connect_direct_wifi')).toBeLessThan(order.indexOf('direct_wifi_send'));
      expect(order.includes('a_active_false')).toBe(true);
      expect(registered[0]).toEqual({ token: '0123456789abcdef0123456789abcdef', devId: 'phone-A', ttl: 180000 });
    } finally {
      await ctrlA.stop();
      await ctrlB.stop();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('large file (>2MB) throws DirectWifiUpgradeFailedError instead of falling back to BT, with 1 transient retry', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-upgrade-fail-'));
    const dirA = path.join(root, 'A');
    const dirB = path.join(root, 'B');
    const srcDir = path.join(root, 'src');
    [dirA, dirB, srcDir].forEach((d) => fs.mkdirSync(d));
    const srcFile = path.join(srcDir, 'large.bin');
    fs.writeFileSync(srcFile, crypto.randomBytes(3 * 1024 * 1024));

    const link = createLoopbackLink(dirA, dirB);
    link.a.supportsDirectWifiUpgrade = true;
    link.b.supportsDirectWifiUpgrade = true;
    link.a.supportsBandwidthUpgrade = false;
    link.b.supportsBandwidthUpgrade = false;
    let groupAttempts = 0;
    link.b.startDirectWifiGroup = async () => {
      groupAttempts += 1;
      throw new Error('ERR_HOTSPOT_NO_IP');
    };
    link.a.connectDirectWifi = async () => ({ connected: true });

    const eventsA = new EngineEventEmitter();
    const failedEvents = [];
    eventsA.on(DIRECT_WIFI_UPGRADE_FAILED_EVENT, (e) => failedEvents.push(e));
    const ctrlA = new NearbyController({
      events: eventsA,
      pairing: new PairingEngine(new TrustStore(new InMemoryTrustPersistence()), { autoAcceptAll: true }),
      trustStore: new TrustStore(new InMemoryTrustPersistence()),
      selfDevice: new DeviceInfo({ deviceId: 'phone-A', displayName: 'A', platform: 'android' }),
      transport: link.a,
      onDirectWifiUpgradeSend: async () => {}
    });
    const ctrlB = new NearbyController({
      events: new EngineEventEmitter(),
      pairing: new PairingEngine(new TrustStore(new InMemoryTrustPersistence()), { autoAcceptAll: true }),
      trustStore: new TrustStore(new InMemoryTrustPersistence()),
      selfDevice: new DeviceInfo({ deviceId: 'phone-B', displayName: 'B', platform: 'android' }),
      transport: link.b
    });

    try {
      await ctrlA.checkSupport();
      await ctrlB.checkSupport();
      await ctrlA.startDiscovery();
      await ctrlB.startDiscovery();
      await waitFor(() => ctrlA.hasEndpoint('EP-B') && ctrlB.hasEndpoint('EP-A'));

      await expect(
        ctrlA.send(
          { deviceId: 'phone-B', endpointId: 'EP-B', transport: 'nearby' },
          [{ name: 'large.bin', size: 3 * 1024 * 1024, path: srcFile }]
        )
      ).rejects.toBeInstanceOf(DirectWifiUpgradeFailedError);

      expect(groupAttempts).toBe(2); // Initial attempt + 1 automatic transient retry
      expect(failedEvents).toHaveLength(1);
      expect(failedEvents[0].canRetryWifi).toBe(true);
      expect(link.a.calls).not.toContain('sendPreparedFile');
    } finally {
      await ctrlA.stop();
      await ctrlB.stop();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('small file (<=2MB) auto-falls back to Bluetooth with clear telemetry label when Wi-Fi upgrade fails', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-upgrade-small-'));
    const dirA = path.join(root, 'A');
    const dirB = path.join(root, 'B');
    const srcDir = path.join(root, 'src');
    [dirA, dirB, srcDir].forEach((d) => fs.mkdirSync(d));
    const srcFile = path.join(srcDir, 'photo.jpg');
    fs.writeFileSync(srcFile, crypto.randomBytes(512 * 1024));

    const link = createLoopbackLink(dirA, dirB);
    link.a.supportsDirectWifiUpgrade = true;
    link.b.supportsDirectWifiUpgrade = true;
    link.a.supportsBandwidthUpgrade = false;
    link.b.supportsBandwidthUpgrade = false;
    link.b.startDirectWifiGroup = async () => {
      throw new Error('hotspot_disabled');
    };
    link.a.connectDirectWifi = async () => ({ connected: true });

    const telemetry = [];
    const ctrlA = new NearbyController({
      events: new EngineEventEmitter(),
      pairing: new PairingEngine(new TrustStore(new InMemoryTrustPersistence()), { autoAcceptAll: true }),
      trustStore: new TrustStore(new InMemoryTrustPersistence()),
      selfDevice: new DeviceInfo({ deviceId: 'phone-A', displayName: 'A', platform: 'android' }),
      transport: link.a,
      onDirectWifiUpgradeSend: async () => {},
      onTelemetry: (patch) => telemetry.push(patch)
    });
    const ctrlB = new NearbyController({
      events: new EngineEventEmitter(),
      pairing: new PairingEngine(new TrustStore(new InMemoryTrustPersistence()), { autoAcceptAll: true }),
      trustStore: new TrustStore(new InMemoryTrustPersistence()),
      selfDevice: new DeviceInfo({ deviceId: 'phone-B', displayName: 'B', platform: 'android' }),
      transport: link.b
    });

    try {
      await ctrlA.checkSupport();
      await ctrlB.checkSupport();
      await ctrlA.startDiscovery();
      await ctrlB.startDiscovery();
      await waitFor(() => ctrlA.hasEndpoint('EP-B') && ctrlB.hasEndpoint('EP-A'));

      await ctrlA.send(
        { deviceId: 'phone-B', endpointId: 'EP-B', transport: 'nearby' },
        [{ name: 'photo.jpg', size: 512 * 1024, path: srcFile }]
      );

      expect(visibleFiles(dirB)).toEqual(['photo.jpg']);
      expect(telemetry.some((t) => t.transportLabel === 'Nearby Bluetooth (Small File)')).toBe(true);
    } finally {
      await ctrlA.stop();
      await ctrlB.stop();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
