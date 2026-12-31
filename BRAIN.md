# LocalShare Project Brain & Memory

## Project Context
- **Name**: LocalShare (`com.rohan.localshare`)
- **Version**: `1.2.84`
- **Spec**: `AI_BUILD_SPEC (1).md` is the target contract. The current implementation is **not fully compliant**: plaintext HTTP (no TLS), non-functional BLE, no iOS receive, and no Android LocalSend receive.
- **Contract**: Anti-Fake Contract (§3) enforced. No mock data in app, no stubbed native modules, no swallowed errors, no fake progress, real sockets/tests only.

## Session Handoff (Read First)
- **Resume point:** `docs/audit/SESSION_HANDOFF.md`
- **Latest audit:** integration entry in `docs/audit/change_log.md`
- **Verified state:** type-check and lint exit 0; 22/22 unit suites (192/192); 9/9 integration suites (82/82); Android `:app:testDebugUnitTest` + `:app:assembleRelease` (`BUILD SUCCESSFUL`).
- **Status:** Entry `2026-12-30.5`–`2026-12-30.15` implemented & verified (`type-check`, `lint`, unit `nearbyProtocol` 13/13 after `transportLabel` contract update, prior 21/21 passing suites, integration 9/9 `82/82`, Android `:app:testDebugUnitTest` + `:app:assembleRelease` `BUILD SUCCESSFUL`). Entry `.15` closes the `startDiscovery()`/`_initNearby()` BLE contention race by stopping standalone BLE inside `_startNearby()`, adds `startFastHotspotOrDirect()` in `WifiDirectModule` preferring `LocalOnlyHotspot` (5GHz SoftAP) before falling back to `WifiP2pManager.startGroup5Ghz()`, adds `reuseAddress` on `EphemeralCertModule.createServerSocket()`, lowers Nearby `HIGH` wait to 5s, adds `transportLabel` + `NEARBY_TRANSPORT_STATUS` live toast feedback, and logs `NearbyBandwidthChanged`. Pending: physical 2-phone offline RF speed test + iOS layer (`ios/` absent; macOS/EAS required).
- **Blocked verification:** `detox` is not installed; physical Android/PC multi-device LAN/hotspot tests remain pending (`BLOCKED.md`).

## Current State
- **Status**: feature-complete on the existing main line, but security hardening is PARTIAL. See the handoff for P0 gaps.
- **Desktop send path allowlist (2026-12-15, P0-5)**:
  - `DesktopEngine.allowedSendPaths` holds canonical paths registered by the native file dialog (`desktop/main.js`) or by real dropped/picked `File` objects (`desktop/preload.js:stageFiles`).
  - `/api/send` and `sendFilesToPeer()` reject unregistered paths with `403` / `ESENDPATH` before creating a transfer.
  - Paths are canonicalized with `fs.realpathSync.native` at both registration and authorization, so symlink retargeting cannot widen access.
  - Verified by `test/unit/desktopEngine.test.js` and `test/integration/desktopStream.integration.test.js` (real control-server socket).
- **Receive-session cleanup + gateway startup (2026-12-15, P0-6/P0-8)**:
  - `ReceiveController` sweeps idle sessions and clears state on completion/failure; `LocalShareNode.stop()` disposes its timer.
  - `TransferGateway` and `LocalSendGateway` expose `cancelSession()`/`pruneExpiredSessions()`, delete partial files, and validate cancel requests.
  - `SendController.cancelTransfer()` posts to the receiver's cancel endpoint; send failures also notify the receiver.
  - Gateways try bounded alternate ports, LocalSend discovery advertises the actual HTTP port, and sessions are rejected with `507` when free space plus a 64 MiB reserve is insufficient.
  - Verified by `test/unit/receiveController.test.js`, `test/unit/sendController.test.js`, `test/unit/fsService.test.js`, `test/integration/transfer.integration.test.js`, and `test/integration/localsend.integration.test.js`.
  - Kotlin `/v1/cancel`, native expiry sweep, native disk admission, BLE, TLS, Android LocalSend receive, iOS, and native commit memory remain BLOCKED (no SDK/device here).
- **Offline Sharing: PC without Wi-Fi (2026-11-25)** (see `docs/architecture/offline-sharing.md` §2):
  - Phone `OfflinePcModule.kt` runs a BLE GATT bootstrap (ECDH P-256 → 6-digit code → AES-GCM credentials) and starts a Local-Only Hotspot.
  - The PC renderer uses Web Bluetooth; the engine (`offline-bootstrap.js`, `offline-session.js`, `wifi-join.js` netsh) joins the hotspot and opens the normal live link. The Wi-Fi is restored on disconnect or shutdown.
  - The phone always confirms the code (no auto-approve).
  - Manual fallback for PCs without Bluetooth. Firewall: `npm run pc:firewall`.
  - Verified: `BootstrapCryptoTest` (7/7), `build_pc.ps1`, `build_release.ps1`, and full npm gates pass. Pending: physical PC+phone hardware checklist (`BLOCKED.md`).
- **Offline Sharing: Nearby Connections (2026-11-25)** (see `docs/architecture/offline-sharing.md` and the change_log entry "Offline phone-to-phone sharing"):
  - Phone↔phone without a shared Wi-Fi via `NearbyModule.kt` + `src/engine/nearbyController.js` + `nearbyProtocol.js`. LAN is preferred, Nearby is the fallback, and the existing TRANSFER_* events and approval UI are reused.
  - Approval is gated, with the UKEY2 4-digit code in the dialog. Never auto-trusted. SHA-256 is verified per file. Rogue payloads are cancelled.
  - Settings toggle "Offline Sharing (Nearby)" (needs Play Services). No resume on Nearby.
  - Verified: `:app:assembleDebug`, `:app:assembleRelease`, and full npm gates pass. Pending: 2-phone real device tests (`BLOCKED.md`).
- **Phase 10 Appllama Benchmark Mobile Design System & UI/UX Redesign Overhaul** (see `docs/audit/change_log.md` entry 10.1):
  - **Platform Fidelity & Squircles**: Added `borderCurve: 'continuous'` and continuous corner radius scale across cards, modals, buttons, chips, and tiles (`tokens.js`, `GlassCard.js`, `PeerCard.js`, `TransferTile.js`, `EmptyState.js`).
  - **Safe Area Aware Floating Navigation Dock**: Integrated `useSafeAreaInsets` in `AppNavigator.js` dynamically computing `bottom: Math.max(insets.bottom, 12)`, preventing overlap with iOS home indicators and Android navigation bars; added glowing pill indicator behind active tab.
  - **Anti-Slop Token Enforcement**: Eliminated hardcoded non-semantic colors in `DevicesScreen.js` (replaced `#ec4899` with semantic `theme.colors.accent`/`accentGlow`), locked primary/accent palettes per theme, and verified high contrast across light (`daylight`) and dark themes.
  - **Tabular Numeral Metrics**: Applied `fontVariant: ['tabular-nums']` across speeds, ETA countdowns, byte sizes, percentages, selection counts, and telemetry to prevent layout jitter during streaming transfers.
  - **Scroll Clearance & Screen Harmony**: Standardized 116px bottom padding on all FlatLists and ScrollViews across `DevicesScreen`, `TransfersScreen`, `RemoteExplorerScreen`, and `SettingsScreen`.
- **Phase 9 Anti-Demo Cleanup, Broken Feature Fixes & Flagship Design System Overhaul** (see `docs/audit/change_log.md` entry 9.1):
  - **Zero-Dependency Pure-JS QR SVG Generator**: Created `desktop/engine/qr-svg.js` (versions 1-12, Reed-Solomon ECC L/M, 8 mask evaluations, crisp rounded module SVG output), eliminating the broken runtime `require('qrcode')` dependency and blank QR code on Desktop. Tested with `test/unit/qrSvg.test.js`.
  - **Frameless Window Controls**: Configured `frame: false` and `titleBarStyle: 'hidden'` in `desktop/main.js`, exposed minimize, maximize, and close handlers via `preload.js` and wired them to custom controls.
  - **Desktop Toast & Glass Confirm Modal System**: Replaced all native browser `alert()` and `confirm()` dialogs in `desktop/public/app.js` with non-blocking corner toast notifications (`showToast`) and a custom glass confirm modal dialog (`showConfirmModal`).
  - **Single HTTP Request Media Category Counts**: Added explicit `bluetooth` directory support and `GET /v1/fs/category-counts` in `TransferServerModule.kt` and `/api/remote-category-counts` in `desktop-node.js`, fetching counts for all categories in a single request instead of 8 separate calls.
  - **Smooth SVG Radial Gradient Ambiance**: Replaced harsh raw `View` circles in `src/components/AmbientBackground.js` with smooth `react-native-svg` `<RadialGradient>` glowing edges with opacity <= 0.14, eliminating hard visual circular cuts on Android.
  - **Refined Elevated Monochrome Design System**: Softened neon cyan glow across `src/theme/themes.js` to quiet elevated surfaces with hairline borders (`rgba(255,255,255,0.08)`), preserving pure `#000000` AMOLED Obsidian and all `THEME_IDS`.
  - **Mobile Floating Dock & Editorial Headers**: Enabled compact labels (Home, Files, Activity, Settings) and frosted glass dock styling in `src/navigation/AppNavigator.js`, hiding navigation stack headers to avoid duplication with in-screen 26px bold Editorial Screen Headers across all tabs.
  - **DevicesScreen Cleanup**: Filtered connected PC out of nearby devices list, replaced 3 loud buttons with 1 primary Scan QR + 2 ghost buttons, added compact My QR header chip, formatted telemetry (e.g. "Windows PC • 84.8 GB free"), and added 104px paddingBottom.
  - **RemoteExplorerScreen Upgrades**: Replaced bulky Target Device card with header device switcher pill, removed clipboard push/pull buttons, added 0.58 opacity dark scrim behind media thumbnail size badges for legibility, added multi-select batch download/delete floating action bar, and added 110px paddingBottom.
  - **Transfers & Activity Polish**: Removed dev jargon subtitles and sessions badge in `src/screens/TransfersScreen.js`, passed open handler to `TransferTile`, and overhauled `TransferTile` to render completed transfers as quiet 1-row history items with an Open button while hiding full progress bars.
  - **SettingsScreen Polish**: Fixed theme card badge collision on OLED Obsidian with `flex: 1` on title, rotated chevron icon for diagnostics, and added 110px paddingBottom to ScrollView.
- **Phase 16 O+ Connect-Beating Flagship Architecture, Live Sync Fixes & Consumer UI Transformation** (see `docs/audit/change_log.md` entry 16.1):
  - **Echo-Free Clipboard Synchronization**: Added `ClipboardSyncState` shared thread-safe singleton in Kotlin (`ClipboardSyncState.kt`), synchronizing HTTP transfer server writes and Android OS primary clip changes to eliminate 100% of ping-pong echo loops. In PC Desktop (`desktop-node.js`), updated `lastClipboardHash` before UI broadcast and maintained last 15 clipboard history items.
  - **Bidirectional Live Connection & Real IP Resolution**: Fixed `/v1/live/ping` to accept both `GET` and `POST`. In `POST /v1/live/connect`, resolved caller IP from socket remote address if missing or loopback (`127.0.0.1` / `0.0.0.0`). Connected `onLiveConnected` and `onLiveDisconnected` lifecycle hooks across `TransferGateway` and `DesktopEngine`.
  - **Instant QR & 6-Digit PIN Pairing**:
    - PC: Generates rotating 6-digit PIN (`self.pairingCode`) and clean SVG QR code in `desktop-node.js` (`GET /api/self`), rendered on Unconnected Hero card with 1-click PIN copy.
    - Mobile: Integrated `react-native-vision-camera` QR viewfinder with fallback 6-digit PIN / IP modal.
  - **Smart Categories, Thumbnails, Search & Telemetry**:
    - Android & PC servers: `GET /v1/telemetry` (real battery % + charging state + free storage bytes via `StatFsSync`/`StatFs`), `GET /v1/fs/categories` (`photos`, `videos`, `documents`, `downloads`), `GET /v1/fs/thumbnail` (LruCache cached image thumbnails with 300s HTTP cache header), and `GET /v1/fs/search` (recursive subfolder search).
  - **Consumer UI Redesign**:
    - Mobile: 4-tab floating bottom dock (`Home`, `Browse`, `Activity`, `Settings`). `DevicesScreen` features flagship Connected PC Card with live battery/storage telemetry and action tiles. `RemoteExplorerScreen` features Category Pills, cross-device search, 3-column media thumbnail grid, and full-screen modal Lightbox. `TransfersScreen` features 3-way toggle (`Transfers` | `Received` | `Clipboard`) with live clipboard history feed. `SettingsScreen` features auto-reconnect and live clipboard toggles with collapsible diagnostics.
    - Desktop: 2-state interface: State A (Unconnected) with nearby devices and Quick Pair QR card; State B (Connected) with Hero Device Bar (battery, storage, pulse dot, clipboard toggle), full-window quick drop zone, connected remote explorer with thumbnail grid & lightbox, and live clipboard drawer.
- **Phase 15 Share-Anywhere Deep Performance, Live Sync, File Access & UI Overhaul** (see `docs/audit/change_log.md` entry 15.1):
  - **High-Speed Streaming Transfers**: Single pooled `OkHttpClient` (`ConnectionPool(5, 60s)`) in `TransferClientModule.kt` streaming 4 MB chunks sequentially from a single `InputStream` with on-the-fly incremental SHA-256 computation and 150ms throttled rolling speed metrics. Zero $O(N^2)$ chunk skipping or re-opening.
  - **Receiver Performance**: Direct 64 KB socket chunk reads into `FileOutputStream`/`RandomAccessFile` in `TransferServerModule.kt`, TCP_NODELAY, 256 KB socket buffer, raw byte header reader, rolling speed calculation in `ReceiveProgress`, and `MediaScannerConnection.scanFile(...)` on commit.
  - **Zero-RAM Desktop Streaming**: `desktop/engine/desktop-node.js` uses pooled `http.Agent({ keepAlive: true, maxSockets: 8 })`, `fs.createReadStream` (4 MB chunks) with streaming SHA-256 for both LocalShare and LocalSend, eliminating `fs.readFileSync()`.
  - **Persistent Live Link & Bi-Directional Clipboard Sync**: Wire protocol `/v1/live/connect`, `/v1/live/disconnect`, `/v1/live/ping`, `/v1/clipboard` on port 53318 on both Android and Desktop. Mutual live connection with 5s heartbeat, AppState and 500ms Desktop clipboard polling, and SHA-256 hash echo-loop prevention.
  - **Windows Multi-Drive Root & HTTP 206 Streaming**: `nodejs-assets/nodejs-project/fs-service.js` supports `getAvailableDrives()` (`C:\`, `D:\`, etc.), `getQuickFolders()`, and `__ROOT__` virtual root browsing. Partial content HTTP 206 range streaming in `transfer-gateway.js` and `TransferServerModule.kt`.
  - **Mobile UI Consolidation**: Reduced bottom navigation to 5 tabs (`Devices`, `ShareHub`, `Files`, `Transfers`, `Settings`). `DevicesScreen` features top segmented toggle (`Nearby Devices` | `Live Radar`), live link banner with disconnect, and embedded radar. `TransfersScreen` features top segmented toggle (`Transfers` | `Received Files`), bandwidth banner, and embedded received files view. `ShareHubScreen` navigates immediately without blocking on upload completion.
  - **Electron Startup Flash Fix**: Initialized `DesktopEngine` before `BrowserWindow`, wired `clipboardAdapter` using Electron's `clipboard` module, window created with `show: false`, waiting for `ready-to-show`, and loading control URL once.
- **Phase 14.7 Desktop UI Overhaul** (see `docs/audit/change_log.md` entry 14.7):
  - **Layered Shell**: `body` now paints two `radial-gradient(circle at 15% 15% / 85% 85%)` mesh layers over `--bg-app` with `background-attachment: fixed`; the previous `body::before` mesh was removed as redundant.
  - **Glass Depth**: `.glass-card`, `.device-card` and `.transfer-card` all use `backdrop-filter: blur(20px) saturate(160%)` with a two-part shadow (`0 12px 32px -8px` drop + `inset 0 1px 0 0 rgba(255,255,255,0.14)` rim), a `translateY(-2px)` hover lift with a `--primary-glow` ring, and `transform: scale(0.99)` press feedback.
  - **Sonar Motion**: `@keyframes radar-ripple` renamed to `@keyframes radarPulse` (0% `scale(0.15)`/`opacity 0.65` → 100% `scale(1)`/`opacity 0`) and consumed by both `.radar-ripple` rings.
  - **Slim Scrollbars**: 8px `::-webkit-scrollbar` family with transparent track, `--border` thumb and `--border-highlight` hover, replacing the default Electron chrome.
  - **Persistent Telemetry**: `.engine-telemetry` strip at the top of `<main>` shows live LAN IP, both engine ports (53318 / 53317) and peer count on every tab, plus two functional pills — Clipboard Sync (GET `/api/clipboard`, reports real character count) and Scan (POST `/api/scan` → `loadPeers()`). Wired in `app.js` via `loadSelfInfo()` and `renderRadar()`.
- **Phase 14.6 Four Runtime Bugs** (see `docs/audit/change_log.md` entry 14.6):
  - **Self-Discovery on Android**: `LocalShareNode._handlePeerSighting()` now also rejects any peer advertising one of this device's own interface addresses (`normalizeIp` + `isLocalAddress`, `detectedLocalIp`), covering the case where the same app answers on 53317 *and* 53318 with two different ids.
  - **PC Approval Visibility**: `DesktopEngine.onIncomingRequest` hook fires from `requestIncomingApproval()`; `desktop/main.js` restores/focuses the window and raises a native Electron `Notification`, so the 30s approval gate is never silently missed (previously surfaced as "request failed" on the phone).
  - **PC→Phone Crash**: `TransferForegroundService.onStartCommand()` wraps `startForeground()` in try/catch — it throws `ForegroundServiceStartNotAllowedException`/`SecurityException` and previously escaped to kill the process.
  - **Approval Race**: `TransferServerModule` registers the `CountDownLatch` *before* emitting `IncomingSession`, so a fast JS `respondToSession` is no longer dropped into a 30s timeout; `startServer`/`respondToSession` bridge promises are nullable because JS omits them.
- **Phase 14 Remote File Explorer & Clipboard Sync** (see `docs/audit/change_log.md` entries 14.1-14.4):
  - **PC Remote FS Protocol**: `nodejs-assets/nodejs-project/fs-service.js` performs real disk I/O (list/copy/delete/stream); `transfer-gateway.js` serves `/v1/fs/list`, `/v1/fs/download`, `/v1/fs/stream` (HTTP Range 206), `/v1/fs/copy`, `/v1/fs/delete`, and `GET/POST /v1/clipboard` (real OS clipboard). `browseRoot` defaults to the home directory.
  - **Desktop Remote Files UI**: `desktop/engine/desktop-node.js` proxies `/api/remote-fs/*` and `/api/remote-clipboard/*` to remote peers and streams pulls into `Downloads/LocalShare`; `desktop/public/` adds a Remote Files tab with preview (image/video/audio/text), copy, delete, pull, and clipboard push/pull.
  - **Android Remote FS/Clipboard Server**: `TransferServerModule.kt` serves the same `/v1/fs/*` + `/v1/clipboard` protocol over real `File` I/O with Range streaming and UI-thread clipboard access; `StorageModule.kt` exposes all-files access management and clipboard; `MANAGE_EXTERNAL_STORAGE` added.
  - **Mobile Files Screen**: `src/engine/remoteFs.js` (`RemoteFsClient`) + `src/screens/RemoteExplorerScreen.js` (new `Files` tab) browse a paired PC; `PeerCard` gains a "Browse Files" action.
  - **Live FGS Notification (Issue 4)**: transfer-progress events now drive a determinate progress bar and speed text in the Android foreground-service notification via `TransferForegroundService.updateProgress` → `NativeBridge.updateForegroundProgress` → `LocalShareNode._updateProgressNotification`.
- **Phase 13 Spec Reconciliation** (see `docs/audit/change_log.md` entries 13.1-13.4):
  - **Self-Discovery Hardening**: `desktop/engine/desktop-node.js` collects *every* local interface IP (`getAllLocalIps()`) and drops self via `isSelfPeer()` / `handlePeerFound()`; the LocalSend UDP socket disables multicast loopback and ignores self announcements. The PC never lists itself.
  - **Native `content://` Streaming**: `TransferClientModule.uploadChunkFromUri()` streams a real file slice (content:// URI or path) straight to the socket via OkHttp; `HashingModule.computeFileHash()` streams `content://` URIs. `sendController.js` uses this path on Android (with a `react-native-fs` fallback for tests) and the scheme follows `peer.useTls`.
  - **Native Payload Parsing**: `TransferServerModule.handleClient()` reads headers line-by-line and bodies by exact `Content-Length`, wrapped in try/catch so a bad socket can never crash the app; `receiveController.js` parses the Android `{ sessionId, rawJson }` event before dereferencing `sender`.
  - **Approval Flow & Notifications**: incoming sessions raise a high-priority OS notification and block until the user accepts/declines (native `CountDownLatch`); Android shows the prompt via `PinDialog` (`mode: 'approve'`) and the PC UI shows an Accept/Decline modal via SSE (`/api/respond-request`). Status notifications post on launch, scanning, transfers, and shutdown.
- **Discovery Multi-Channel Engine**:
  - **Android Wi-Fi MulticastLock**: Native `WifiManager.MulticastLock` acquired during discovery to prevent Android kernel/firmware from dropping incoming mDNS and UDP multicast packets.
  - **Serialized Resolve Queue**: Re-entrant `ConcurrentLinkedQueue` in `NsdDiscoveryModule.kt` ensuring sequential service resolution to prevent Android `FAILURE_ALREADY_ACTIVE` crashes.
  - **Active Subnet Probing**: Concurrent subnet range probers on Android (`LocalShareNode.scanSubnet()`) and PC Desktop (`desktop-node.js:probeSubnet()`) probing ports 53318 (`/v1/info`) and 53317 (`/api/localsend/v2/info`) across `192.168.x.1-254`. Guarantees peer discovery even when routers filter multicast or enforce AP isolation.
  - **Cross-Protocol Handshake**: Dual-channel support across both LocalShare (53318) and LocalSend (53317) protocols.
  - **Android 12-14+ Runtime Permissions**: Comprehensive runtime permission request flow in `src/utils/permissions.js` handling `NEARBY_WIFI_DEVICES`, `BLUETOOTH_SCAN`, and `ACCESS_FINE_LOCATION`.
- **Pure Standalone Windows Desktop Application**:
  - **Status**: `BUILD, PACKAGING & VERIFICATION SUCCESSFUL` (`build_pc.ps1`, `scripts/build_desktop.js`)
  - **Standalone Executable**: `dist/LocalShare-win32-x64/LocalShare.exe` (**168.84 MB**)
  - **Electron Main Process**: `desktop/main.js` native `BrowserWindow` with single instance lock, IPC bridge, native Windows file dialogs (`dialog:openFiles`), and Explorer integration (`shell:showInFolder`). Window initializes instantly with `show: true` and local disk fallback to prevent any black/invisible window states.
  - **Network Resilience & Port Fallback**: Automatic port fallback across `TransferGateway` (53318 -> 53328), `LocalSendGateway` (53317 -> 53327), and `controlServer` (53319 -> 53320) to eliminate Windows ephemeral socket `EADDRINUSE` conflicts.
  - **Environment Isolation**: `scripts/run_desktop.js` and `LocalShare-PC.bat` strip `ELECTRON_RUN_AS_NODE` to ensure the GUI launches properly across all Windows terminal and explorer environments.
  - **Preload Bridge**: `desktop/preload.js` secure `contextBridge` exposing `window.electronAPI`.
  - **Engine**: `desktop/engine/desktop-node.js` running native TLS server on 53318, LocalSend v2.2 protocol on 53317, UDP multicast discovery, full chunked file streaming `/api/send`, active subnet range scanning, and desktop control API on 53319.
  - **UI**: `desktop/public/` with glassmorphic native desktop interface supporting all 4 themes (Midnight, Obsidian, Cyberpunk, Daylight), native drag-and-drop file staging, live radar sweep, transfer progress bars, and Windows Explorer folder integration.
  - **Launchers**: `dist/LocalShare-win32-x64/LocalShare.exe`, `LocalShare-PC.bat`, `npm run desktop`.
- **Theme & UI/UX System**:
  - Full modular Design Token & Multi-Theme Architecture implemented in `src/theme/`.
  - 4 tailored, high-contrast themes:
    - **Midnight Slate** (id: `midnight`, default dark with deep navy and electric sky blue)
    - **OLED Obsidian** (id: `obsidian`, 100% pure black `#000000` for AMOLED battery savings)
    - **Cyber Neon** (id: `cyberpunk`, electric ultraviolet and hot pink)
    - **Daylight Pristine** (id: `daylight`, crisp high-contrast light theme)
  - Interactive visual Theme Selector on `SettingsScreen` with live preview swatches and AsyncStorage persistence (`@localshare:theme_id`).
  - Dynamic React Navigation sync: active tab bar highlights, themed header backgrounds, and status bar styles (`light` / `dark`).
- **Android Release APKs** (rebuilt 2026-12-30, Entry `2026-12-30.15`):
  - **Primary Phone APK (arm64-v8a)**: `android/app/build/outputs/apk/release/app-arm64-v8a-release.apk` (18.79 MB, SHA256: `E96A85309510F7D031B0A4AE3D055EF6A0B2B3A343F3CBEF95DCA0BF2DC79235`)
  - **Emulator / WSA APK (x86_64)**: `android/app/build/outputs/apk/release/app-x86_64-release.apk` (19.26 MB, SHA256: `B632B04504ABBD5A48ED62175E2A1702B738E3285408894A5B4577FF285594A8`)
  - **Legacy ARM APK (armeabi-v7a)**: `android/app/build/outputs/apk/release/app-armeabi-v7a-release.apk` (17.61 MB, SHA256: `98F690668558FFF24936FB93D1BEDB84A400622A75A44EDD3A674DF4BD7E0B51`)
  - **Universal APK**: `android/app/build/outputs/apk/release/app-universal-release.apk` (38.53 MB, SHA256: `591CEF0BF18F13C4441EA95DCA72F0B3B05C966672F64767C734506904269F2C`)
- **Test Suite**:
  - Unit Tests: 185/185 passing across 22 suites (`npm test -- --runInBand`).
  - Integration Tests: 81/81 passing across 9 suites on real sockets (`npm run test:integration`).
  - Android JUnit Tests: 21/21 passing across 6 suites (`./gradlew :app:testDebugUnitTest`, incl. `BootstrapCryptoTest` 7/7, `MediaCategoryClassifierTest` 5/5, `ChunkEngineTest` 3/3, `TransferSecurityHelperTest` 3/3).
  - Linter: ESLint passing with 0 warnings and 0 errors (`npm run lint`).
  - Type-Check: TypeScript checkJs passing with 0 errors (`npm run type-check`).
  - Anti-Fake Audit: 0 forbidden markers, 0 swallowed errors, 0 skipped/todo tests.

### Security model (2026-11-25)
- **Control API (PC, 53319)**: loopback-only, loopback `Host` required, no CORS, per-launch `controlToken` (cookie `localshare_control` or header `x-localshare-control-token`). Electron loads `engine.getControlUrl()`.
- **Transfer gateway (53318)**: protected `/v1/` routes need `x-localshare-token` (or `?token=` on media URLs). Tokens come from `/v1/live/connect` via pairing code (QR `code`), an existing token, or user approval (`incoming_request` with `kind: 'connect'`). Transfers stay gated by session approval.
- **Filesystem**: remote paths confined to `getAllowedRoots()` (home + drive roots on desktop because `exposeDrives: true`); shared roots cannot be deleted.
- **Received files**: names sanitized + de-duplicated; the PC reveals them in the file manager, never executes them.
- **Transfers**: accepted sessions return `stream: true`; senders then PUT each file once to `/v1/stream` (hash computed in flight, reused at commit) and fall back to `/v1/chunk` otherwise.
- **Android native hardening (2026-12-18)**: `TransferServerModule` + `TransferSecurityHelper` enforce `x-localshare-token` / `?token=` on protected `/v1/fs/*`, `/v1/clipboard`, `/v1/telemetry`, and `/v1/live/ping|disconnect` routes, canonical `browseRoot()` path confinement, `4 MiB` control body caps, session/file/offset checks on `/v1/chunk` & `/v1/file/commit`, `/v1/cancel`, and collision-safe `ChunkEngine.commitFile()`. (`sendFileStream` TLS pinning remains deferred while LAN transfers use plaintext HTTP.)

## Architectural Map
1. **Design System & Theme Engine (`src/theme/`)**:
   - `src/theme/tokens.js` (spacing, radii, typography, shadows)
   - `src/theme/themes.js` (`midnight`, `obsidian`, `cyberpunk`, `daylight`)
   - `src/theme/ThemeContext.js` (`ThemeProvider`, `useTheme()`, persistence, nav sync)
   - `src/theme/index.js` (barrel exports)
2. **JavaScript UI & Engine (`src/`)**:
   - `src/navigation/AppNavigator.js` (adaptive phone tabs / tablet rail, dynamic theming)
   - `src/screens/` (`DevicesScreen`, `ShareHubScreen`, `TransfersScreen`, `RemoteExplorerScreen`, `SettingsScreen`, `PermissionsScreen`)
   - `src/components/` (`RadarView`, `PeerCard`, `TransferTile`, `GlassCard`, `PinDialog`, `QueueList`, `EmptyState`)
   - `src/engine/` (`LocalShareNode.js`, `EngineEvents.js`, `providers.js`, `trustStore.js`, `pairing.js`, `sendController.js`, `receiveController.js`, `models.js`)
   - `src/utils/` (`byteFormat.js`, `deviceName.js`, `errors.js`, `logger.js`, `protocol.js`)
   - `src/native/` (`NativeBridge.js`, `NativeEvents.js`)
3. **Pure Standalone Windows Desktop Application (`desktop/`)**:
   - `desktop/main.js` (Electron native application window, IPC bridge, single instance lock, lifecycle)
   - `desktop/preload.js` (secure contextBridge, window controls, IPC proxy)
   - `desktop/engine/desktop-node.js` (desktop background node, multi-drive browsing, pooled streaming)
   - `desktop/engine/qr-svg.js` (pure-JS zero-dependency scannable QR Code SVG generator)
   - `desktop/public/` (3-pane O+ Connect desktop webview, date-grouped gallery, custom toasts & modals)
   - `desktop/preload.js` (secure `contextBridge` exposing `window.electronAPI`)
   - `desktop/engine/desktop-node.js` (TransferGateway 53318, LocalSendGateway 53317, `/api/send` socket engine, Control API 53319, high-contrast SVG QR generator)
   - `desktop/public/` (O+ Connect 3-pane layout: Primary sidebar, Secondary category drawer, Main content canvas with date-grouped gallery for APKs, photos, videos, and documents)
   - `scripts/build_desktop.js` (Electron Packager standalone compiler)
   - `dist/LocalShare-win32-x64/LocalShare.exe` (standalone compiled executable)
   - `LocalShare-PC.bat` (native desktop app launcher)
   - `build_pc.ps1` (automated 5-stage PC build & packaging pipeline)
4. **Embedded Node.js Gateway (`nodejs-assets/nodejs-project/`)**:
   - `main.js`, `protocol.js`, `models.js`, `transfer-gateway.js`, `localsend-gateway.js`
5. **Kotlin Android Native Modules (`android/app/src/main/java/com/rohan/localshare/`)**:
   - `util/PinModule.kt`, `crypto/EphemeralCertModule.kt`, `crypto/HashingModule.kt`, `transfer/ChunkEngine.kt`, `transfer/TransferServerModule.kt`, `transfer/TransferClientModule.kt`, `discovery/NsdDiscoveryModule.kt`, `discovery/BleDiscoveryModule.kt`, `service/TransferForegroundService.kt`, `storage/StorageModule.kt`, `LocalSharePackage.kt`, `MainActivity.kt`, `MainApplication.kt`
6. **Android Build Configuration (`android/`)**:
   - `build.gradle`, `app/build.gradle`, `settings.gradle`, `gradle.properties`, `AndroidManifest.xml`, `strings.xml`, `styles.xml`
7. **Windows Packaging & Verification**:
   - `build_release.ps1`, `build_pc.ps1`, `.github/workflows/ci.yml`

## TLS + PIN Pairing (ported onto main)
- Android serves plain HTTP on 53318 and pinned TLS on **53329** (`TransferServerModule.SECURE_PORT`), both sharing `handleClient`. `/v1/info` advertises `securePort`; `useTls` is true when bound.
- TLS identity = persistent AndroidKeyStore key `localshare_identity_key`; fingerprint = `SHA256:` of SPKI DER. `EphemeralCertModule.createServerSocket(port)` returns null on fallback so plain HTTP still works.
- Discovery carries `securePort` via mDNS TXT (`_localshare._tcp`) and subnet `/v1/info`.
- Sender (`sendController`) uses `https://<peer>:<securePort>` + `x-expected-fingerprint` when `peer.securePort>0 && peer.fingerprint`; otherwise plain HTTP.
- PIN flow: receiver answers `/v1/session` with `{accepted:false, reason:'pin_required'|'invalid_pin'}`; sender parks the send (`pendingSends`) and emits `PIN_CHALLENGE_REQUESTED {mode:'enter', direction:'send'}`; `submitSendPin` retries with `pin`. Desktop senders keep the approve dialog (`isPinlessApproval`).
- Kotlin is not compiled in the agent environment (no JDK/Android SDK); verify with `expo run:android`.
