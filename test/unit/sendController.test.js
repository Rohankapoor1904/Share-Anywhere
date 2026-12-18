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
});
