# LocalShare — Session Handoff (main integration)

**Last updated:** 2026-12-18
**Branch:** `main` (integrated on top of `origin/main` `fddf96b`)  
**Project:** Share-Anywhere / LocalShare `1.2.84`

> This is the canonical resume point. `origin/main` already contained newer offline-sharing,
> Nearby, remote-file, and desktop UI work. The audit fixes below were integrated on top of
> that branch instead of overwriting it.

---

## 1. Verified State

| Command | Result |
|---|---|
| `npm run type-check` | exit 0 |
| `npm run lint` | exit 0 |
| `npm test -- --runInBand` | 22 suites, **178/178 tests pass** |
| `npm run test:integration -- --runInBand` | 9 suites, **78/78 tests pass** (verified on Windows after `0.0.0.0` port-fallback test fix) |
| `.\gradlew.bat :app:testDebugUnitTest` (in `android`) | BUILD SUCCESSFUL (**17/17 unit tests pass** across 5 suites) |

No real Android device, emulator, or second Wi-Fi peer was available (`detox` is not installed).

---

## 2. Integrated Audit Fixes

1. **PIN security and race fixes** (`src/engine/pairing.js`, `src/engine/LocalShareNode.js`)
   - PIN generation now uses `NativeBridge.generatePin()` with a CSPRNG JS fallback; the
     previous `Math.random()` PIN generator was removed.
   - `PairingEngine.evaluate()` is serialized through an internal promise chain, so
     concurrent attempts cannot lose failed-attempt increments.
   - Challenge TTL, challenge count cap, tracked-device cap, global failure window, and
     persisted failed-attempt counters were added.
   - Correct PINs are reused only for the same device fingerprint.

2. **Native server startup and discovery** (`src/engine/LocalShareNode.js`)
   - Native server now tries `53318` and `53328`, then advertises the port the OS actually
     bound instead of a hard-coded port.
   - mDNS registration is skipped when the native transfer server failed to start, so the
     device no longer advertises a receiver that cannot accept files.
   - Display-name refreshes also respect the server-started gate.

3. **Native server resource bounds**
   (`android/.../transfer/TransferServerModule.kt`)
   - Replaced the unbounded cached thread pool with a fixed 8-thread pool.
   - Added a 120-second socket read timeout.
   - Added safe session-ID validation and a 64-active-session cap (`429 too_many_sessions`).

4. **Documentation reality sync**
   - `README.md`, `BRAIN.md`, `docs/README.md`, and
     `docs/architecture/overview.md` now state that transport is plaintext HTTP, BLE is
     not usable for transfers, Android has no LocalSend receive endpoints, and iOS receive
     is not implemented.
   - `docs/audit/change_log.md` records this integration.

---

## 3. Open P0 Work

### P0-1. BLE is still not a transfer discovery channel
- `BleDiscoveryModule.kt:73` advertises a 20-byte-truncated device ID.
- `BleDiscoveryModule.kt:154` reports the BLE MAC as `address`.
- `LocalShareNode._handlePeerSighting()` hides BLE-only peers without an IP/port.
- **Next:** implement MAC → routable-IP resolution, or remove BLE advertising/scanning and
  remove BLE claims from the UI/docs.

### P0-2. Transport is plaintext HTTP
- `TransferServerModule` serves HTTP; `sendController` never enables TLS.
- `EphemeralCertModule` returns a public-key PEM, not a valid X.509 certificate.
- `AndroidManifest.xml` requires cleartext traffic.
- **Next:** implement a real TLS server with pinned certificate/public-key fingerprint, or
  explicitly ship plaintext HTTP with a clear disclosure.

### P0-3. Android has no LocalSend receive
- `TransferServerModule.kt` implements only `/api/localsend/v2/info`.
- No `register`, `prepare-upload`, `upload`, or `cancel` handlers exist.
- **Next:** port the Node LocalSend receive endpoints to Kotlin, run the Node gateway on
  Android, or remove the Android LocalSend receive claim.

### P0-4. iOS receive is not implemented
- `NativeBridge` rejects `startServer` when `TransferServerModule` is absent.
- `NativeEvents` is a no-op outside Android.
- `app.json` still declares iOS local-network/BLE/camera configuration.
- **Next:** implement iOS native modules or declare Android/desktop only.

### P0-5. Desktop `/api/send` accepts arbitrary local paths — RESOLVED 2026-12-15
- **Decision:** native-dialog / dropped-file allowlist. No staging copy.
- `DesktopEngine` now keeps a bounded set of canonical paths registered by the native file
  dialog or by real `File` objects dropped/picked in the renderer.
- `/api/send` returns `403` before creating a transfer when any path is not in that set.
- `fs.realpathSync.native` is applied both when registering and when authorizing, so a
  symlink cannot be retargeted after approval.
- Evidence: `test/unit/desktopEngine.test.js` (allowlist + `ESENDPATH`) and
  `test/integration/desktopStream.integration.test.js` (real control-server `403` and
  byte-identical allowed send).

### P0-6. Receive sessions leak state — JS/Node RESOLVED 2026-12-15; Kotlin BLOCKED
- **Resolved in JS/Node:**
  - `ReceiveController` now stamps `receivedAt`/`lastActivityAt`, sweeps idle sessions every
    `min(60s, TTL)`, emits `TRANSFER_FAILED` with `Session expired`, and clears state on
    completion/failure. `LocalShareNode.stop()` calls `receiveController.dispose()`.
  - `TransferGateway` has `cancelSession()`/`pruneExpiredSessions()`. `/v1/cancel` validates
    the session id, removes metrics/digests, destroys active write streams, and deletes
    `.localshare.part` files.
  - `LocalSendGateway` has `cancelSession()`/`pruneExpiredSessions()`. It tracks active
    upload streams and destination paths, deletes partial files on abort/error/cancel, and
    `/api/localsend/v2/cancel` returns the removed file list.
  - `SendController.cancelTransfer()` now posts to the receiver's cancel endpoint and also
    notifies on send failure, so a cancelled transfer does not leave receiver state behind.
- **Still BLOCKED:** Kotlin `TransferServerModule` has no `/v1/cancel` and no expiry sweep.
  Implementing it requires the Android SDK/device to compile and verify; it must not be
  claimed as done from this Node-only environment.

### P0-7. Native commit memory and locking
- Chunk bodies are buffered in memory before being written.
- Commit hashing holds session/commit locks for the whole hash.
- **Next:** stream chunks to disk with a bounded buffer; hash outside the session lock.

### P0-8. Gateway startup and disk checks — RESOLVED 2026-12-15 (Node/desktop gateways)
- `TransferGateway` tries `53318`, `53328`, then `53338`; `LocalSendGateway` tries `53317`,
  `53327`, then `53337`. `EADDRINUSE`/`EACCES` advances to the next candidate; any other
  error rejects.
- LocalSend UDP discovery stays on the fixed discovery port (`53317` by default) while the
  announcement's `port` field carries the HTTP port actually bound.
- `fs-service.js` adds `getFreeDiskSpace()` and `hasDiskSpace()`. Both gateways reject a
  session with `507` when declared bytes plus a 64 MiB reserve exceed free space; LocalSend
  also caps active sessions at 64 with a `429` response.
- **Still BLOCKED:** Kotlin `TransferServerModule` disk-space admission and the iOS native
  path were not changed (no SDK/device here).

---

## 4. P1 / UX Backlog

1. **Permissions screen reachability** — verify the current `AppNavigator` still routes to
   `PermissionsScreen`; notification permission must be requested before the status
   notification is posted.
2. **Fire-and-forget sends** — provider-level `send()` failures should create a failed
   transfer tile, not only a log line.
3. **Discovery UI honesty** — do not set `isDiscovering=true` when permission/native start
   failed.
4. **Settings persistence** — auto-accept, chunk size, and low-power mode should survive
   restart.
5. **Received-file management** — add delete/export from app-private storage.
6. **Peer stale timeout** — current `kPeerStaleMs` is 60s; re-announce mDNS periodically.
7. **Corrupt partial recovery** — hash failure should offer “restart from 0”, not resume the
   same corrupt offset.
8. **Concurrent PIN prompts** — a single global `pendingSendPin` rejects parallel sends.
9. **Handshake retry** — 3 retries with 120s timeout can duplicate PIN prompts.
10. **Receive speed** — native emits `speed: 0.0`; JS shows session-average speed.
11. **LocalSend memory** — full-file read up to 32 MiB plus base64 expansion.
12. **Foreground service** — verify wakelock acquisition order and Android 12+ background
    start behavior.
13. **AppState** — background JS timers pause; incoming PIN/accept may time out.
14. **Desktop quit** — `before-quit` waits for engine stop without a timeout.
15. **Dead code/deps** — `TransferClientModule`, `nodejs-mobile-react-native`,
    `react-native-ble-plx`, `react-native-permissions`, `react-native-zeroconf`,
    `react-native-vision-camera` need an ownership decision.
16. **E2E/build** — `detox` is not installed; Gradle needs Java + Android SDK.

---

## 5. Key Files

| Concern | File |
|---|---|
| Engine facade / discovery | `src/engine/LocalShareNode.js` |
| Pairing / trust | `src/engine/pairing.js`, `src/engine/trustStore.js` |
| Send path | `src/engine/sendController.js` |
| Receive path | `src/engine/receiveController.js` |
| Native bridge | `src/native/NativeBridge.js`, `src/native/NativeEvents.js` |
| Android server | `android/.../transfer/TransferServerModule.kt` |
| Android chunking | `android/.../transfer/ChunkEngine.kt` |
| Android discovery | `android/.../discovery/NsdDiscoveryModule.kt`, `BleDiscoveryModule.kt` |
| Node gateways | `nodejs-assets/nodejs-project/transfer-gateway.js`, `localsend-gateway.js` |
| Desktop engine | `desktop/engine/desktop-node.js` |
| Desktop control UI | `desktop/main.js`, `desktop/preload.js`, `desktop/public/app.js` |
| Audit log | `docs/audit/change_log.md` |
| Project memory | `BRAIN.md` |

---

## 6. Continue Safely

1. Read `BRAIN.md`, this file, and the latest `docs/audit/change_log.md` entry.
2. Run all four verification commands above.
3. Pick **one** P0 workstream.
4. Keep the Anti-Fake Contract: real sockets/files/crypto, no mocks in integration tests,
   no swallowed errors, no placeholder code, `.js`/`.jsx` only, Kotlin for Android native.
5. Update `docs/audit/change_log.md` and `BRAIN.md` in the same turn.
6. Do not claim Kotlin/Gradle or E2E success until the SDK and `detox` are available.

### Decisions needed before coding

1. BLE: implement MAC → IP resolution or remove BLE?
2. TLS: implement real TLS or explicitly ship plaintext HTTP with disclosure?
3. Android LocalSend: implement receive or remove the claim?
4. iOS: implement native receive or declare unsupported?
5. ~~Desktop files: native-dialog allowlist or staging directory?~~ **Resolved:** native-dialog/dropped-file allowlist (P0-5).
