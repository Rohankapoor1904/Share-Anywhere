const { LocalShareNode } = require('../../src/engine/LocalShareNode');
const { EngineEventType } = require('../../src/engine/EngineEvents');
const protocol = require('../../src/utils/protocol');

describe('LocalShareNode Facade Unit Tests (§8, §10, §12.1)', () => {
  let node;

  beforeEach(() => {
    node = new LocalShareNode();
  });

  afterEach(async () => {
    await node.stop();
  });

  test('Self device is initialized with valid defaults', () => {
    const self = node.getSelfDevice();
    expect(self.deviceId).toBeDefined();
    expect(self.displayName).toBeDefined();
    expect(self.port).toBe(53318);
  });

  test('Manual peer addition registers peer and dedups identical IDs', () => {
    let peerFoundEmitted = false;
    node.events.on(EngineEventType.PEER_FOUND, (peer) => {
      peerFoundEmitted = true;
      expect(peer.address).toBe('192.168.1.150');
      expect(peer.port).toBe(53318);
      expect(peer.discoveryChannel).toBe('manual');
    });

    node.addManualPeer('192.168.1.150', 53318, 'FP-MANUAL');
    expect(peerFoundEmitted).toBe(true);

    const peers = node.getPeers();
    expect(peers.length).toBe(1);

    // Adding same peer again should update rather than duplicate
    let peerUpdatedEmitted = false;
    node.events.on(EngineEventType.PEER_UPDATED, () => {
      peerUpdatedEmitted = true;
    });

    node.addManualPeer('192.168.1.150', 53318, 'FP-MANUAL-UPDATED');
    expect(peerUpdatedEmitted).toBe(true);
    expect(node.getPeers().length).toBe(1);
  });

  test('Staleness sweep drops peers unseen for kPeerStaleMs', () => {
    let peerLostEmitted = false;
    node.events.on(EngineEventType.PEER_LOST, (peer) => {
      peerLostEmitted = true;
      expect(peer.deviceId).toBe('stale-peer');
    });

    // Directly inject a stale peer sighting
    node._handlePeerSighting({
      deviceId: 'stale-peer',
      displayName: 'Stale Device',
      address: '192.168.1.99',
      port: 53318
    });

    expect(node.getPeers().length).toBe(1);

    // Fast-forward lastSeen timestamp beyond kPeerStaleMs
    const peer = node.peerMap.get('stale-peer');
    peer.lastSeen = Date.now() - (protocol.kPeerStaleMs + 5000);

    // Trigger sweep
    node._sweepStalePeers();

    expect(peerLostEmitted).toBe(true);
    expect(node.getPeers().length).toBe(0);
  });

  test('setDisplayName sanitizes, updates selfDevice, and emits SELF_DEVICE_UPDATED', async () => {
    let emitted = null;
    node.events.on('SELF_DEVICE_UPDATED', (dev) => { emitted = dev; });
    const updated = await node.setDisplayName('  Rohan Pixel 9!  ');
    expect(updated).toBe('Rohan Pixel 9');
    expect(node.getSelfDevice().displayName).toBe('Rohan Pixel 9');
    expect(emitted.displayName).toBe('Rohan Pixel 9');
  });

  test('deduplicates same device across manual, LocalSend, LocalShare, and BLE channels', () => {
    node.addManualPeer('192.168.1.44', 53318, '');
    expect(node.getPeers().length).toBe(1);

    // LocalShare discovery on the same IP replaces the synthetic manual entry
    node._handlePeerSighting({
      deviceId: 'pc-abc123',
      displayName: 'Workstation (PC)',
      address: '192.168.1.44',
      port: 53318,
      fingerprint: 'FP-WORKSTATION',
      platform: 'desktop',
      discoveryChannel: 'mdns'
    });
    expect(node.getPeers().length).toBe(1);
    expect(node.getPeers()[0].deviceId).toBe('pc-abc123');

    // LocalSend on same IP/fingerprint must not create a duplicate or downgrade
    node._handlePeerSighting({
      deviceId: 'FP-WORKSTATION',
      displayName: 'Workstation (PC)',
      address: '192.168.1.44',
      port: 53317,
      fingerprint: 'FP-WORKSTATION',
      platform: 'localsend',
      discoveryChannel: 'subnet'
    });
    expect(node.getPeers().length).toBe(1);
    expect(node.getPeers()[0].platform).toBe('desktop');

    // BLE sighting with MAC address must not create a duplicate or overwrite IP
    node._handlePeerSighting({
      deviceId: 'pc-abc123',
      displayName: 'BLE Device',
      address: 'AA:BB:CC:DD:EE:FF',
      platform: 'ble',
      discoveryChannel: 'ble'
    });
    expect(node.getPeers().length).toBe(1);
    expect(node.getPeers()[0].address).toBe('192.168.1.44');
  });
});

