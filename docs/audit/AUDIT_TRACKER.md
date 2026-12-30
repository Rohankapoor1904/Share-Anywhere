# LocalShare Audit & Optimization Tracker

**Created:** 2026-12-18  
**Last Updated:** 2026-12-18  
**Version:** 1.2.84  
**Status:** Implemented & verified across JS, Electron Desktop, and Android Kotlin unit/integration gates (physical device/emulator E2E remains device-dependent).

---

## Summary Board

| ID | Category | Title | Target | Status |
|---|---|---|---|---|
| F-01 | Must Fix | `/v1/chunk` on Android lacks session approval & `fileId` validation | `TransferServerModule.kt`, `TransferSecurityHelper.kt` | DONE |
| F-02 | Must Fix | Android `commitFile` overwrites existing files with same name | `ChunkEngine.kt`, `ChunkEngineTest.kt` | DONE |
| F-03 | Must Fix | Android `/v1/fs/*`, `/v1/clipboard`, `/v1/live/connect` lack auth & root confinement | `TransferServerModule.kt`, `TransferSecurityHelper.kt`, `receiveController.js` | DONE |
| F-04 | Must Fix | Android `readFixedBody()` / `readChunkedBody()` unbounded allocation | `TransferServerModule.kt`, `TransferSecurityHelper.kt` | DONE |
| F-05 | Must Fix | Desktop discards peer `accessToken` & omits token on outbound `/v1/` calls | `desktop/engine/desktop-node.js`, `desktop/public/app.js` | DONE |
| F-06 | Must Fix | Mobile Clipboard "Push Now" / "Send to PC" fails (`pushClipboard` missing) | `src/engine/LocalShareNode.js`, `src/engine/providers.js` | DONE |
| F-07 | Must Fix | Tapping video in Mobile Files grid opens it inside `<Image>` | `src/screens/RemoteExplorerScreen.js` | DONE |
| F-08 | Must Fix | Desktop search broken on Transfers, Received, and Nearby tabs | `desktop/public/app.js` | DONE |
| F-09 | Must Fix | Mobile "Retry" button on failed/cancelled transfers is a no-op | `src/engine/LocalShareNode.js`, `src/engine/sendController.js`, `src/components/TransferTile.js` | DONE |
| F-10 | Should Fix | Android server accept starvation, missing `/v1/cancel`, and missing session TTL | `TransferServerModule.kt` | DONE |
| F-11 | Should Fix | `ShareHubScreen` duplicates picked files to cache & lacks back button | `src/screens/ShareHubScreen.js`, `src/components/iconPaths.js` | DONE |
| F-12 | Should Fix | `StreamingSliceRequestBody` breaks on `skip() == 0`; `sendFileStream` skips pinning | `TransferClientModule.kt` | PARTIAL |
| F-13 | Should Fix | Settings persistence (`autoAcceptTrusted`, `autoAcceptAll`), `startDiscovery` honesty, BLE battery drain | `src/engine/providers.js`, `src/engine/LocalShareNode.js` | DONE |
| F-14 | Lean | Unused `nodejs-mobile-react-native` dependency bloats Android APKs | `package.json` | DONE |
| F-15 | Lean | Dead legacy screens (`ReceivedScreen`, `RadarScreen`) & hidden compatibility DOM | `src/navigation/AppNavigator.js`, `src/components/RadarView.js`, `desktop/public/index.html` | DONE |
| OPT-01 | Optimization | Desktop SSE `transfer_update` in-place DOM patching & bounded `transfers` list | `desktop/public/app.js`, `desktop/engine/desktop-node.js` | DONE |
| OPT-02 | Optimization | Mobile `LocalShareProvider` memoization & `RemoteExplorerScreen` `FlatList` tuning | `src/engine/providers.js`, `src/screens/RemoteExplorerScreen.js` | DONE |
| OPT-03 | Optimization | Desktop async clipboard/FS/log paths (stop blocking UI/event loop) | `desktop/engine/desktop-node.js`, `desktop/main.js` | PARTIAL |
| OPT-04 | Optimization | Smart subnet scanning (skip virtual adapters, reuse `httpAgent`, pause when idle/connected) | `desktop/engine/desktop-node.js`, `src/engine/LocalShareNode.js` | DONE |
| OPT-05 | Optimization | Android MediaStore/category cache & single-pass scan without redundant `File` stats | `TransferServerModule.kt` | DONE |
| OPT-06 | Optimization | Desktop keep-alive disconnect detection & concurrent batch downloads | `desktop/engine/desktop-node.js`, `desktop/public/app.js` | DONE |

---

## Detailed Findings & Implementation Log

### Must Fix

- [x] **F-01 — Unauthenticated `/v1/chunk` & `fileId` path traversal on Android**
  - **Implemented:** `TransferServerModule.kt` (`/v1/chunk` and `/v1/file/commit`) + `TransferSecurityHelper.validateChunkPlacement()` enforce `acceptedSessions.contains(sessionId)`, declared `fileObj` lookup, `safeIdPattern` + non-dot `fileId`, bounded `offset` in `0..existingBytes`, and `declaredSize` overflow check (`409`/`413`).
  - **Verified:** `TransferSecurityHelperTest.testChunkPlacementValidation` (Gradle JUnit PASS).

- [x] **F-02 — Android `commitFile` overwrites existing received files**
  - **Implemented:** `ChunkEngine.commitFile()` sanitizes the filename basename and uses `uniqueTargetFile()` (`stem (2).ext`, `stem (3).ext`) instead of deleting existing targets.
  - **Verified:** `ChunkEngineTest.testCommitFilePreservesExistingAndDeduplicatesName` (Gradle JUnit PASS).

- [x] **F-03 — Android `/v1/fs/*`, `/v1/clipboard`, `/v1/telemetry`, `/v1/live/connect` auth & path confinement**
  - **Implemented:** Created `TransferSecurityHelper.kt` (`resolveConfinedPath`, `isRootItself`, `extractToken`, `isTokenProtectedRoute`, `sha256Hex`, `constantTimeEquals`). Applied path confinement across `resolveFsPath`, `copyFsEntry`, `deleteFsEntry`, `serveThumbnail`, `/v1/fs/download`, and `/v1/fs/stream` (`403` on escape or root deletion). Enforced `x-localshare-token` / `Bearer` / `?token=` on protected routes, added approval gate on `/v1/live/connect` for unpaired peers (without cluttering `ReceiveController` transfer rows for `live-conn-*`), and persisted up to 20 SHA-256 hashed access tokens in `SharedPreferences`. Also added `peerAuthHeaders(peer)` to `LocalShareNode._pingConnectedPeer()`.
  - **Verified:** `TransferSecurityHelperTest` (Gradle JUnit PASS). End-to-end live Android HTTP socket test requires device/emulator run.

- [x] **F-04 — Android `readFixedBody()` / `readChunkedBody()` bounded body size**
  - **Implemented:** Enforced `TransferSecurityHelper.MAX_CONTROL_BODY_BYTES` (`4 MiB`) in `readFixedBody()` and `readChunkedBody()`, returning HTTP `413` on overflow.

- [x] **F-05 — Desktop `accessToken` persistence, forwarding, and proxies**
  - **Implemented:** `desktop/engine/desktop-node.js` persists per-peer tokens across `this.peerAccessTokens` & `this.state.peerAccessTokens`, forwards `x-localshare-token` on outbound peer requests and proxy routes, clears tokens on `401`/`403`, and exposes `GET /api/remote-fs/stream`. `desktop/public/app.js` routes Lightbox/stream URLs through `/api/remote-fs/stream` and manual clipboard sends through `POST /api/remote-clipboard/push`.
  - **Verified:** `desktopEngine.test.js` + `controlApi.integration.test.js` real HTTP proxy test (PASS).

- [x] **F-06 — Mobile Clipboard `pushClipboard` support**
  - **Implemented:** Added `LocalShareNode.pushClipboard(text)` (HTTP POST to `/v1/clipboard` with `peerAuthHeaders` + history tracking) and wired `pushClipboard` into `LocalShareProvider` value and fallback.
  - **Verified:** `node.test.js` real HTTP server test for `pushClipboard` (PASS).

- [x] **F-07 — Mobile Files grid video preview routing**
  - **Implemented:** Changed non-select thumbnail tap in `src/screens/RemoteExplorerScreen.js` from `setLightboxItem(item)` to `handlePreview(item)` so videos launch native stream playback while images open Lightbox.

- [x] **F-08 — Desktop search selectors on Transfers, Received, and Nearby tabs**
  - **Implemented:** Fixed `applyLocalSearchFilter()` in `desktop/public/app.js` to match `.op-transfer-row`, `#received-list .op-received-row`, and `.radar-blip`, invoke `applyLocalSearchFilter()` after `renderTransfersList()` / `loadReceivedFiles()`, and remove dead `live-banner-disconnect-btn`.

- [x] **F-09 — Mobile outgoing transfer retry**
  - **Implemented:** Recorded outgoing `{ peer, files }` in `SendController.recentOutgoing`, added `direction: 'send'` to `TRANSFER_FAILED`, implemented `SendController.retryTransfer(sessionId)` + `LocalShareNode.retryTransfer(sessionId)`, guarded promise rejection in `providers.js`, and hid Retry on incoming transfers in `TransferTile.js`.
  - **Verified:** `sendController.test.js` real HTTP retry & unknown-session rejection tests (PASS).

---

### Should Fix

- [x] **F-10 — Android dedicated accept thread, `/v1/cancel`, and 10-minute session TTL**
  - **Implemented:** Separated `LocalShare-Accept` thread from the 16-thread handler pool, added `POST /v1/cancel` cleaning session maps & `.localshare.part` files, and scheduled 60s background expiry pruning (`SESSION_TTL_MS = 10 min`).

- [x] **F-11 — `ShareHubScreen` direct URI streaming & back button**
  - **Implemented:** Removed `copyTo: 'cachesDirectory'` from `DocumentPicker.pick` (prefers `file.uri`), added `chevron-left` icon in `src/components/iconPaths.js`, and added a top back header in `src/screens/ShareHubScreen.js`.

- [~] **F-12 — `StreamingSliceRequestBody` skip drain & `sendFileStream` TLS pinning (PARTIAL)**
  - **Implemented:** Added bounded read-discard loop in `TransferClientModule.StreamingSliceRequestBody.writeTo` when `InputStream.skip()` returns `0`.
  - **Deferred:** `sendFileStream` TLS pinning deferred while peer transfers run over plaintext LAN HTTP (`useTls: false`).

- [x] **F-13 — Mobile pairing settings persistence, honest discovery state, and BLE contention removal**
  - **Implemented:** Persisted `pairing.settings` under `@localshare:pairing_settings` in `LocalShareNode`, emitted `PAIRING_SETTINGS_UPDATED`, synced `isDiscovering` in `providers.js` from `nodeInstance.isDiscovering()` & `ENGINE_STATE_CHANGED`, and removed duplicate `startBleAdvertising` / `startBleScanning` calls from `LocalShareNode`.
  - **Verified:** `node.test.js` pairing settings update test (PASS).

---

### Lean / Cleanup

- [x] **F-14 — Remove unused `nodejs-mobile-react-native` dependency**
  - **Implemented:** Removed `nodejs-mobile-react-native` from `package.json`; verified Android Gradle debug build + JUnit compilation succeeds with clean autolinking.

- [x] **F-15 — Remove dead legacy screens & hidden compatibility DOM**
  - **Implemented:** Moved `PeerBlip` and `getPositionForPeer` into `src/components/RadarView.js`, updated `src/screens/DevicesScreen.js`, removed `Radar` & `Received` routes from `src/navigation/AppNavigator.js`, deleted `src/screens/RadarScreen.js` and `src/screens/ReceivedScreen.js`, and removed the hidden legacy DOM block from `desktop/public/index.html`.

---

### Performance & Smoothness Optimizations

- [x] **OPT-01 — Desktop SSE in-place transfer DOM patching & 100-entry transfer cap**
  - **Implemented:** `desktop/engine/desktop-node.js` caps `this.transfers` at 100 entries (`recordTransfer`); `desktop/public/app.js` updates existing `.op-transfer-row` progress/speed/status DOM nodes in-place from `transfer_update` SSE events without full re-fetch.
  - **Verified:** `desktopEngine.test.js` `recordTransfer` cap test (PASS).

- [x] **OPT-02 — Mobile `LocalShareProvider` memoization & `RemoteExplorerScreen` tuning**
  - **Implemented:** Wrapped `LocalShareProvider` context value in `useMemo`; memoized `remoteClient` and `gridRowHeight` in `src/screens/RemoteExplorerScreen.js` and added `getItemLayout`, `initialNumToRender={18}`, `maxToRenderPerBatch={15}`, `windowSize={7}`, and `removeClippedSubviews` on the 3-column media `FlatList`.

- [~] **OPT-03 — Desktop async clipboard polling, received file scan, and logging (PARTIAL)**
  - **Implemented:** Converted `desktop/engine/desktop-node.js` clipboard monitor to async `execFile` (`windowsHide: true`, 3s timeout, overlap guard, hash pre-check), converted `GET /api/received` to async `listReceivedFilesAsync`, and converted `desktop/main.js` `writeLog()` to queued async `fs.appendFile`.
  - **Retained as-is:** `nodejs-assets/nodejs-project/fs-service.js` keeps its synchronous public function signatures to preserve existing gateway/unit contracts (`test/unit/fsService.test.js`).
  - **Verified:** `desktopEngine.test.js` `listReceivedFilesAsync` test (PASS).

- [x] **OPT-04 — Smart subnet scanning & HTTP agent reuse**
  - **Implemented:** `DesktopEngine.httpGetFast()` reuses `this.httpAgent`, `probeSubnet()` filters virtual/VPN interfaces, and `LocalShareNode` skips background/idle periodic `scanSubnet()` ticks when backgrounded or already live-connected.

- [x] **OPT-05 — Android MediaStore/category cache & fast cursor metadata path**
  - **Implemented:** Added 30s TTL cache for `queryCategoryCounts()` (invalidated on `FileReceived`, `/v1/fs/copy`, `/v1/fs/delete`) and read `SIZE` + `DATE_MODIFIED` directly from MediaStore cursors in `queryMediaStoreEntries` when valid instead of invoking redundant `File` stat syscalls per row.

- [x] **OPT-06 — Desktop keep-alive disconnect detection & concurrent batch downloads**
  - **Implemented:** `DesktopEngine` disconnects & emits `live_disconnected` after 3 consecutive failed keep-alive pings; `desktop/public/app.js` runs multi-file downloads via `runWithConcurrency(..., 3, ...)`.

---

## Verification Log
- **Baseline (2026-12-18):** `npm run type-check` (exit 0), `npm run lint` (exit 0), `npm test` (22/22, 179/179), `npm run test:integration -- --runInBand` (9/9, 80/80), `./gradlew :app:testDebugUnitTest` (5 suites, 17/17).
- **Post-Implementation (2026-12-18):**
  - `npm run type-check`: **exit 0**
  - `npm run lint`: **exit 0** (0 errors, 0 warnings)
  - `npm test -- --runInBand`: **22/22 suites passed, 185/185 tests passed**
  - `npm run test:integration -- --runInBand`: **9/9 suites passed, 81/81 tests passed**
  - `.\gradlew.bat :app:testDebugUnitTest` (in `android`): **BUILD SUCCESSFUL** (**6 suites / 21 tests passed, 0 failures, 0 skipped**)
  - *Not run here:* Live physical two-device / Android emulator HTTP & UI instrumentation runtime tests remain device-dependent.
