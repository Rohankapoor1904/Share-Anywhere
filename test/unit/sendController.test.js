const http = require('http');
const { SendController } = require('../../src/engine/sendController');
const { EngineEventEmitter, EngineEventType } = require('../../src/engine/EngineEvents');

function listenOnRandomPort(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function buildController(events = new EngineEventEmitter()) {
  return new SendController({
    events,
    trustStore: null,
    pairing: null,
    selfDevice: { deviceId: 'self', displayName: 'Self' }
  });
}

describe('SendController remote cancellation', () => {
  let server;
  let port;
  let receivedPromise;
  let resolveReceived;

  beforeEach(async () => {
    receivedPromise = new Promise((resolve) => { resolveReceived = resolve; });
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
        resolveReceived({ method: req.method, url: req.url, body });
      });
    });
    port = await listenOnRandomPort(server);
  });

  afterEach(async () => {
    await new Promise((resolve) => {
      server.close(resolve);
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    });
  });

  test('_notifyRemoteCancel posts the remote session id to /v1/cancel', async () => {
    const controller = buildController();
    controller._notifyRemoteCancel(`http://127.0.0.1:${port}/v1/cancel`, 'remote-session');

    const request = await receivedPromise;
    expect(request.method).toBe('POST');
    expect(request.url).toBe('/v1/cancel');
    expect(JSON.parse(request.body)).toEqual({ sessionId: 'remote-session' });
  });

  test('cancelTransfer aborts the transfer and notifies the receiver', async () => {
    const events = new EngineEventEmitter();
    let cancelled = null;
    events.on(EngineEventType.TRANSFER_CANCELLED, (payload) => { cancelled = payload; });
    const controller = buildController(events);
    const abortController = new AbortController();
    controller.activeTransfers.set('sess-cancel', {
      abortController,
      isCancelled: false,
      cancelUrl: `http://127.0.0.1:${port}/v1/cancel`,
      remoteSessionId: 'remote-cancel'
    });

    controller.cancelTransfer('sess-cancel');

    const request = await receivedPromise;
    expect(abortController.signal.aborted).toBe(true);
    expect(controller.activeTransfers.has('sess-cancel')).toBe(false);
    expect(cancelled).toEqual({ sessionId: 'sess-cancel' });
    expect(JSON.parse(request.body)).toEqual({ sessionId: 'remote-cancel' });
  });

  test('retryTransfer replays remembered outgoing send and rejects unknown session', async () => {
    const events = new EngineEventEmitter();
    const controller = buildController(events);
    await expect(controller.retryTransfer('nonexistent')).rejects.toThrow(/No retryable outgoing transfer/);

    let sessionCalls = 0;
    const retryServer = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        sessionCalls += 1;
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ accepted: false, reason: 'test_reject' }));
      });
    });
    const rPort = await listenOnRandomPort(retryServer);
    try {
      const peer = { address: '127.0.0.1', port: rPort, displayName: 'TestPeer', deviceId: 'p-retry' };
      const files = [{ id: 'f1', name: 'sample.txt', size: 4, path: '/tmp/sample.txt' }];
      const failedIds = [];
      events.on(EngineEventType.TRANSFER_FAILED, (p) => failedIds.push(p));

      await expect(controller.send(peer, files)).rejects.toThrow();
      expect(failedIds).toHaveLength(1);
      expect(failedIds[0].direction).toBe('send');

      await expect(controller.retryTransfer(failedIds[0].sessionId)).rejects.toThrow();
      expect(sessionCalls).toBe(2);
    } finally {
      await new Promise((resolve) => retryServer.close(resolve));
    }
  });
});

describe('SendController PIN challenge', () => {
  test('pin_required parks the send and submitPin retries with the entered PIN', async () => {
    const sessionBodies = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        if (req.url === '/v1/session') {
          sessionBodies.push(JSON.parse(body));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (sessionBodies.length === 1) {
            res.end(JSON.stringify({ accepted: false, reason: 'pin_required' }));
          } else {
            res.end(JSON.stringify({ accepted: false, reason: 'rejected_by_user' }));
          }
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
      });
    });
    const port = await listenOnRandomPort(server);
    try {
      const events = new EngineEventEmitter();
      let challenge = null;
      events.on(EngineEventType.PIN_CHALLENGE_REQUESTED, (payload) => { challenge = payload; });
      const controller = buildController(events);
      const peer = { deviceId: 'peer-pin', displayName: 'Peer', address: '127.0.0.1', port };
      const files = [{ name: 'a.bin', size: 4, path: '/tmp/a.bin' }];

      const first = await controller.send(peer, files);
      expect(first).toEqual({ status: 'pin_required', reason: 'pin_required' });
      expect(challenge).toMatchObject({ mode: 'enter', direction: 'send', deviceId: 'peer-pin' });
      expect(sessionBodies[0].pin).toBeNull();

      await expect(controller.submitPin('peer-pin', '123456')).rejects.toThrow();
      expect(sessionBodies).toHaveLength(2);
      expect(sessionBodies[1].pin).toBe('123456');
      expect(controller.pendingSends.has('peer-pin')).toBe(false);
    } finally {
      await new Promise((resolve) => {
        server.close(resolve);
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      });
    }
  });
});
