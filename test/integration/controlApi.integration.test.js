const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { DesktopEngine } = require('../../desktop/engine/desktop-node');

function call(port, requestPath, { headers = {}, method = 'GET', body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: requestPath,
      method,
      headers: {
        Host: `127.0.0.1:${port}`,
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers
      }
    }, (res) => {
      let data = '';
      res.on('data', (d) => { data += d; });
      res.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('Desktop control API is local-only and token-protected', () => {
  let engine;
  let port;
  let auth;
  let stateDir;

  beforeAll(async () => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-ctrl-state-'));
    engine = new DesktopEngine({ stateFile: path.join(stateDir, 'state.json') });
    engine.controlPort = 0;
    port = await engine.startControlServer();
    auth = { 'x-localshare-control-token': engine.controlToken };
  });

  afterAll(async () => {
    await engine.stop();
    if (stateDir) fs.rmSync(stateDir, { recursive: true, force: true });
  });

  test('binds to loopback only', () => {
    expect(engine.controlServer.address().address).toBe('127.0.0.1');
  });

  test('API calls without the token are refused and leak nothing', async () => {
    const self = await call(port, '/api/self');
    expect(self.statusCode).toBe(401);
    expect(self.body).not.toContain(engine.pairingCode);
    expect((await call(port, '/api/clipboard')).statusCode).toBe(401);
    expect((await call(port, '/api/respond-request', { method: 'POST', body: { requestId: 'x', accepted: true } })).statusCode).toBe(401);
    expect((await call(port, '/events')).statusCode).toBe(401);
  });

  test('a foreign Host header is refused (DNS rebinding)', async () => {
    const res = await call(port, '/api/self', { headers: { ...auth, Host: 'evil.example' } });
    expect(res.statusCode).toBe(403);
  });

  test('no CORS headers are sent to other origins', async () => {
    const res = await call(port, '/api/self', { headers: { ...auth, Origin: 'https://evil.example' } });
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  test('the token header authorizes API calls', async () => {
    const res = await call(port, '/api/self', { headers: auth });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).pairingCode).toBe(engine.pairingCode);
  });

  test('the launch URL swaps the token for an HttpOnly cookie', async () => {
    const launch = await call(port, `/?token=${engine.controlToken}`);
    expect(launch.statusCode).toBe(302);
    const cookie = String(launch.headers['set-cookie']);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');
    const res = await call(port, '/api/peers', { headers: { Cookie: cookie.split(';')[0] } });
    expect(res.statusCode).toBe(200);
  });

  test('a wrong launch token is refused', async () => {
    expect((await call(port, '/?token=wrong')).statusCode).toBe(403);
  });

  test('open-file refuses paths outside the received-files folder', async () => {
    const res = await call(port, '/api/open-file', { headers: auth, method: 'POST', body: { filePath: __filename } });
    expect(res.statusCode).toBe(404);
  });

  test('the static server never serves files outside desktop/public', async () => {
    const res = await call(port, '/../../package.json');
    expect(res.body).not.toContain('"name": "localshare"');
  });

  test('remote category and search proxies forward full query strings to peer', async () => {
    const receivedPaths = [];
    const peerFixtures = {
      images: [{ name: 'photo.jpg', path: '/DCIM/photo.jpg', size: 100, lastModified: 1000 }],
      videos: [{ name: 'clip.mp4', path: '/Movies/clip.mp4', size: 200, lastModified: 2000 }],
      documents: [{ name: 'bill.pdf', path: '/Documents/bill.pdf', size: 300, lastModified: 3000 }],
      archives: [{ name: 'pack.zip', path: '/Download/pack.zip', size: 400, lastModified: 4000 }],
      apks: [{ name: 'app.apk', path: '/Download/app.apk', size: 500, lastModified: 5000 }],
      whatsapp: [{ name: 'wa.jpg', path: '/WhatsApp/Media/wa.jpg', size: 600, lastModified: 6000 }]
    };

    const fakePhone = http.createServer((req, res) => {
      receivedPaths.push(req.url);
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/v1/fs/categories') {
        const type = u.searchParams.get('type') || 'photos';
        const limit = Number(u.searchParams.get('limit') || '60');
        const offset = Number(u.searchParams.get('offset') || '0');
        const entries = peerFixtures[type] || [];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ type, total: entries.length, offset, limit, hasAllFilesAccess: true, entries }));
        return;
      }
      if (u.pathname === '/v1/fs/category-counts') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ images: 12, videos: 3, audio: 5, documents: 9, archives: 2, apks: 4, whatsapp: 7, downloads: 15, bluetooth: 1, hasAllFilesAccess: true }));
        return;
      }
      if (u.pathname === '/v1/fs/search') {
        const q = u.searchParams.get('q') || '';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ query: q, count: q === 'bill' ? 1 : 0, entries: q === 'bill' ? peerFixtures.documents : [] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise((resolve) => fakePhone.listen(0, '127.0.0.1', resolve));
    const phonePort = fakePhone.address().port;
    try {
      for (const cat of Object.keys(peerFixtures)) {
        const r = await call(port, `/api/remote-categories?ip=127.0.0.1&port=${phonePort}&type=${cat}&limit=200&offset=0`, { headers: auth });
        expect(r.statusCode).toBe(200);
        const body = JSON.parse(r.body);
        expect(body.type).toBe(cat);
        expect(body.limit).toBe(200);
        expect(body.entries.map((e) => e.name)).toEqual(peerFixtures[cat].map((e) => e.name));
      }

      const countsRes = await call(port, `/api/remote-category-counts?ip=127.0.0.1&port=${phonePort}`, { headers: auth });
      expect(countsRes.statusCode).toBe(200);
      const counts = JSON.parse(countsRes.body);
      expect(counts.images).toBe(12);
      expect(counts.apks).toBe(4);
      expect(counts.whatsapp).toBe(7);

      const searchRes = await call(port, `/api/remote-search?ip=127.0.0.1&port=${phonePort}&q=bill`, { headers: auth });
      expect(searchRes.statusCode).toBe(200);
      const searchBody = JSON.parse(searchRes.body);
      expect(searchBody.query).toBe('bill');
      expect(searchBody.count).toBe(1);
      expect(searchBody.entries[0].name).toBe('bill.pdf');

      expect(receivedPaths).toContain('/v1/fs/categories?type=videos&limit=200&offset=0');
      expect(receivedPaths).toContain('/v1/fs/categories?type=apks&limit=200&offset=0');
      expect(receivedPaths).toContain('/v1/fs/search?q=bill');
    } finally {
      await new Promise((resolve) => fakePhone.close(resolve));
    }
  });

  test('GET and POST /api/settings persist keepAlive and runInBackground', async () => {
    const initial = await call(port, '/api/settings', { headers: auth });
    expect(initial.statusCode).toBe(200);
    const initialJson = JSON.parse(initial.body);
    expect(typeof initialJson.keepAlive).toBe('boolean');
    expect(typeof initialJson.runInBackground).toBe('boolean');

    const prevKeepAlive = engine.keepAlive;
    const prevRunInBg = engine.runInBackground;
    const prevDisplayName = engine.selfDevice.displayName;
    try {
      const updated = await call(port, '/api/settings', {
        headers: auth,
        method: 'POST',
        body: { displayName: 'Desk Lab PC', keepAlive: false, runInBackground: false }
      });
      expect(updated.statusCode).toBe(200);
      const updatedJson = JSON.parse(updated.body);
      expect(updatedJson.displayName).toBe('Desk Lab PC');
      expect(updatedJson.keepAlive).toBe(false);
      expect(updatedJson.runInBackground).toBe(false);

      const after = await call(port, '/api/settings', { headers: auth });
      expect(JSON.parse(after.body).displayName).toBe('Desk Lab PC');
      expect(JSON.parse(after.body).keepAlive).toBe(false);
      expect(JSON.parse(after.body).runInBackground).toBe(false);

      const blankName = await call(port, '/api/settings', {
        headers: auth,
        method: 'POST',
        body: { displayName: '   ' }
      });
      expect(blankName.statusCode).toBe(400);
    } finally {
      engine.keepAlive = prevKeepAlive;
      engine.runInBackground = prevRunInBg;
      engine.setDisplayName(prevDisplayName);
    }
  });

  test('POST /api/live/disconnect clears connected peer and returns disconnected: true', async () => {
    engine.connectedPeer = { deviceId: 'ph-test', address: '127.0.0.1', port: 59999 };
    const res = await call(port, '/api/live/disconnect', { headers: auth, method: 'POST', body: {} });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).disconnected).toBe(true);
    expect(engine.connectedPeer).toBeNull();
  });

  test('GET /api/received/file serves files inside storageDir and refuses outside paths', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localshare-ctrl-preview-'));
    const sampleFile = path.join(tmpDir, 'preview.txt');
    fs.writeFileSync(sampleFile, 'hello-preview', 'utf8');
    const prevStorageDir = engine.storageDir;
    engine.storageDir = tmpDir;
    try {
      const allowed = await call(port, `/api/received/file?path=${encodeURIComponent(sampleFile)}`, { headers: auth });
      expect(allowed.statusCode).toBe(200);
      expect(allowed.body).toBe('hello-preview');

      const refused = await call(port, `/api/received/file?path=${encodeURIComponent(__filename)}`, { headers: auth });
      expect(refused.statusCode).toBe(404);
    } finally {
      engine.storageDir = prevStorageDir;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
