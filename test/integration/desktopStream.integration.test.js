const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { TransferGateway } = require('../../nodejs-assets/nodejs-project/transfer-gateway');
const { DesktopEngine } = require('../../desktop/engine/desktop-node');

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for condition');
}

describe('PC sender streams files to a receiver that supports it', () => {
  let engine;
  let gateway;
  let port;
  let storageDir;
  let srcDir;
  let seenPaths;

  beforeEach(async () => {
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localshare-recv-'));
    srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localshare-src-'));
    seenPaths = [];
    gateway = new TransferGateway({ port: 0, storageDir });
    const original = gateway.handleRequest.bind(gateway);
    gateway.handleRequest = (req, res) => {
      seenPaths.push(req.url.split('?')[0]);
      return original(req, res);
    };
    port = (await gateway.start()).port;
    engine = new DesktopEngine();
    engine.broadcastEvent = () => {};
  });

  afterEach(async () => {
    // Close the sender's keep-alive sockets first so the receiver can shut down promptly.
    await engine.stop();
    await gateway.stop();
    fs.rmSync(storageDir, { recursive: true, force: true });
    fs.rmSync(srcDir, { recursive: true, force: true });
  });

  test('a file is sent as one /v1/stream request and arrives identical', async () => {
    const bytes = crypto.randomBytes(5 * 1024 * 1024 + 7);
    const srcPath = path.join(srcDir, 'video.mp4');
    fs.writeFileSync(srcPath, bytes);
    const files = [{ name: 'video.mp4', path: srcPath, size: bytes.length }];
    const entry = { startTime: Date.now(), bytesTransferred: 0, totalBytes: bytes.length };

    await engine.sendViaLocalShare({ address: '127.0.0.1', port }, files, entry, 'sess-desktop-stream');

    expect(seenPaths.filter((p) => p === '/v1/stream')).toHaveLength(1);
    expect(seenPaths).not.toContain('/v1/chunk');
    expect(entry.bytesTransferred).toBe(bytes.length);
    const saved = path.join(storageDir, 'video.mp4');
    expect(fs.readFileSync(saved).equals(bytes)).toBe(true);
  });

  test('several files in one session all arrive', async () => {
    const files = [1, 2, 3].map((n) => {
      const bytes = crypto.randomBytes(300000 * n);
      const p = path.join(srcDir, `doc${n}.bin`);
      fs.writeFileSync(p, bytes);
      return { name: `doc${n}.bin`, path: p, size: bytes.length, bytes };
    });
    const entry = { startTime: Date.now(), bytesTransferred: 0, totalBytes: files.reduce((a, f) => a + f.size, 0) };

    await engine.sendViaLocalShare({ address: '127.0.0.1', port }, files, entry, 'sess-desktop-multi');

    for (const f of files) {
      expect(fs.readFileSync(path.join(storageDir, f.name)).equals(f.bytes)).toBe(true);
    }
  });

  test('control API refuses a file the user never selected', async () => {
    engine.controlPort = 0;
    const controlPort = await engine.startControlServer();
    const secretPath = path.join(srcDir, 'secret.txt');
    fs.writeFileSync(secretPath, 'do not send this');

    const res = await fetch(`http://127.0.0.1:${controlPort}/api/send`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-localshare-control-token': engine.controlToken
      },
      body: JSON.stringify({
        peer: { address: '127.0.0.1', port },
        files: [{ name: 'secret.txt', path: secretPath, size: 17 }]
      })
    });

    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toContain('choose it in the app first');
    expect(engine.transfers).toHaveLength(0);
  });

  test('control API sends a file that was explicitly selected', async () => {
    engine.controlPort = 0;
    const controlPort = await engine.startControlServer();
    const bytes = crypto.randomBytes(12345);
    const srcPath = path.join(srcDir, 'picked.bin');
    fs.writeFileSync(srcPath, bytes);
    engine.allowSendPaths([srcPath]);

    const res = await fetch(`http://127.0.0.1:${controlPort}/api/send`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-localshare-control-token': engine.controlToken
      },
      body: JSON.stringify({
        peer: { address: '127.0.0.1', port, displayName: 'Receiver' },
        files: [{ name: 'picked.bin', path: srcPath, size: bytes.length }]
      })
    });

    expect(res.status).toBe(200);
    expect((await res.json()).status).toBe('started');
    await waitFor(() => engine.transfers[0] && engine.transfers[0].status !== 'connecting' && engine.transfers[0].status !== 'transferring');
    expect(engine.transfers[0].status).toBe('completed');
    expect(fs.readFileSync(path.join(storageDir, 'picked.bin')).equals(bytes)).toBe(true);
  });
});
