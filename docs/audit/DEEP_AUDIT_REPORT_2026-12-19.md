# LocalShare — Deep Code Audit Report & Fix Roadmap

- **Date:** 2026-12-19
- **App Version:** `1.2.84`
- **Scope:** Full read-only deep scan of **Android Kotlin** (`android/app/src/main/`), **React Native JS Engine & UI** (`src/engine/`, `src/native/`, key `src/screens/`), **Windows Desktop / Electron** (`desktop/`), and **Embedded Node Gateways** (`nodejs-assets/nodejs-project/`).
- **Target / SDK Context:** `minSdkVersion = 24`, `compileSdkVersion = 34`, `targetSdkVersion = 34`, `play-services-nearby:19.3.0`, Node `v20.20.2`, Electron `^30.0.0`, React Native `0.74.5`.
- **Code Status:** Active implementation — **Batches 1, 2, 3 & 4** implemented and verified across JS/Node/Integration/Android Gradle JUnit gates. Remaining unchecked/partial items are primarily architectural (`SEC-01` full TLS, `SEC-07` per-session auth, `SEC-10` production keystore, `SPD-03` PC image resizer) or minor edge polish.

---

## Executive Summary

| Category | CRITICAL | HIGH | MEDIUM | Total |
|---|---:|---:|---:|---:|
| 1. Transfer Speed & Performance Bottlenecks | 0 | 9 | 6 | **15** |
| 2. Connection, Discovery & Offline-PC Issues | 2 | 12 | 7 | **21** |
| 3. Correctness, Data Corruption & Crash Bugs | 8 | 10 | 9 | **27** |
| 4. Security Issues | 7 | 3 | 3 | **13** |
| 5. UI, State & Packaging / Dead Code | 0 | 2 | 5 | **7** |

> **Top 5 root causes hurting users right now:**
> 1. **Slow transfers & gallery:** Android returns `Connection: close` on every response (kills OkHttp keep-alive), `StreamingSliceRequestBody` uses O(N²) `skip()`, PC `/v1/fs/thumbnail` streams raw full photos/MP4s, `HashingModule` blocks RN thread & floods 16,384 events/GB, Desktop shares one `maxSockets: 16` `http.Agent`, and `WifiLock` races drop Wi-Fi into power-save mid-transfer.
> 2. **Broken/flaky connections & discovery:** BLE advertising always exceeds the 31-byte limit (+ Android 12+ `SecurityException`), NSD `PeerLost` emits the wrong ID, `resolveService` can race/hang, both Mobile & Desktop run overlapping continuous subnet scans, there is no `NetInfo.addEventListener` / `localIp` refresh, and Desktop never expires stale peers.
> 3. **Silent data loss & transfer crashes:** `LruCache` lacks `sizeOf()` (allows 10M entries → OOM), active >10 min `/v1/stream` uploads get pruned mid-flight, `.localshare.part` collides across sessions, Desktop `pullRemoteFile` marks truncated downloads 100% completed, and multi-file native sends fire `TRANSFER_COMPLETED` after the first file.
> 4. **Broken auth/PIN logic:** `LocalShareNode.respondPinChallenge` passes `''` fingerprint (breaks trusted devices), `rejectPinChallenge` resets the 3-attempt brute-force lockout, incoming approval clobbers PIN & leaks dialogs on 30s timeout, and empty `sha256` + missing `.part` passes commit verification.
> 5. **Severe security gaps:** Plaintext HTTP + bypassed cert pinning + fake X.509 PEM, Desktop same-origin HTML/SVG execution without CSP/`sandbox`/`nosniff`, `shell.openPath` arbitrary executable launching, live control token written to `logs/main.log`, permanent full-drive token minted/sent before peer accepts, `downloadUrlToFile` path traversal, unauthenticated `/v1/cancel`, and SSRF on Desktop proxy routes.

---

## 1. Transfer Speed & Performance Bottlenecks

### HIGH

- [x] **SPD-01 — HTTP Keep-Alive completely disabled on Android server**
  - **Implemented:** `TransferServerModule.kt` now runs an HTTP/1.1 keep-alive loop in `handleClient()`, sets `Connection: keep-alive` on known-length / drained responses (via `ThreadLocal` `connectionKeepAlive`), and safely closes sockets when a body isn't drained or client asks for `Connection: close`.
  - **Where:** `android/app/src/main/java/com/rohan/localshare/transfer/TransferServerModule.kt:459, 472, 496, 530, 579, 1695, 2015, 2054` (and `TransferClientModule.kt:46`)
  - **Problem:** Every server response hardcodes `Connection: close`. OkHttp's `ConnectionPool(5, 60s)` is effectively defeated — every chunk, thumbnail, and control call pays a fresh TCP handshake and slow-start ramp-up.
  - **Fix:** Implement an HTTP/1.1 keep-alive loop in `handleClient()` for fixed-length / known-body responses (default `Connection: keep-alive`, honor client `Connection: close`).

- [x] **SPD-02 — O(N²) disk I/O in Android chunked uploads (`StreamingSliceRequestBody.skip()`)**
  - **Implemented:** `TransferClientModule.kt` now seeks directly via `FileInputStream.channel.position(offset)` (with `skip()` fallback only for non-seekable streams) and raises buffer to 256 KB. *(EOF `contentLength()` clamping still pending under BUG-13.)*
  - **Where:** `android/app/src/main/java/com/rohan/localshare/transfer/TransferClientModule.kt:616, 619-631`
  - **Problem:** Every chunk opens the file from byte `0` and sequentially skips/reads to `offset` — O(N²) total I/O for large files. Also `contentLength()` returns requested `length` even if EOF arrives early (OkHttp `ProtocolException`).
  - **Fix:** Use `FileInputStream.channel.position(offset)` for file paths (with `skip()` fallback only for non-seekable streams) and clamp length to actual file size.

- [~] **SPD-03 — Desktop PC `/v1/fs/thumbnail` streams full raw photos & MP4 videos**
  - **Implemented:** `transfer-gateway.js` now returns `404` for video / non-image types and images > 5 MB, and sets `X-Content-Type-Options: nosniff`. *(Real server-side image resizing/video thumbnail generator still open.)*
  - **Where:** `nodejs-assets/nodejs-project/transfer-gateway.js:1205-1217`, `src/screens/RemoteExplorerScreen.js:473-511`
  - **Problem:** Unlike Android (240px JPEG + LRU cache), PC ignores `?size=250` and calls `this.streamFile(req, res, target)`, pushing full multi-MB images and entire raw MP4s into the mobile 3-column `<Image>` grid.
  - **Fix:** Generate and cache resized thumbnails server-side on PC (or return 404/placeholder for videos until supported).

- [x] **SPD-04 — `HashingModule` blocks RN native-modules thread & floods bridge**
  - **Implemented:** `HashingModule.kt` now runs on a 2-thread executor (shut down in `invalidate()`), throttles `HashingProgress` to 150 ms (+ final tick), uses a 512 KB buffer (also in `computeSha256`), and opens `content://` URIs once via `openFileDescriptor`.
  - **Where:** `android/app/src/main/java/com/rohan/localshare/crypto/HashingModule.kt:22-55, 60-79`
  - **Problem:** Runs synchronously on RN's shared Native Modules thread (stalls approvals, discovery, storage), uses a small 64 KB buffer, double-opens `content://` URIs, and emits `HashingProgress` on every 64 KB read (**~16,384 events per 1 GB**, ~65,536 per 4 GB).
  - **Fix:** Move onto a background executor, throttle progress to 100–200 ms (+ final 100%), increase buffer to 512 KB–1 MB, and open `content://` URIs once via `openFileDescriptor`.

- [x] **SPD-05 — Single shared `http.Agent({ maxSockets: 16 })` on Desktop**
  - **Implemented:** `desktop-node.js` splits HTTP pooling into `controlAgent` (8), `mediaAgent` (6), and `transferAgent` (8) (keeping `httpAgent` alias to `controlAgent`), adds timeouts, `res.on('close')`, `proxyRes.on('error')`, and header allowlists (`nosniff`, `CSP: sandbox`) on thumbnail/stream proxies, and destroys all 3 agents in `stop()`.
  - **Where:** `desktop/engine/desktop-node.js:180, 668-688, 1768-1796, 1798-1829, 2310, 2519, 2767`
  - **Problem:** Thumbnails (up to 200 `<img>` tags in `app.js:509,518`), long-lived video streams, keep-alive pings, uploads, and downloads share one `maxSockets: 16` pool. Gallery scrolling exhausts sockets → `/v1/live/ping` times out (3s) → **false disconnect and offline hotspot teardown mid-transfer**.
  - **Fix:** Split into dedicated agents: control/ping agent (short timeout, high priority), thumbnail/media agent (bounded concurrency), and transfer agent.

- [~] **SPD-06 — Serial stop-and-wait chunk uploads & global lock in `ChunkEngine`**
  - **Implemented:** `ChunkEngine.kt` now uses per-file locks (`ConcurrentHashMap<String, Any>`), 256 KB stream buffer, full `readChunk` loop, and removes the lock on `commitFile`. *(Pipelined/parallel chunk uploading still open.)*
  - **Where:** `android/app/src/main/java/com/rohan/localshare/transfer/ChunkEngine.kt:48-67`, `TransferClientModule.kt:285-320`, `desktop/engine/desktop-node.js:2570-2598`
  - **Problem:** Both Desktop (4 MB chunks) and Android upload chunks strictly serially (full RTT wait per chunk). `ChunkEngine` opens/closes `RandomAccessFile` on every chunk with a 64 KB buffer, and `@Synchronized` locks the entire instance across network reads so File A blocks File B.
  - **Fix:** Replace global `@Synchronized` with per-file locks shared across `/v1/stream`, `writeChunk*`, and `commitFile`; reuse larger buffers (256 KB–1 MB); consider pipelining/parallel chunks on high-BDP links.

- [~] **SPD-07 — `NearbyModule.saveReceivedFile` is single-threaded & copies entire file 2×**
  - **Implemented:** `NearbyModule.kt` now uses a 2-thread pool, atomically claims `incoming.remove(id, record)` before queueing, and cleans temp copies on failure/shutdown. *(Same-filesystem `renameTo` fast path still open.)*
  - **Where:** `android/app/src/main/java/com/rohan/localshare/nearby/NearbyModule.kt:70, 377-423`
  - **Problem:** `Executors.newSingleThreadExecutor()` serializes all saves (a 2 GB video blocks all small files, risking ACK timeout) and copies byte-by-byte before deleting Nearby's temp file (2× disk space, half throughput).
  - **Fix:** Use a small bounded pool (2–3 threads), atomically claim incoming payloads before queueing, and prefer same-filesystem `renameTo` with streaming copy fallback.

- [x] **SPD-08 — `WifiLock` race / leak / double-release drops Wi-Fi to power-save**
  - **Implemented:** Synchronized `acquireWifiLock`/`releaseWifiLock` in `TransferServerModule.kt` and `TransferClientModule.kt`; replaced `AtomicInteger` with per-payload `wifiLockHolders` set in `NearbyModule.kt` released in `releaseOutgoing`/`discardIncoming`/`stopAll`/`invalidate`.
  - **Where:** `TransferServerModule.kt:127-142`, `TransferClientModule.kt:65-80`, `NearbyModule.kt:88, 106-121, 273, 323-328, 340-344, 362, 487, 523, 540-544, 583`
  - **Problem:** Server & Client do non-atomic `decrementAndGet() <= 0` followed by `set(0)` + `release()`, releasing another active transfer's lock. `NearbyModule` both leaks the lock on cancel/disconnect (when map entry is removed before terminal update) and double-releases on failure.
  - **Fix:** Guard Server/Client counter + acquire/release in `synchronized(wifiLockSync)`. In `NearbyModule`, replace `AtomicInteger` with a `ConcurrentHashMap.newKeySet<Long>()` of active payload IDs.

- [~] **SPD-09 — Monolithic React Context re-renders entire app on every tick**
  - **Implemented:** `LocalShareNode.js` suppresses `lastSeen`-only `PEER_UPDATED` and throttles `_updateProgressNotification` (250 ms / integer %); `providers.js` throttles `TRANSFER_PROGRESS` (150 ms), bounds in-memory `transfers`, and moves `AsyncStorage.setItem` outside the `setTransfers` updater. *(Context splitting still open.)*
  - **Where:** `src/engine/providers.js:172-203, 444-498`, `src/engine/LocalShareNode.js:449-451, 1036-1055`, `src/engine/sendController.js:416-425`
  - **Problem:** Every `TRANSFER_PROGRESS` (~6.7/s per file, or every 1 MB chunk in JS fallback) and every `PEER_UPDATED` (even when only `lastSeen` changed) updates the single context and re-renders every screen. `updateForegroundProgress()` also crosses the RN bridge even when integer percent didn't change. `AsyncStorage.setItem` runs inside the `setTransfers` updater (impure).
  - **Fix:** Split context (`TransfersContext`, `PeersContext`, stable `ActionsContext`), suppress `PEER_UPDATED` when only `lastSeen` changed, throttle `updateForegroundProgress` by integer % or ≥250 ms, and move `AsyncStorage.setItem` outside state updaters.

### MEDIUM

- [~] **SPD-10 — Unbuffered Android server socket output & small buffers**
  - **Implemented:** `TransferServerModule.kt` now uses `BufferedOutputStream(s.getOutputStream(), 64 * 1024)`, adds `WifiLock` + 256 KB buffer on the Range stream branch, and uses a 256 KB buffer in `copyRecursive()`. *(Pre-`bind()` `sendBufferSize` still open.)*
  - **Where:** `TransferServerModule.kt:270, 357-359, 474-484, 1186, 1189, 1601`
  - **Problem:** Raw `s.getOutputStream()` (unbuffered), 64 KB buffer + no `WifiLock` on Range stream branch, 8 KB buffer in `copyRecursive`, 64 KB buffer in `computeSha256`, and `sendBufferSize` set only post-accept (should be set before `bind()` / tuned).
- [ ] **SPD-11 — Full prefix re-read/re-hash on resume (+ inflated speed math on Desktop)**
  - **Where:** `TransferClientModule.kt:210-218`, `desktop/engine/desktop-node.js:2499-2504`
  - **Problem:** Synchronously re-reads and hashes `0..offset-1` before sending bytes. Desktop adds `offset` to `bytesTransferred`, skewing `bytesTransferred / elapsed` speed display.
- [ ] **SPD-12 — Event-loop blocking sync I/O & repeated `powershell.exe` spawns on Desktop**
  - **Where:** `desktop/engine/desktop-node.js:19, 63, 141-152, 561, 625-653, 731, 866, 1105, 1248, 1931, 1983, 2019, 2027, 2147`, `desktop/main.js:573`
  - **Problem:** Standalone `pc:server` mode spawns `powershell.exe` every 750 ms (~80×/min); `execFileSync` up to 3s blocks handlers; `os.networkInterfaces()` runs on every peer check during sweeps; static assets use `readFileSync` per request.
- [ ] **SPD-13 — Desktop SSE thrashing & full transfer list DOM rebuilds**
  - **Where:** `desktop/public/app.js:1654-1663, 2521-2537`
  - **Problem:** Every `peer_found`/`scan_state` triggers `fetch('/api/peers')` + full `innerHTML` rebuild; `received_updated` reloads hidden tabs; `clipboard_sync` re-fetches `/api/clipboard-history` despite payload having `history`; transfer state change rebuilds up to 100 rows including thumbnails.
- [ ] **SPD-14 — Missing HTTP Range on `/api/received/file` & LocalSend 0% progress**
  - **Where:** `desktop/engine/desktop-node.js:2038-2055, 2666`, `TransferServerModule.kt:1677-1712`
  - **Problem:** Seeking/scrubbing breaks in Desktop local preview and Android `/v1/fs/download`; `sendViaLocalSend` shows 0% until the entire file completes.
- [ ] **SPD-15 — Base64 bridge path & JS fallback `speed: 0` flicker**
  - **Where:** `TransferClientModule.kt:411-425`, `src/engine/sendController.js:407-425`, `src/screens/RemoteExplorerScreen.js:311-375`
  - **Problem:** `uploadChunk` pays base64 overhead; JS fallback resets `currentSpeed = 0` when `elapsed < 0.5s`; mobile batch download/delete run serially.

---

## 2. Connection, Discovery & Offline-PC Issues

### CRITICAL

- [x] **CON-01 — Legacy BLE advertisement always exceeds 31-byte limit (+ UTF-8 truncation)**
  - **Implemented:** `BleDiscoveryModule.kt` splits `serviceUuid` (primary) and UTF-8-safe `serviceData` (≤10 B, `scanResponse`).
  - **Where:** `android/app/src/main/java/com/rohan/localshare/discovery/BleDiscoveryModule.kt:70-74`
  - **Problem:** Flags (3 B) + 128-bit `addServiceUuid` (18 B) + 128-bit `addServiceData` (18 B + up to 20 B) = **39–59 bytes**, exceeding the 31-byte legacy BLE limit even when payload is empty. `.toByteArray().take(20)` can also split multi-byte UTF-8 chars.
  - **Fix:** Move `serviceData` (or name) to `scanResponse` `AdvertiseData` (separate 31-byte budget), use a 16-bit UUID, or use extended advertising on API 26+; truncate on UTF-8 code-point boundaries.

- [x] **CON-02 — Uncaught `SecurityException` crash on Android 12+ in `BleDiscoveryModule`**
  - **Implemented:** `BleDiscoveryModule.kt` checks `BLUETOOTH_ADVERTISE`/`BLUETOOTH_SCAN`/`BLUETOOTH_CONNECT` on API 31+ and guards `result.device.name` and BLE calls against `SecurityException`.
  - **Where:** `android/app/src/main/java/com/rohan/localshare/discovery/BleDiscoveryModule.kt:42, 92, 103, 115, 153, 174, 185`
  - **Problem:** Suppresses `MissingPermission` with no runtime permission check or `SecurityException` catch. Accessing `result.device.name` (line 153) requires `BLUETOOTH_CONNECT` on Android 12+ (`targetSdkVersion = 34`) even when `BLUETOOTH_SCAN` (`neverForLocation`) is granted → crashes Binder/callback thread.
  - **Fix:** Verify runtime permissions before calling BLE APIs and wrap calls + `result.device.name` in `try/catch (SecurityException)`.

### HIGH

- [x] **CON-03 — NSD `PeerLost` emits wrong ID → lost peers stay stuck in list**
  - **Implemented:** `NsdDiscoveryModule.kt` maps `serviceName -> deviceId` (fallback strips `LocalShare-`), `LocalShareNode._handlePeerLost` strips `LocalShare-`, and `desktop-node.js` adds `pruneStalePeers()` + `peer_lost` SSE listener in `desktop/public/app.js`.
  - **Where:** `android/app/src/main/java/com/rohan/localshare/discovery/NsdDiscoveryModule.kt:42, 140-144`, `src/engine/LocalShareNode.js:1067-1073`
  - **Problem:** Kotlin registers `"LocalShare-<deviceId>"` and emits `serviceInfo.serviceName` on `PeerLost`, while JS checks `this.peerMap.has(peerId)` (keyed by raw `<deviceId>`). Desktop `this.peers` (`desktop-node.js:237`) is also never pruned.
  - **Fix:** Track `serviceName -> deviceId` map in `NsdDiscoveryModule` (remove on loss), strip prefix fallback in JS, and prune stale Desktop peers after `kPeerStaleMs` (45s).

- [x] **CON-04 — NSD `resolveService` race (`FAILURE_ALREADY_ACTIVE`), hung queue & bad IP filtering**
  - **Implemented:** `NsdDiscoveryModule.kt` adds `discoveryGeneration`, 5s resolve timeout, queued name dedup, `@Volatile` fields, and filters loopback/wildcard/link-local addresses (preferring IPv4).
  - **Where:** `android/app/src/main/java/com/rohan/localshare/discovery/NsdDiscoveryModule.kt:180-258`
  - **Problem:** `stopExistingDiscovery()` clears queue & resets `isResolving = false` while an in-flight resolve is still pending; no resolve timeout (one dead peer freezes all resolves forever); accepts loopback/wildcard/IPv6 link-local (`fe80::...%wlan0`); non-`@Volatile` shared fields allow self-discovery leak.
  - **Fix:** Add generation counter + resolve timeout + deduplication + `@Volatile`/sync guards; filter loopback/unspecified/link-local addresses (prefer IPv4 via `getHostAddresses()` on API 34+).

- [x] **CON-05 — Missing `invalidate()` in `NsdDiscoveryModule` & `BleDiscoveryModule`**
  - **Implemented:** Both modules now override `invalidate()` to stop radios/listeners/locks cleanly.
  - **Where:** `NsdDiscoveryModule.kt:22-277`, `BleDiscoveryModule.kt:29-214`
  - **Problem:** RN reload/destroy leaks `multicastLock`, NSD registration/discovery listeners, and `ADVERTISE_MODE_LOW_LATENCY` / `SCAN_MODE_LOW_LATENCY` callbacks (battery drain + `TOO_MANY_ADVERTISERS` / `APPLICATION_REGISTRATION_FAILED`).
  - **Fix:** Override `invalidate()` in both modules to tear down listeners, radios, and locks.

- [x] **CON-06 — Silent `BleDiscoveryModule.onScanFailed` with premature promise resolution**
  - **Implemented:** `BleDiscoveryModule.kt` clears `scanCallback` and emits `BleScanFailed` with `errorCode` in `onScanFailed`.
  - **Where:** `BleDiscoveryModule.kt:162-168`
  - **Problem:** Resolves `true` immediately before scan actually starts; `onScanFailed` is an empty stub leaving `scanCallback` non-null on failure (`SCAN_FAILED_SCANNING_TOO_FREQUENTLY`, etc.).
  - **Fix:** Reject promise or emit error event inside `onScanFailed` and clear `scanCallback`.

- [~] **CON-07 — Continuous overlapping subnet scan storms (Mobile & Desktop)**
  - **Implemented:** Parallel `53318`/`53317` probes (500 ms timeout), `clearTimeout` in `finally` on mobile, 30s mobile / 20s desktop intervals, skip periodic desktop scan while connected, expanded VPN/tunnel adapter filter. *(CIDR netmask scan & fallback ports `53328`/`53338` still open.)*
  - **Where:** `src/engine/LocalShareNode.js:784-793, 832-941`, `desktop/engine/desktop-node.js:162, 659-661, 1153-1198, 1226-1286`
  - **Problem:**
    - **Mobile:** 15s interval, but scanning 253 IPs × 2 ports sequentially (900 ms timeout, batches of 20) takes **~23.4s** → nonstop scanning, up to 506 leaked `setTimeout` timers per scan (`clearTimeout` not in `finally`), and misses fallback ports `53328`/`53338`.
    - **Desktop:** 12s interval, hardcoded `/24` (ignores netmask), 2 ports sequential × 800 ms = **~12.8s/subnet**, and misses `wireguard`/`wg`/`openvpn`/`tun`/`tap`/`warp`/`mullvad`/`proton`/`nord`/`veth`/`br-` virtual adapters.
  - **Fix:** Move `clearTimeout` to `finally`; probe ports in parallel with shorter timeouts (350–500 ms); derive range from netmask/CIDR; expand virtual-adapter filter; back off scan interval when idle/connected; include fallback ports.

- [x] **CON-08 — Auto-reconnect storm & missing `NetInfo` / `localIp` refresh**
  - **Implemented:** Added `NetInfo.addEventListener` (cleaned up in `stop()`) + `_reconnecting`/10s backoff in `LocalShareNode.js`; refreshed `this.localIp`/`selfDevice.address` in `desktop-node.js` `scanSubnet()`.
  - **Where:** `src/engine/LocalShareNode.js:35-52, 722-733, 1058-1064`, `desktop/engine/desktop-node.js:206, 231, 695, 1084, 1427, 1909`
  - **Problem:** Zero `NetInfo.addEventListener` anywhere in `src/`. Desktop computes `this.localIp` once in the constructor. Wi-Fi/hotspot/VPN switches leave `selfDevice.address` and QR codes stale (e.g., `127.0.0.1`). Mobile auto-reconnect has no in-flight guard or backoff → repeated `/v1/live/connect` popup storm on every scan hit.
  - **Fix:** Subscribe to `NetInfo.addEventListener` on Mobile; refresh `this.localIp` in Desktop `scanSubnet()` and before `/api/self` & `/v1/live/connect`; add `_reconnecting` flag + exponential backoff (stop on 401/403).

- [~] **CON-09 — Android server fixed 16-thread pool starvation & unclosed sockets on stop**
  - **Implemented:** `TransferServerModule.kt` tracks `activeSockets` and closes all open sockets in `stopServer()`. *(Control/data pool separation & bounded `TransferClientModule` executor still open.)*
  - **Where:** `TransferServerModule.kt:74, 300-312, 1184, 1357, 1860`, `TransferClientModule.kt:194, 387, 417, 466, 505, 548`
  - **Problem:** Approval latches (30s) + idle sockets (120s) share the 16-thread pool; 16 stalled/pending connections freeze `/v1/live/ping`, `/v1/cancel`, and active transfers. `stopServer()` never closes active client sockets. `TransferClientModule` spawns raw `Thread {}.start()` per call.
  - **Fix:** Track & close active sockets on stop; isolate control/approval vs data threads; replace raw client threads with a bounded `ExecutorService`.

- [ ] **CON-10 — Missing timeouts & unhandled proxy/stream errors**
  - **Where:** `LocalShareNode.js:222, 385, 1182, 1242, 1304`, `sendController.js:290, 436, 489`, `remoteFs.js`, `desktop-node.js:1768-1829, 2306-2346, 2423-2460, 2576-2588, 2628-2665`
  - **Problem:** Core `fetch()` calls lack `AbortController` timeouts. Desktop `httpRequest` does `body.pipe(req)` without `body.on('error')` or non-200 stream destroy. `/v1/session`, `/v1/chunk`, `/v1/file/commit`, `prepare-upload`, and proxy routes lack `timeout`, `res.on('close')` abort, and `proxyRes.on('error')`.
  - **Fix:** Add timeouts everywhere, attach `body.on('error')` / `proxyRes.on('error')` / `res.on('close')`, and destroy file streams on error.

- [~] **CON-11 — `LocalHotspot` promise hang, short 4s IP wait & wrong IP selection**
  - **Implemented:** `LocalHotspot.kt` fires `onError` when `onStopped()` occurs during startup, interrupts `ipPollThread` on `stop()`, and raises `IP_WAIT_MS` to 8s. *(SoftAP interface scoring, API < 33 Location pre-check, and WPA3-OWE mapping still open.)*
  - **Where:** `android/app/src/main/java/com/rohan/localshare/bootstrap/LocalHotspot.kt:122-147, 156, 180-185, 245-273, 285`
  - **Problem:** If `onStopped()` fires while polling for IP (`current == null`), no error callback runs → promise hangs forever. `IP_WAIT_MS = 4000L` is tight for 5 GHz SoftAP init on OEMs. Poll thread isn't interrupted on `stop()`. Unknown site-local IPv4 interfaces can be picked over SoftAP.
  - **Fix:** Fire `onError` in `onStopped()` when `starting && current == null`; interrupt poll thread on stop; increase `IP_WAIT_MS` to 8–10s; map WPA3-OWE explicitly; check Location enabled on API < 33.

- [~] **CON-12 — `OfflinePcModule.stopInternal()` hangs `pendingStart` + GATT >512 B / RPA lockout**
  - **Implemented:** `OfflinePcModule.kt` confines `onStartSuccess` to `main`, rejects `pendingStart` in `stopInternal()`, zeroizes `sessionKey`, caps `fp` to 96 chars, and enforces `infoBytes.size <= 512`. *(Offset/MTU clamp, RPA disconnect unlock, and pre-API-33 notify sync still open.)*
  - **Where:** `android/app/src/main/java/com/rohan/localshare/bootstrap/OfflinePcModule.kt:284-296, 298-300, 320-325, 342-354, 380-404, 464-469, 490-495, 502-529, 540-585`
  - **Problem:** `pendingStart` touched across Binder & `main` threads and never rejected on `stopInternal()`. `infoBytes` can exceed the 512-byte GATT attribute cap (uncapped `fp`). `offset < 0` and `newMtu <= 1` unchecked. BLE disconnect during `STATUS_WAITING` pins `helloDevice` to old MAC (blocks rotated-RPA reconnect). Unsynchronized `preparedWrites` and pre-API-33 `notifyStatus`.
  - **Fix:** Confine `pendingStart` to `main` and reject on stop; cap `infoBytes <= 512`; validate `offset` and clamp `chunk` to `[1, 512]`; synchronize `preparedWrites`/pre-33 notifies; reset state or allow reconnect on disconnect during wait; zeroize session key bytes on stop.

- [~] **CON-13 — Desktop `offline-session.js` / `wifi-join.js` races, English-only `netsh`, profile leak**
  - **Implemented:** Shared `cancelled` flag between `end()`/`join()`, prefers connected adapter, keeps `this.joined` if `delete profile` fails, and resets `this.userDisconnected = false` in `connectToLivePeer()`. *(Crash cleanup journal, non-English `netsh` fallback, trailing `\` in `quoteArg`, and NTFS ACLs still open.)*
  - **Where:** `desktop/engine/offline-session.js:98-113, 120-166`, `desktop/engine/wifi-join.js:111-131, 142-147, 228-252, 276-298`, `desktop/engine/desktop-node.js:282-285`
  - **Problem:**
    - `end()` ignores `this.busy` → deletes profile mid-join or lets `join()` switch Wi-Fi after cancel.
    - `this.joined = null` cleared before `netsh delete profile` succeeds → retries leak profile.
    - No disk journal → crash leaves `LocalShare-*` profile (with plaintext Wi-Fi key) and disconnects original Wi-Fi.
    - `parseInterfaces()` only matches English `netsh` labels and blindly picks `adapters[0]`.
    - `quoteArg()` misses trailing `\` escaping closing quote.
    - `mode: 0o600` doesn't restrict NTFS ACLs in `os.tmpdir()`.
    - Connecting via hotspot never resets `this.userDisconnected = false` (leaves keep-alive permanently dead).
  - **Fix:** Share abort/cancel flag between `end()`/`join()`; clear `this.joined` only after delete succeeds; persist pending cleanup journal for next launch; prefer connected adapter & add non-English fallback; reject/escape trailing `\`; reset `userDisconnected = false` on `connectToLivePeer()`.

- [x] **CON-14 — Phone `disconnectLive()` doesn't stop hotspot; heartbeat/ping leaks**
  - **Implemented:** `LocalShareNode.js` calls `pcBootstrap.handleLiveDisconnected()` in `disconnectLive()`, clears `pingIntervalId` in `onLivePeerDisconnected()`, reads live `this.connectedPeer`, and disconnects after 3 consecutive failed pings.
  - **Where:** `src/engine/LocalShareNode.js:405-426, 1239-1295`
  - **Problem:** `disconnectLive()` never calls `this.pcBootstrap.handleLiveDisconnected()` (hotspot stays on forever). `onLivePeerConnected` never starts heartbeat. `onLivePeerDisconnected` never clears `this.pingIntervalId`. Heartbeat captures stale `peer` object and ignores repeated network failures forever.
  - **Fix:** Wire `pcBootstrap.handleLiveDisconnected()` in `disconnectLive()`, clear `pingIntervalId` on disconnect, read live `this.connectedPeer` in heartbeat, and disconnect after N consecutive failed pings.

### MEDIUM

- [ ] **CON-15 — Protocol mismatches across Android Kotlin, Desktop & LocalSend**
  - **Where:** `TransferServerModule.kt:1820-1896`, `TransferSecurityHelper.kt:45-51`, `transfer-gateway.js:47-56, 1255-1270`, `desktop-node.js:2622`, `sendController.js:499`
  - **Problem:** Android `/v1/live/connect` doesn't verify `pairingCode`; `/v1/live/ping` auth differs between Android (protected) and PC (public); both LocalSend senders advertise `protocol: 'https'` over plain `http://`.
- [ ] **CON-16 — `normalizeIp` strips IPv6 brackets, breaking URL interpolation** (`desktop-node.js:129-139, 669, 1709, 1723, 1748, 1762`).
- [ ] **CON-17 — `keepAliveInterval` has no re-entrancy guard & `onLiveDisconnected` skips `transferGateway.connectedPeer = null`** (`desktop-node.js:569-577, 664-702, 1098-1110`; also `connectToLivePeer` skips `onLiveStateChanged`).
- [ ] **CON-18 — `isSelfRecord` drops remote peers sharing PC's `displayName`; `findMatchingPeerKey` merges solely by IP** (`desktop-node.js:864, 947, 1032`).
- [ ] **CON-19 — `handlePeerFound` defaults port to `53317` (vs `53318`) and skips `keepExistingName`** (`desktop-node.js:1032, 1054`).
- [ ] **CON-20 — `NearbyController` stale `onDisconnected` race (no connection generation ID)** (`src/engine/nearbyController.js:562-592, 1149-1159`).
- [x] **CON-21 — `TransferServerModule.startServer(0)` resolves `0` instead of `serverSocket?.localPort`** (`TransferServerModule.kt`).

---

## 3. Correctness, Data Corruption & Crash Bugs

### CRITICAL

- [x] **BUG-01 — `thumbnailCache` `LruCache` missing `sizeOf()` → unbounded RAM / OOM**
  - **Implemented:** Overrode `sizeOf(key, value) = value.size` and keyed entries by `"$filePath:${target.lastModified()}"`.
  - **Where:** `TransferServerModule.kt:108, 573`
  - **Problem:** `LruCache<String, ByteArray>(10 * 1024 * 1024)` counts **entries**, not bytes → holds up to **10,485,760** thumbnails in heap until `OutOfMemoryError`.
  - **Fix:** Override `sizeOf(key, value): Int = value.size` and include `lastModified()` in cache key.

- [x] **BUG-02 — Active >10 min `/v1/stream` transfers deleted mid-flight**
  - **Implemented:** Added `inFlightSessions` refcount in `TransferServerModule.kt` wrapping `/v1/stream` and `/v1/chunk`, skipped active sessions in `pruneExpiredSessions()`, and refreshed timestamps inside `emitReceiveProgress()`.
  - **Where:** `TransferServerModule.kt:226-230, 290, 1417, 1510, 1592`
  - **Problem:** `sessionTimestamps[sessionId]` is updated only once before the stream loop. After 10 min, `pruneExpiredSessions()` revokes the session and deletes the active `.localshare.part` file.
  - **Fix:** Track active `inFlightSessions` refcounts (increment in `try`, decrement in `finally`), skip pruning them, and refresh timestamps periodically during streaming.

- [x] **BUG-03 — Cross-session `.localshare.part` filename collision & deletion**
  - **Implemented:** `/v1/session` validates every `fileId` against `safeIdPattern` (non-dot) and rejects with `409 file_id_in_use` if another active session already owns the same `fileId` (protects active `.part` files without breaking cross-session resume).
  - **Where:** `ChunkEngine.kt:50, 64, 100, 131`, `TransferServerModule.kt:218, 1402, 1594`
  - **Problem:** Partial files use `$fileId.localshare.part` without `sessionId`. Two sessions with matching `fileId` corrupt, truncate, or delete each other's partial data.
  - **Fix:** Scope partial files as `"${sessionId}__${fileId}.localshare.part"`.

- [x] **BUG-04 — Desktop `pullRemoteFile` silently marks truncated downloads 100% completed**
  - **Implemented:** `desktop-node.js` uses random hex ID, streams to `.localshare.part`, verifies `res.complete` + `Content-Length`, atomically renames on completion, destroys/unlinks on error/abort/timeout, and emits `received_updated`.
  - **Where:** `desktop/engine/desktop-node.js:2744-2813`, `desktop/public/app.js:816-821`
  - **Problem:** Writes directly to final path (no `.part` + atomic rename), no `res.on('error')`/`aborted`, no `bytesTransferred === totalBytes` check, `id: pull-${Date.now()}` collides across concurrent batch downloads, leaks FD on error, and omits `received_updated` broadcast.
  - **Fix:** Use random hex ID, write to `.localshare.part`, verify `res.complete` + `Content-Length`, atomic rename on success, destroy/unlink on error/abort, emit `received_updated`.

- [x] **BUG-05 — `respondPinChallenge` breaks trusted devices & `rejectPinChallenge` bypasses brute-force lockout**
  - **Implemented:** `LocalShareNode.js` now calls `this.pairing.respondToChallenge(deviceId, pin)` and `this.pairing.clearChallenge(deviceId)`.
  - **Where:** `src/engine/LocalShareNode.js:1135-1143` vs `src/engine/pairing.js:209-215, 309-333`
  - **Problem:** `respondPinChallenge` calls `this.pairing.evaluate(deviceId, '', pin)` instead of `respondToChallenge(deviceId, pin)` (throws `fingerprint_mismatch` for trusted devices). `rejectPinChallenge` calls `resetAttempts(deviceId)` instead of `clearChallenge(deviceId)` (resets `MAX_ATTEMPTS = 3` lockout whenever declined).
  - **Fix:** Call `respondToChallenge(deviceId, pin)` and `clearChallenge(deviceId)`.

- [x] **BUG-06 — Incoming LAN approval clobbers PIN, skips tracking & leaks dialog on 30s timeout**
  - **Implemented:** `ReceiveController` tracks `pendingApprovals`, avoids clobbering active PIN `challenge` events, populates `incomingSessions` and emits `TRANSFER_QUEUED` on accept; `TransferServerModule.kt` emits `IncomingSessionTimeout` -> `NativeEvents.js` -> `LocalShareNode.js` -> `providers.js` dismisses `activeChallenge`.
  - **Where:** `src/engine/receiveController.js:68-121`, `src/engine/LocalShareNode.js:114-116`, `src/engine/providers.js:184-186`, `TransferServerModule.kt:1342-1369`
  - **Problem:** Emits `PIN_CHALLENGE_REQUESTED` twice (second `approve` overwrites `display` PIN); Accept never populates `incomingSessions` or emits `TRANSFER_QUEUED`; 30s native timeout sends no dismissal event to JS so `PinDialog` stays stuck.
  - **Fix:** Unify into one event, populate `incomingSessions` on accept, and emit native timeout/dismiss event to clear `activeChallenge`.

- [x] **BUG-07 — Multi-file native sends corrupt completion/cancel/failure state**
  - **Implemented:** Keyed `activeCancelFlags` by `"$sessionId:$fileId"` (and prefix-matched in `cancelSession`), suppressed `SendFailed` when cancelled, and prevented per-file `onSendFinished`/`onSendFailed` in `LocalShareNode.js` from prematurely completing or double-failing multi-file sessions.
  - **Where:** `src/engine/sendController.js:313-362`, `src/engine/LocalShareNode.js:375-377`, `TransferClientModule.kt:117, 196, 231-241, 350-374`
  - **Problem:** `SendFinished` fires per file but maps to session-level `TRANSFER_COMPLETED` after file 1. `totalBytes` jumps between single file size and session total. Cancel triggers `SendFailed`, flipping status from `cancelled` → `failed`. `activeCancelFlags` is keyed only by `sessionId` (concurrent files break cancel).
  - **Fix:** Separate per-file vs session events, track cumulative bytes, suppress `SendFailed` after cancel, and key `activeCancelFlags` by `"$sessionId:$fileId"`.

- [x] **BUG-08 — Empty `sha256` + missing `.part` passes commit check on Android**
  - **Implemented:** `TransferServerModule.kt` checks auth first, returns `404` when `!partFile.exists()`, requires 64-char hex `expectedSha256`, and deletes corrupted `.part` on hash mismatch.
  - **Where:** `TransferServerModule.kt:1582, 1597-1619`
  - **Problem:** When `!partFile.exists()`, `actualSha` is `""`. If client omits `sha256`, `"".equals("")` is `true` → calls `commitFile()` → uncaught `IllegalStateException` and dropped socket. Hash mismatch also keeps the corrupted `.part` file, deadlocking resume.
  - **Fix:** Return `404` when `!partFile.exists()`, require 64-char hex `sha256`, and delete/reset `.part` on hash mismatch.

### HIGH

- [~] **BUG-09 — `_sendLocalSend` uploads wrong file on duplicate filenames** (`src/engine/sendController.js:519-524`) — **Fixed index matching & `protocol: 'http'`**. *(Cancel/progress for native LocalSend upload still open.)*
- [x] **BUG-10 — Integer overflow, negative `Content-Length` & header DoS on Android server** (`TransferServerModule.kt`, `TransferSecurityHelper.kt:61`) — added 8 KB header line cap, 100-header cap, bare `\n` handling, overflow-safe `readChunkedBody()` size check, overflow-safe negative `Content-Length` check on `/v1/stream`, and 64-bit `contentLengthLong` on `/v1/chunk`.
- [x] **BUG-11 — Silent truncation on short reads in `ChunkEngine` / `TransferServerModule`** (`ChunkEngine.kt`, `TransferServerModule.kt`) — `writeChunkFromStream` throws `EOFException` on short read, `readChunk` loops until filled/EOF, and `commitFile` uses per-file locks.
- [x] **BUG-12 — `TransferForegroundService` missing Android 15 `onTimeout()`, WakeLock expiry & `startForegroundService` abuse** (`TransferForegroundService.kt`) — renews WakeLock timeout in `onStartCommand()`, implements `onTimeout(startId: Int)` (SDK 34), and updates progress via `NotificationManagerCompat.notify()` instead of repeated `startForegroundService()`.
- [~] **BUG-13 — `TransferClientModule` fails open on `verified`, NPE on null header, no retry on stream & unbounded `chunkSize`** (`TransferClientModule.kt`) — **Fixed `optBoolean("verified", false)` fail-closed and clamped `chunkSize` to `[64 KB, 16 MB]`**. *(Null header guard & stream retry still open.)*
- [~] **BUG-14 — `onClipboardChanged` null crash + clipboard hash scheme mismatch** — **Fixed `onClipboardChanged` null capture in `LocalShareNode.js`, server-side SHA-256 verification on Android `POST /v1/clipboard`, and `@Volatile` on `lastClipboardHash`/`lastWrittenHash`**. *(JS `pushClipboard` SHA-256 still open.)*
- [x] **BUG-15 — `RemoteExplorerScreen.handlePreview` downloads whole file before `.slice(0, 20000)` + async races & stale `loadError`** — added `Range: bytes=0-19999` header on preview fetch, `reqIdRef` sequence guards on `loadStorage`/`loadCategory`/`performSearch`, and `setLoadError('')` reset in `performSearch`.
- [~] **BUG-16 — `NearbyController._maybeVerify` ignores `session.cancelled` + `_sendOneFile` leaks FD** (`src/engine/nearbyController.js`, `NearbyModule.kt`) — **Fixed `_maybeVerify` cancel check (+ deletes saved file) and `NearbyModule.invalidate()` incoming cleanup + `shutdownNow()`**. *(`_sendOneFile` pre-send FD cleanup still open.)*
- [x] **BUG-17 — Desktop Share Hub crashes on clicking "Change" (`selectPeer(null)`)** (`desktop/public/app.js:1806-1823`).
- [x] **BUG-18 — Unbounded response buffering, `body.pipe(req)` missing error handler & undrained `readJson`** (`desktop-node.js`) — **Added 4 MB cap + `body.on('error')` + non-200 `res.resume()`/`body.destroy()` in `httpGetFast`/`httpRequest`**. *(`readJson` `req.destroy()` still open.)*

### MEDIUM

- [~] **BUG-19 — Session/approval races & multi-file `sessionMetricsMap` bug** (`TransferServerModule.kt`) — **Fixed duplicate accepted `sessionId` (`409`), immediate removal of rejected sessions, and `/v1/session` `fileId` validation**. *(`sessionMetricsMap` per-file keying still open.)*
- [x] **BUG-20 — Symlink cycle infinite recursion in FS walk & copy** (`TransferServerModule.kt`) — `visitedDirs` now tracks `dir.canonicalPath` in all FS walks.
- [~] **BUG-21 — Main/RN thread 2s `latch.await` in clipboard + `clipListener` leak + `file://` `%20` decode missing** (`StorageModule.kt`) — **Fixed `clipListener` leak via `invalidate()` + `@Volatile lastWrittenHash`**. *(Non-blocking clipboard promise & URL-decode still open.)*
- [x] **BUG-22 — Broken HTTP suffix-Range (`bytes=-500`) & case-sensitive prefix in `streamFsFile`** (`TransferServerModule.kt`) — case-insensitive `bytes=`, RFC 9110 suffix-range parsing, and first-range selection.
- [x] **BUG-23 — Desktop staged file queue wiped even when send fails** (`desktop/public/app.js:1928-1938`).
- [~] **BUG-24 — Desktop `main.js` lifecycle bugs:** fixed `!mainWindow.isDestroyed()`, safe `JSON.stringify` in `writeLog()`, and `bluetoothSelectCallback('')` cleanup on window close (`desktop/main.js`). *(`uncaughtException` & `dialog:openFolder` folder sending still open.)*
- [ ] **BUG-25 — Desktop `app.js` unhandled rejections & hardcoded `53318` fallback to LocalSend peers** (`desktop/public/app.js:386, 417, 859, 973, 1024, 1245, 1321, 1348, 1389, 2326, 2589, 2654`).
- [ ] **BUG-26 — `LocalShareNode.start()` leaks internal listeners; `stop()` wipes provider listeners; constructor race** (`src/engine/LocalShareNode.js:119, 184, 445-454, 709`).
- [x] **BUG-27 — `StorageModule.listReceivedFiles()` uses 32-bit `name.hashCode()` as `id` & `ChunkEngine.computeChunkCount` overflow** (`StorageModule.kt` uses `file.absolutePath`, `ChunkEngine.kt` uses overflow-safe `(totalBytes - 1L) / chunkSize + 1L`).

---

## 4. Security Issues

### CRITICAL

- [~] **SEC-01 — Plaintext HTTP everywhere + cert pinning bypassed + fake X.509 PEM**
  - **Implemented:** `TransferClientModule.createPinnedClient` now fails closed (`CertificateException` when `expectedFingerprint` is empty), and `EphemeralCertModule.kt` removed the misleading fake `-----BEGIN CERTIFICATE-----` wrapper around raw SPKI bytes (now exports wrapped `PUBLIC KEY` PEM + unused imports removed). *(Full cross-platform TLS via `SSLServerSocket` + `https.createServer` + real X.509 certificate builder remains open as a coordinated protocol migration.)*
  - **Where:** `AndroidManifest.xml:80`, `TransferServerModule.kt:268-272, 1287, 1300`, `TransferClientModule.kt:132-135, 162, 200, 508, 558`, `EphemeralCertModule.kt:43-52`
  - **Problem:** All files, clipboard, and bearer tokens traverse LAN in plaintext. Main transfer calls pass `getClient(null)`. `createPinnedClient` fails open on empty fingerprint. `EphemeralCertModule` wraps raw SPKI bytes inside `-----BEGIN CERTIFICATE-----` (not a valid X.509 cert) and `getKeyPair()` is unused.
  - **Fix:** Generate real self-signed X.509 cert, serve over `SSLServerSocket`, enforce non-empty fingerprint pinning, and restrict cleartext traffic.

- [~] **SEC-02 — Desktop same-origin HTML/SVG execution + missing CSP + `no-sandbox`**
  - **Implemented:** `/api/received/file` adds `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox`, and forces `attachment` + `application/octet-stream` for HTML/SVG/XML/JS; `desktop/main.js` adds `setWindowOpenHandler` deny + `will-navigate` origin guard; proxy routes allowlist headers and enforce `nosniff` + `CSP: sandbox`. *(Global app CSP on static HTML & portable Chromium sandbox constraints remain.)*
  - **Where:** `desktop/engine/desktop-node.js:1768-1796, 1798-1829, 2038-2055, 2146-2150`, `desktop/public/index.html:1-8`, `desktop/main.js:36-42, 430-438`
  - **Problem:** `/api/received/file` serves `.html`/`.svg` inline without `X-Content-Type-Options: nosniff` or `Content-Security-Policy: sandbox`, and proxy routes forward raw peer headers onto `127.0.0.1:53319` (with `HttpOnly` cookie auto-attached, `no-sandbox`, and no `will-navigate`/`setWindowOpenHandler`).
  - **Fix:** Add `nosniff`, `Content-Security-Policy: sandbox`, force `attachment` + `application/octet-stream` for active types, allowlist proxied headers, add strict app CSP, and restrict navigation/popups in `main.js`.

- [x] **SEC-03 — Arbitrary file execution via `shell.openPath` on received files**
  - **Implemented:** `desktop/main.js` verifies `isFile()` inside `storageDir` and reveals blocked executable/script extensions via `shell.showItemInFolder()` instead of executing them.
  - **Where:** `desktop/main.js:618-630`, `desktop/public/app.js:2791-2803, 3254-3258, 3321-3325`
  - **Problem:** Clicking "Open" runs `shell.openPath(targetPath)` on peer-supplied `.exe`/`.msi`/`.bat`/`.ps1`/`.lnk`/etc. (contradicts `desktop-node.js:1364`). `isReceivedPath` also doesn't verify `isFile()`.
  - **Fix:** Reuse `resolveSafeReceivedFile()`, use `shell.showItemInFolder()`, or block/confirm executable extensions.

- [x] **SEC-04 — Live per-launch control token written in plaintext to `logs/main.log`**
  - **Implemented:** `desktop-node.js` now logs `http://127.0.0.1:${this.controlPort}/` without the `?token=` query secret.
  - **Where:** `desktop/engine/desktop-node.js:709, 1304-1306`, `desktop/main.js:51-71, 92-108`
  - **Problem:** `console.info(' Web UI: ' + this.getControlUrl())` writes `http://127.0.0.1:53319/?token=<64-hex>` directly into `logs/main.log`.
  - **Fix:** Redact the `?token=...` query parameter before logging.

- [~] **SEC-05 — Permanent full-drive token minted/sent before peer accepts & reused by IP**
  - **Implemented:** Removed port-less `ip:${ip}` fallback key in `peerTokenKeys()`, matched port+address in lookup, and wrote `stateFile` with `mode: 0o600`. *(Minting token strictly after peer acceptance / Electron `safeStorage` still open.)*
  - **Where:** `desktop/engine/desktop-node.js:256-260, 300-315, 325-326, 691-700, 876-889, 1076-1096, 1905-1921`
  - **Problem:** `connectToLivePeer()` mints & saves `exposeDrives: true` token inside the outgoing request before peer accepts. Auto-reconnect matches bare `address` (leaks new token on DHCP IP reuse). Port-less `ip:${ip}` key leaks token to other ports on the same IP. Stored plaintext in `~/.localshare-state.json`.
  - **Fix:** Mint/persist only after acceptance & deviceId+fingerprint match, remove `ip:${ip}` key, write state file with `mode: 0o600` (or Electron `safeStorage`).

- [x] **SEC-06 — Path traversal in Android `TransferClientModule.downloadUrlToFile`**
  - **Implemented:** `TransferClientModule.kt` sanitizes `fileName` basename and verifies `canonicalFile.path.startsWith(dir.canonicalFile.path + File.separator)`.
  - **Where:** `android/app/src/main/java/com/rohan/localshare/transfer/TransferClientModule.kt:551-556`
  - **Problem:** `File(dir, fileName)` has no basename sanitization or canonical confinement check.
  - **Fix:** Sanitize filename and assert `canonicalPath.startsWith(dir.canonicalPath + File.separator)`.

- [x] **SEC-07 — Unauthenticated `/v1/cancel` + wildcard CORS `*` on Android server**
  - **Implemented:** `TransferServerModule.kt` issues a 24-byte random `sessionToken` on `/v1/session` accept, validates `x-localshare-session-token` constant-time on `/v1/stream`, `/v1/chunk`, `/v1/file/commit`, and `/v1/cancel`, cleans up on session close, drops wildcard `Access-Control-Allow-Origin: *` across all responses, and adds `X-Content-Type-Options: nosniff`. Senders updated end-to-end in `TransferClientModule.kt`, `NativeBridge.js`, `sendController.js`, and `desktop-node.js`.
  - **Where:** `TransferSecurityHelper.kt:45-51`, `TransferServerModule.kt:1662-1675, 2011, 2051`
  - **Problem:** Any LAN host or webpage can abort active transfers and delete `.localshare.part` files; `/v1/stream`, `/v1/chunk`, `/v1/file/commit` lack per-session secret/IP binding.
  - **Fix:** Issue a per-session secret on `/v1/session` accept, require it on transfer/cancel routes, and drop wildcard `Access-Control-Allow-Origin: *`.

### HIGH

- [x] **SEC-08 — SSRF & unvalidated `ip`/`port` across Desktop `/api/remote-*` & `/api/live/connect`** — applied `isSafeProxyTarget(ip, port)` across `/api/remote-fs/{list,copy,delete,pull,thumbnail,stream}`, `/api/live/connect`, and `/api/remote-clipboard/push`.
- [x] **SEC-09 — HTTP header (CRLF) injection in Android `/v1/fs/download`** (`TransferServerModule.kt`) — sanitizes `target.name` replacing `[\r\n"\\]` with `_`.
- [ ] **SEC-10 — Release APK signed with `debug.keystore` & `minifyEnabled false`** (`android/app/build.gradle:34-50`).

### MEDIUM

- [ ] **SEC-11 — `StorageModule.openRemoteStreamUrl` unvalidated scheme/URI & overly broad `file_paths.xml`** (`StorageModule.kt:168-177, 248-260`, `res/xml/file_paths.xml:1-6`).
- [ ] **SEC-12 — `OfflinePcModule` unauthenticated first-come `HELLO_UUID` & readable `INFO_UUID`/`STATUS_UUID`** (`OfflinePcModule.kt:237-274, 411-414`).
- [ ] **SEC-13 — `PinModule` excludes leading-zero PINs & `NativeBridge.js` shape mismatch** (`PinModule.kt:23, 51`, `src/native/NativeBridge.js:44-49`).

---

## 5. UI, State & Packaging / `nodejs-assets` Findings

### HIGH

- [x] **UI-01 — `DevicesScreen` QR scanner missing debounce/in-flight lock** (`src/screens/DevicesScreen.js`) — gated `handleQrPayload` with `scanLockRef` (reset on `openScanner`).
- [~] **UI-02 — Unbounded in-memory `transfers` array in `providers.js` & missing `LocalSendGateway` `onProgress` on Desktop** — **Bounded `transfers` array in `providers.js` (active + 100 terminal)**. *(Desktop `LocalSendGateway` `onProgress` still open.)*

### MEDIUM

- [~] **UI-03 — Manual peer ID & code-entry mismatches in `DevicesScreen`** — aligned `manual-${host}-${port}` ID with `LocalShareNode.addManualPeer` and included `platform === 'unknown'` in 6-digit code lookup. *(Radar `otherPeers` & camera `mounted` checks still open.)*
- [~] **UI-04 — `TransfersScreen` duplicate/index `keyExtractor` & tapping multi-file transfer fails** — fixed `keyExtractor` for received files and clipboard history. *(Tapping multi-file summary row still open.)*
- [ ] **UI-05 — Nearby sender 4-digit UKEY2 code only shown in a 3-second toast** (`src/engine/providers.js:248-252`, `src/components/ToastBanner.js:34-42, 67`).
- [ ] **UI-06 — `RemoteExplorerScreen` missing `AppState` resume check for all-files access & silent `targetPeer` ignore** (`src/screens/RemoteExplorerScreen.js:125-129, 195-205`).
- [ ] **LEAN-01 — Dead artifacts only (NOT the whole `nodejs-assets/` folder):**
  - **Active (KEEP):** `nodejs-assets/nodejs-project/{transfer-gateway,localsend-gateway,fs-service,models,protocol}.js` are actively imported by Desktop (`desktop-node.js`, `main.js`), copied by `scripts/build_desktop.js:22-23`, and covered by tests.
  - **Dead (safe to remove):** `nodejs-assets/nodejs-project/main.js`, `nodejs-assets/nodejs-project/package.json`, and stale `nodejs-mobile-react-native` entry inside `package-lock.json`.

---

## 6. Phased Fix & Verification Roadmap

```mermaid
flowchart LR
  P0["Phase 0: Baseline & Safety"] --> P1["Phase 1: Speed & Stability"]
  P1 --> P2["Phase 2: Connections & Discovery"]
  P2 --> P3["Phase 3: Correctness & Data Integrity"]
  P3 --> P4["Phase 4: Security Hardening & Release"]
```

### Phase 0 — Baseline Lock (0.5 day)
- Run and record baseline: `npm run type-check`, `npm run lint`, `npm test`, `npm run test:integration`, and `android\gradlew.bat :app:testDebugUnitTest`.
- Note existing uncommitted changes (`git status`) before making surgical fixes.

### Phase 1 — Immediate Transfer Speed & OOM / Freeze Wins (2–3 days)
*Goal: 3×–10× faster transfers, smooth gallery browsing, no OOM crashes or UI freezes.*
1. **BUG-01:** Add `sizeOf()` to `TransferServerModule.thumbnailCache` `LruCache`.
2. **SPD-01:** Enable HTTP/1.1 `Connection: keep-alive` in `TransferServerModule.kt`.
3. **SPD-02:** Replace `skip()` O(N²) loop with `FileChannel.position(offset)` in `TransferClientModule.kt` and clamp `contentLength()`.
4. **SPD-08:** Fix `WifiLock` atomic/synchronized refcount on Server, Client, and Nearby (`ConcurrentHashMap.newKeySet<Long>()`).
5. **SPD-05:** Split Desktop `http.Agent` (control/ping, thumbnails, transfers) + add timeouts, `res.on('close')`, and `proxyRes.on('error')` on proxy routes (**CON-10** partial).
6. **SPD-03:** Stop streaming raw full photos/MP4s from PC `/v1/fs/thumbnail` (real downscaled JPEG cache or 404 for video).
7. **SPD-04:** Move `HashingModule` off RN thread, throttle events (100–200 ms), 512 KB–1 MB buffer, single URI open.
8. **SPD-06 & SPD-07:** Replace global `@Synchronized` with per-file locks in `ChunkEngine`; pool & reduce duplicate copy in `NearbyModule.saveReceivedFile`.
9. **SPD-09 & SPD-13:** Split monolithic `LocalShareContext`, suppress `lastSeen`-only `PEER_UPDATED`, throttle `updateForegroundProgress`, move `AsyncStorage.setItem` out of updater, reduce Desktop SSE full rebuilds.
- **Exit Gate:** 1 GB LAN transfer + 200-photo gallery browse benchmark on real phone ↔ PC; verify heap stays bounded and pings never time out.

### Phase 2 — Connection, Discovery & Offline-PC Reliability (2–3 days)
*Goal: fast reliable discovery, clean disconnects, no scan storms or stuck hotspots.*
1. **CON-01, CON-02, CON-06:** Split BLE advertise payload into `scanResponse` (≤31 B), guard `BLUETOOTH_CONNECT` `SecurityException`, reject on `onScanFailed`.
2. **CON-03, CON-04, CON-05:** Fix NSD `PeerLost` ID map, add `resolveService` generation/timeout/IPv4 filter, add `invalidate()` to NSD & BLE.
3. **CON-07:** Fix Mobile/Desktop subnet scan storms (parallel port probes, `clearTimeout` in `finally`, CIDR-aware Desktop scan, expanded VPN filter, fallback ports, prune stale Desktop peers).
4. **CON-08 & CON-14:** Add `NetInfo.addEventListener`, refresh Desktop `localIp`, add auto-reconnect backoff & in-flight guard, wire `pcBootstrap.handleLiveDisconnected()` on `disconnectLive()`, fix heartbeat lifecycle.
5. **CON-09 & CON-10:** Track/close server sockets on stop, bound `TransferClientModule` executor, add `AbortController` timeouts across `LocalShareNode`/`sendController`/`remoteFs`.
6. **CON-11, CON-12, CON-13:** Fix `LocalHotspot` hang/timeout/thread interrupt, `OfflinePcModule` `pendingStart` & GATT bounds/RPA, `wifi-join.js`/`offline-session.js` cancel race, journal cleanup, non-English `netsh` fallback, and `userDisconnected` reset.
7. **CON-15–21:** Align `/v1/live/connect`, `/v1/live/ping`, LocalSend `protocol`, IPv6 brackets, `startServer(0)` return port, and `NearbyController` generation ID.
- **Exit Gate:** Two-device test covering Wi-Fi switch, hotspot connect/disconnect (both sides), sleep/wake, and BLE/mDNS peer arrival & departure.

### Phase 3 — Critical Correctness, Data Integrity & UI Fixes (2–3 days)
*Goal: zero corrupt files, zero lost transfers, accurate progress/cancel/retry.*
1. **BUG-02 & BUG-03:** Exempt active `/v1/stream` sessions from 10-min pruner; scope `.localshare.part` by `sessionId`.
2. **BUG-04:** Harden Desktop `pullRemoteFile` (unique ID, `.part` + atomic rename, `Content-Length` check, `aborted`/`error` cleanup, `received_updated`).
3. **BUG-05 & BUG-06:** Fix `respondPinChallenge` / `rejectPinChallenge` lockout bypass; unify incoming approval event + populate `incomingSessions` + dismiss dialog on 30s timeout.
4. **BUG-07 & BUG-09:** Separate per-file vs session completion/fail events, key `activeCancelFlags` & `sessionMetricsMap` by `sessionId:fileId`, fix `_sendLocalSend` index matching + cancel + progress.
5. **BUG-08, BUG-10, BUG-11, BUG-13:** Require 64-char `sha256` & existing `.part` on commit; fix `Int`/`Long` overflows, negative `Content-Length`, header bounds, short-read truncation, `verified` fail-open default, and `StreamingSliceRequestBody` EOF handling.
6. **BUG-12, BUG-14–27, UI-01–06:** Add Android 15 `onTimeout()` + WakeLock renewal, fix clipboard SHA-256 & null crash, Range preview in `RemoteExplorerScreen`, `selectPeer(null)` crash, QR debounce, `TransfersScreen` keys, and clean `LEAN-01` dead artifacts.
- **Exit Gate:** Unit + integration tests added for every fixed bug (no mocks at integration boundary), including truncated-stream, >10 min simulation, duplicate-filename batch, and PIN lockout tests.

### Phase 4 — Security Hardening & Production Release (2–3 days)
*Goal: safe LAN exposure, encrypted transport, proper release signing.*
1. **SEC-04 & SEC-05:** Redact control token from `logs/main.log`; mint/save pairing tokens only after acceptance + deviceId/fingerprint match; drop port-less `ip:${ip}` key; protect state file (`0o600` / `safeStorage`).
2. **SEC-02 & SEC-03:** Enforce `nosniff`, `CSP: sandbox`, safe `Content-Disposition: attachment` on active types, header allowlist on proxies, navigation guards in `main.js`, and restrict `shell.openPath` on executables.
3. **SEC-06, SEC-07, SEC-08, SEC-09:** Sanitize/confine `downloadUrlToFile`, require per-session secret on `/v1/stream`/`/v1/chunk`/`/v1/file/commit`/`/v1/cancel`, drop wildcard CORS `*`, validate `ip`/`port` against LAN/known peers (SSRF), sanitize `Content-Disposition` (CRLF).
4. **SEC-01 & SEC-10:** Replace fake PEM with real self-signed X.509 cert in `EphemeralCertModule`, enable TLS (`SSLServerSocket`) + strict certificate pinning on all transfer clients, disable cleartext once wired, and configure real release signing + evaluate R8 (`minifyEnabled true`).
5. **SEC-11–13:** Harden `StorageModule` URI schemes/`file_paths.xml`, `OfflinePcModule` GATT hygiene, and `PinModule` range/shape.
- **Exit Gate:** All JS/Node/Gradle gates green + security regression tests (path traversal, CRLF, SSRF, CSP headers, pinning rejection, unauthenticated cancel) + fresh `.exe` & APK device smoke test.

---

## Verified Non-Issues (Double-Checked)
- `desktop/engine/offline-bootstrap.js` & `BootstrapCrypto.kt`: ECDH P-256 curve check, fixed-length transcript, HKDF-SHA256, and AES-256-GCM with `AAD = transcript` match and are sound.
- `desktop/engine/qr-svg.js`: Emits numeric SVG primitives only (no XSS).
- `desktop/preload.js`: `contextIsolation: true`, `nodeIntegration: false`, `webUtils.getPathForFile` enforced.
- `TransferForegroundService` & `FileProvider`: Both `android:exported="false"`; `android:allowBackup="false"`.
- `TransferServerModule.issueAccessToken`: Uses `SecureRandom` (24 bytes) and stores SHA-256 hashes; `constantTimeEquals` uses `MessageDigest.isEqual`.
- `transfer-gateway.js:883`: `onProgress` is already throttled to 150 ms server-side.
- Node `v20.20.2` verified: `req.on('close')` on GET streaming responses fires after `res.end()` (does not prematurely abort).

## Explicitly Not Audited / Skipped
- `src/screens/SettingsScreen.js`, `src/screens/PermissionsScreen.js`, `desktop/public/style.css`, `desktop/public/index.html` (lines 101–895), `desktop/engine/qr-svg.js` (lines 101–618), and live multi-device runtime profiling / APK & `.exe` rebuilds.

## Verification Log

- **2026-12-19 Baseline (pre-edit):**
  - `npm run type-check`: **exit 0**
  - `npm run lint`: **exit 0** (`--max-warnings=0`)
  - `npm test -- --runInBand`: **22/22 suites, 185/185 passed**
  - `npm run test:integration -- --runInBand`: **9/9 suites, 81/81 passed**
  - `android\gradlew.bat :app:testDebugUnitTest`: **BUILD SUCCESSFUL**
- **2026-12-19 Post-Batch 1 (Phase 1 Speed/OOM + Phase 2 Discovery/Connection + Critical Bug/Security Fixes):**
  - `npm run type-check`: **exit 0**
  - `npm run lint`: **exit 0** (`--max-warnings=0`)
  - `npm test -- --runInBand`: **22/22 suites, 185/185 passed**
  - `npm run test:integration -- --runInBand`: **9/9 suites, 81/81 passed**
  - `android\gradlew.bat :app:testDebugUnitTest`: **BUILD SUCCESSFUL** (Kotlin compiled cleanly + JUnit passed)
- **2026-12-19 Post-Batch 2 (Offline-PC, FGS, Approvals, Multi-File Send/Cancel, Desktop CSP/`shell.openPath`/SSRF):**
  - `npm run type-check`: **exit 0**
  - `npm run lint`: **exit 0** (`--max-warnings=0`)
  - `npm test -- --runInBand`: **22/22 suites, 185/185 passed**
  - `npm run test:integration -- --runInBand`: **9/9 suites, 81/81 passed**
  - `android\gradlew.bat :app:testDebugUnitTest`: **BUILD SUCCESSFUL** (Kotlin compiled cleanly + JUnit passed)
- **2026-12-19 Post-Batch 3 (ChunkEngine EOF, Active `fileId` Guard, Sockets, Symlink Canonical Check, Clipboard SHA-256, `IncomingSessionTimeout`, Desktop `SEC-05`/`SEC-08`/`BUG-24`):**
  - `npm run type-check`: **exit 0**
  - `npm run lint`: **exit 0** (`--max-warnings=0`)
  - `npm test -- --runInBand`: **22/22 suites, 185/185 passed**
  - `npm run test:integration -- --runInBand`: **9/9 suites, 81/81 passed**
  - `android\gradlew.bat :app:testDebugUnitTest`: **BUILD SUCCESSFUL** (Kotlin compiled cleanly + JUnit passed)
- **2026-12-19 Post-Batch 4 (copy buffer, RFC 9110 Range, `computeChunkCount` overflow, Storage IDs, `RemoteExplorerScreen` races, `TransfersScreen`/`DevicesScreen` UI):**
  - `npm run type-check`: **exit 0**
  - `npm run lint`: **exit 0** (`--max-warnings=0`)
  - `npm test -- --runInBand`: **22/22 suites, 185/185 passed**
  - `npm run test:integration -- --runInBand`: **9/9 suites, 81/81 passed**
  - `android\gradlew.bat :app:testDebugUnitTest`: **BUILD SUCCESSFUL** (Kotlin compiled cleanly + JUnit passed)
- **2026-12-19 Post-Batch 5 (`SEC-07` Per-Session Auth + CORS Removal & `SEC-01` Pinning/PEM Hardening):**
  - `npm run type-check`: **exit 0**
  - `npm run lint`: **exit 0** (`--max-warnings=0`)
  - `npm test -- --runInBand`: **22/22 suites, 185/185 passed**
  - `npm run test:integration -- --runInBand`: **9/9 suites, 81/81 passed**
  - `android\gradlew.bat :app:testDebugUnitTest`: **BUILD SUCCESSFUL** (Kotlin compiled cleanly + JUnit passed)
  - *Not run here:* Live 2-device hardware tests, APK/EXE rebuild (`build_release.ps1` / `build_pc.ps1`).
