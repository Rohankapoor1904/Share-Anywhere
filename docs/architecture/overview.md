# LocalShare Architecture Overview

> **Current-state warning:** this document contains older architectural claims. The
> implementation is **plaintext HTTP**, not TLS. BLE is present but not a usable transfer
> discovery channel. Android has no LocalSend receive endpoints. See
> `../audit/SESSION_HANDOFF.md` for the verified state and open work.

LocalShare consists of three cooperating layers:

```
┌───────────────────────────────────────────────────────────────┐
│  React Native UI (JS/JSX)  —  src/screens, src/components     │
│      ▲ events (NativeEventEmitter)   │ commands (NativeModules)│
├───────────────────────────────────────────────────────────────┤
│  src/engine/LocalShareNode.js  —  the ONLY engine the UI talks to
├───────────────┬───────────────────────────────┬───────────────┤
│ Kotlin native │  embedded Node.js gateway     │  JS-only bits │
│ (Android)     │  (nodejs-assets)              │               │
│ Plain HTTP    │  LocalSend v2.2 HTTP server   │ trust store,  │
│ server, mDNS  │  (desktop only)               │ pairing, fmt  │
│ BLE module*   │                               │               │
│ SHA-256       │                               │               │
└───────────────┴───────────────────────────────┴───────────────┘
```

## Layer Responsibilities

### 1. Kotlin Native Layer (`android/app/src/main/java/com/rohan/localshare/`)
- **Plain HTTP Server (No TLS)**: `TransferServerModule` serves LocalShare over cleartext
  HTTP. `TransferClientModule` contains a pinned-HTTPS client but is not used by the JS
  engine. There is no TLS server, and the “certificate” produced by `EphemeralCertModule`
  is a public-key PEM, not a valid X.509 certificate.
- **mDNS Service**: Android `NsdManager` advertising `_localshare._tcp` with TXT records.
- **BLE Module (non-functional)**: `BluetoothLeAdvertiser`/`BluetoothLeScanner` exist,
  but the advertisement is a truncated device ID and scan results expose a BLE MAC with
  no IP/port. The JS engine hides these peers; BLE cannot currently transfer files.
- **Chunk Engine**: Chunked read/write with partial resume (`.localshare.part`).
- **Foreground Service**: `TransferForegroundService` ensuring sustained background transfers.
- **Crypto & Pin**: Ephemeral RSA keypair and public-key fingerprint, streaming SHA-256
  checksums, and constant-time PIN comparison. No TLS handshake is implemented.

### 2. Embedded Node.js Gateway (`nodejs-assets/nodejs-project/`)
- Contains LocalSend v2.2 and LocalShare HTTP gateways on ports `53317`/`53318`, with
  bounded fallback candidates (`53327`/`53337` for LocalSend, `53328`/`53338` for
  LocalShare) when the preferred port is busy.
- LocalSend UDP discovery stays on `53317` and the announcement advertises the HTTP port
  the OS actually bound, so a port fallback does not break discovery.
- Both gateways reject a session with HTTP `507` when the declared bytes plus a 64 MiB
  reserve do not fit on the storage filesystem. Sessions idle for 10 minutes are swept.
- `POST /v1/cancel` and `POST /api/localsend/v2/cancel` remove session state, destroy active
  upload streams, and delete partial files. The JS sender also notifies the receiver on
  user cancel.
- It is **not started by the Android app** in the current implementation; Android uses the
  Kotlin `TransferServerModule` instead. The Node gateways are exercised by integration
  tests and by the desktop engine.
- There is no WebSocket control interface in the current code.

### 3. React Native JavaScript Engine & UI (`src/`)
- **Engine Facade (`src/engine/LocalShareNode.js`)**: Coordinates peer discovery, pairing challenges, transfer queues, and protocol routing.
- **Trust Store (`src/engine/trustStore.js`)**: TOFU (Trust On First Use) store mapping `deviceId -> fingerprint`.
- **Pairing Engine (`src/engine/pairing.js`)**: Evaluates trusted vs unknown peers, manages 6-digit PIN challenges, and enforces a 3-attempt reject policy.
- **Adaptive UI**: Responsive layout supporting phone bottom-tabs and tablet/TV side rail with full keyboard/D-pad navigation.

### 4. Pure Standalone Windows Desktop Layer (`desktop/`)
- **Electron Main Window (`desktop/main.js`)**: Native desktop window with single instance lock, lifecycle management, and native IPC handlers for file dialogs (`dialog:openFiles`, `dialog:openFolder`) and Windows Explorer reveals (`shell:showInFolder`).
- **Preload Bridge (`desktop/preload.js`)**: Secure context isolation exposing `window.electronAPI` to the desktop interface. `stageFiles()` resolves real `File` objects to on-disk paths so the renderer cannot submit arbitrary path strings.
- **Desktop Engine (`desktop/engine/desktop-node.js`)**: plaintext HTTP TransferGateway on
  port 53318, LocalSend on port 53317, UDP multicast discovery, full chunked file
  upload/streaming via `/api/send`, and a per-run-token-protected control API on port
  53319. No TLS server exists. `/api/send` reads only canonical paths registered by the
  native file dialog or a real dropped/picked `File`; anything else returns `403`.
  Both gateways fall back to bounded alternate ports, reject under-sized disks with `507`,
  and expire idle sessions after 10 minutes.
- **Desktop UI (`desktop/public/`)**: Glassmorphic UI supporting 4 themes (Midnight, Obsidian, Cyber Neon, Daylight), radar sweep, drag-and-drop file staging, live transfer progress tracking, and received files manager.
- **Packaging Pipeline (`scripts/build_desktop.js` & `build_pc.ps1`)**: Packages the client into a self-contained standalone executable `dist/LocalShare-win32-x64/LocalShare.exe` (168.84 MB) requiring no external browser or live server.

