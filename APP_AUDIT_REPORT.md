# LocalShare — Full Codebase Audit Report (File Transfer & Wi-Fi Direct Upgrade)

**Repository:** `d:\Share anywhere`  
**App Package / Version:** `com.rohan.localshare` v`1.2.84` (`versionCode 10284`)  
**Audit Date:** 2026-12-31  
**Scope:** Complete read-only audit of project architecture, permissions, device discovery, connection handshaking, Bluetooth → Wi-Fi Direct / Local-Only Hotspot upgrade logic, file transfer engine, and root-cause bottlenecks. **No application code was modified.**

> **Working-tree note:** The repository has extensive uncommitted changes in `NearbyModule.kt`, `WifiDirectModule.kt` (untracked), `LocalHotspot.kt`, `LocalNetworkBinder.kt` (untracked), `UdpDiscoveryBeacon.kt` (untracked), `BleDiscoveryModule.kt`, `NsdDiscoveryModule.kt`, `TransferClientModule.kt`, `TransferServerModule.kt`, `nearbyController.js`, `nearbyProtocol.js`, `NearbyTransport.js`, `LocalShareNode.js`, `sendController.js`, `receiveController.js`, `NativeBridge.js`, `NativeEvents.js`, and `permissions.js`. All snippets and line numbers below reflect the **exact current files on disk**.

---

## Executive Diagnosis (Why Phone-to-Phone Stays Stuck at ~100 KB/s)

Phone-to-PC (via Hotspot) and same-Wi-Fi transfers **never touch Google Nearby Connections or Bluetooth for file bytes**—they transfer directly over HTTP/HTTPS TCP (`TransferClientModule.kt` ↔ `TransferServerModule.kt` / `DesktopEngine`) with 2 MB socket buffers and 4-stream parallel TCP striping (`/v1/range`).

Phone-to-Phone offline transfers discover and connect via **Google Nearby Connections** (`play-services-nearby:19.3.0`, `Strategy.P2P_POINT_TO_POINT`). After reading the entire pipeline end-to-end, there are **6 interacting bugs/bottlenecks** keeping phone-to-phone transfers stuck on Bluetooth (~50–150 KB/s):

1. **Aggressive 5-second upgrade timeout (`BANDWIDTH_UPGRADE_WAIT_MS = 5000`) in `src/engine/nearbyController.js:54`**: The sender only waits 5 seconds after the receiver approves the offer for Nearby Connections to report `BandwidthInfo.Quality.HIGH`. Real Wi-Fi Direct / SoftAP upgrades commonly take 5–15 seconds on Android 12–16 devices.
2. **Radio contention between Nearby Connections' own upgrade and LocalShare's custom Hotspot/Wi-Fi Direct upgrade**: As soon as those 5 seconds expire without `HIGH`, `nearbyController.js:393` sends `directWifiReq` and starts **`LocalOnlyHotspot`** (falling back to **`WifiP2pManager.createGroup`**) *while Nearby Connections is still connected with `setDisruptiveUpgrade(true)` and actively contending for the same Wi-Fi radio*. Neither side disconnects or pauses Nearby's upgrade.
3. **`NearbyModule.kt` discovery watchdog fires every 30 s (`DISCOVERY_WATCHDOG_MS = 30_000L`) while `wifiLockHolders` is empty**: Before `sendPreparedFile()` runs (during connection, offer approval, bandwidth wait, and custom Wi-Fi Direct setup), `watchdogRunnable` re-calls `startAdvertising()` and `startDiscovery()` every 30 seconds, thrashing the BLE/Wi-Fi radios mid-handshake.
4. **Silent, unconditional fallback to Bluetooth (`nearbyController.js:393–400`, `1044–1056`)**: Any failure in the custom Wi-Fi upgrade (hotspot `ERROR_INCOMPATIBLE_MODE`, `ERROR_NO_CHANNEL`, user dismissing the mandatory Android 10+ `WifiNetworkSpecifier` system dialog, 25 s timeout, or post-connect socket failure) logs a warning, shows a toast, and **falls straight through to `this._sendOneFile()`**, streaming the entire file (even hundreds of MBs / GBs) over Nearby Connections' un-upgraded Bluetooth channel.
5. **`WifiDirectModule.connectToLocalWifi()` resolves with `hasIpv4=false` after 5 s (`DHCP_WAIT_TIMEOUT_MS = 5_000L`) + `LocalNetworkBinder` interface-name blind spot**: On `LocalOnlyHotspot`, the sender's client interface is typically `wlan0` (not `p2p*`/`ap*`/`swlan*`), so `isP2pOrHotspotIface()` returns `false`. If DHCP hasn't delivered an IPv4 address within 5 s, `resolveNetworkForHost()` cannot match `isSameSubnet()` either, and `LocalShare` fails to bind sockets to the hotspot `Network`—failing `_postSessionRequest` (only 4 retries × 500 ms = 2 s) and triggering the Bluetooth fallback.
6. **One-time `upgradeToken` TTL (60 s) & eager deletion + `permissions.js` always returning `true`**: `ReceiveController._consumeUpgradeToken()` deletes the token on first read even if the attempt fails mid-way, and `requestDiscoveryPermissions()` logs results and unconditionally returns `true` even if `NEARBY_WIFI_DEVICES` or `ACCESS_FINE_LOCATION` is denied.

---

## 1. Project Overview & Tech Stack

### 1.1 Frameworks, Languages & Build Targets

| Layer | Technology | Version / Configuration | Source |
|---|---|---|---|
| **Mobile App Framework** | React Native (Bare/Dev Client with Expo SDK) | React Native `0.74.5`, Expo `~51.0.38`, React `18.2.0` | `package.json` |
| **JS Engine & Language** | JavaScript (`.js`/`.jsx` only, `checkJs` via `tsconfig.json`), Hermes enabled, Old Architecture (`newArchEnabled=false`) | TypeScript `5.3.3` (type-check only), Hermes enabled | `package.json`, `android/gradle.properties` |
| **Android Native Layer** | Kotlin / Android Gradle Plugin / Gradle | Kotlin `1.9.24`, AGP `8.3.2`, Gradle `8.6`, JDK `17` | `android/build.gradle`, `android/gradle/wrapper/gradle-wrapper.properties`, `android/gradle.properties` |
| **Android SDK Levels** | `minSdkVersion 24`, `targetSdkVersion 35`, `compileSdkVersion 36`, `buildToolsVersion "36.0.0"` (`android/build.gradle` sets `compileSdkVersion = 34`, overridden to `36` in `android/app/build.gradle`) | `android.suppressUnsupportedCompileSdk=36` | `android/build.gradle`, `android/app/build.gradle`, `android/gradle.properties` |
| **iOS Layer** | **Not present** (`ios/` directory does not exist; only `app.json` contains `ios.infoPlist` declarations) | N/A | Repo tree, `app.json` |
| **Desktop PC App** | Electron (Windows standalone) + embedded Node.js HTTP/TLS engine | Electron `^30.0.0`, `electron-packager` `^17.1.2` | `package.json`, `desktop/` |
| **Embedded Node Gateway** | Pure Node.js (`localshare-node-gateway` v`1.2.84`, zero npm deps) | `nodejs-assets/nodejs-project/` | `nodejs-assets/nodejs-project/package.json` |

### 1.2 Networking, Bluetooth/BLE, Wi-Fi Direct, Nearby & Socket Dependencies

From **`package.json`**:
- `react-native-ble-plx`: `^3.2.1` *(installed in `package.json`, **not** used by `BleDiscoveryModule.kt` or `OfflinePcModule.kt`, which use native `android.bluetooth.*` APIs directly)*
- `react-native-zeroconf`: `^0.13.7` *(installed in `package.json`; Android discovery uses native `NsdDiscoveryModule.kt` / `android.net.nsd.NsdManager`)*
- `@react-native-community/netinfo`: `^11.3.2` *(used in `LocalShareNode.js:getWifiIpAddress()` and IP-change listener)*
- `react-native-permissions`: `^4.1.5` *(installed; `src/utils/permissions.js` uses `PermissionsAndroid` directly)*
- `react-native-fs`: `^2.20.0` *(fallback file reading in `sendController.js:readFileChunk()` for Jest / non-Android)*
- `react-native-document-picker`: `^9.3.0`
- `react-native-qrcode-svg`: `^6.3.12`
- `react-native-vision-camera`: `^4.5.3` (`VisionCamera_enableCodeScanner=true`)
- `@react-native-async-storage/async-storage`: `^1.23.1`

From **`android/app/build.gradle`**:
```gradle
dependencies {
    implementation("com.facebook.react:react-android")
    implementation("com.facebook.react:hermes-android")
    implementation("androidx.core:core-ktx:1.12.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    // Offline phone-to-phone transport (BLE discovery + Wi-Fi Direct/hotspot upgrade). Needs Google Play Services.
    implementation("com.google.android.gms:play-services-nearby:19.3.0")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20231013")
}
```
Note: **`release` builds use `minifyEnabled false` and `signingConfigs.debug` (`debug.keystore`)** in `android/app/build.gradle:35-50`.

From **`nodejs-assets/nodejs-project/package.json`**:
- Zero external dependencies (uses Node.js built-in `http`, `https`, `dgram`, `fs`, `crypto`, `net`).

---

## 2. Project Structure & Key Files

### 2.1 Directory Tree (Core App, Native Modules, Desktop & Gateway)

```text
d:\Share anywhere\
├── App.js
├── app.json
├── index.js
├── package.json
├── tsconfig.json
├── android/
│   ├── build.gradle
│   ├── gradle.properties
│   ├── settings.gradle
│   └── app/
│       ├── build.gradle
│       ├── proguard-rules.pro
│       └── src/main/
│           ├── AndroidManifest.xml
│           ├── res/
│           └── java/com/rohan/localshare/
│               ├── LocalSharePackage.kt
│               ├── MainActivity.kt
│               ├── MainApplication.kt
│               ├── bootstrap/
│               │   ├── BootstrapCrypto.kt
│               │   ├── LocalHotspot.kt
│               │   └── OfflinePcModule.kt
│               ├── crypto/
│               │   ├── EphemeralCertModule.kt
│               │   └── HashingModule.kt
│               ├── discovery/
│               │   ├── BleDiscoveryModule.kt
│               │   ├── NsdDiscoveryModule.kt
│               │   ├── UdpDiscoveryBeacon.kt          [untracked]
│               │   └── WifiDirectModule.kt            [untracked]
│               ├── nearby/
│               │   └── NearbyModule.kt
│               ├── service/
│               │   ├── DynamicIslandOverlayManager.kt [untracked]
│               │   ├── NotificationHelper.kt          [untracked]
│               │   └── TransferForegroundService.kt
│               ├── storage/
│               │   ├── ClipboardSyncState.kt
│               │   └── StorageModule.kt
│               ├── transfer/
│               │   ├── ChunkEngine.kt
│               │   ├── LocalNetworkBinder.kt          [untracked]
│               │   ├── MediaCategoryClassifier.kt
│               │   ├── TransferClientModule.kt
│               │   ├── TransferSecurityHelper.kt
│               │   └── TransferServerModule.kt
│               └── util/
│                   └── PinModule.kt
├── src/
│   ├── components/
│   │   ├── OfflinePcSheet.js
│   │   ├── PeerCard.js
│   │   ├── PinDialog.js
│   │   ├── RadarView.js
│   │   ├── TelemetryHud.js                          [untracked]
│   │   └── TransferTile.js
│   ├── engine/
│   │   ├── EngineEvents.js
│   │   ├── LocalShareNode.js
│   │   ├── models.js
│   │   ├── nearbyController.js
│   │   ├── nearbyProtocol.js
│   │   ├── pairing.js
│   │   ├── pcBootstrapController.js
│   │   ├── providers.js
│   │   ├── receiveController.js
│   │   ├── remoteFs.js
│   │   ├── sendController.js
│   │   └── trustStore.js
│   ├── native/
│   │   ├── NativeBridge.js
│   │   ├── NativeEvents.js
│   │   ├── NearbyTransport.js
│   │   └── PcBootstrapTransport.js
│   ├── navigation/
│   │   └── AppNavigator.js
│   ├── screens/
│   │   ├── DevicesScreen.js
│   │   ├── PermissionsScreen.js
│   │   ├── RemoteExplorerScreen.js
│   │   ├── SettingsScreen.js
│   │   ├── ShareHubScreen.js
│   │   └── TransfersScreen.js
│   └── utils/
│       ├── byteFormat.js
│       ├── deviceName.js
│       ├── errors.js
│       ├── logger.js
│       ├── permissions.js
│       └── protocol.js
├── desktop/
│   ├── main.js
│   ├── preload.js
│   ├── engine/
│   │   ├── desktop-node.js
│   │   ├── offline-bootstrap.js
│   │   ├── offline-session.js
│   │   ├── qr-svg.js
│   │   └── wifi-join.js
│   └── public/ (app.js, index.html, style.css)
├── nodejs-assets/nodejs-project/
│   ├── fs-service.js
│   ├── localsend-gateway.js
│   ├── main.js
│   ├── models.js
│   ├── package.json
│   ├── protocol.js
│   └── transfer-gateway.js
└── test/
    ├── helpers/nearbyLoopback.js
    ├── integration/ (9 suites)
    └── unit/ (22 suites)
```

### 2.2 Responsibility Map (All Relevant Files)

| Category | File Path | Role |
|---|---|---|
| **Device Discovery** | `android/app/src/main/java/com/rohan/localshare/nearby/NearbyModule.kt` | Google Nearby Connections (`Strategy.P2P_POINT_TO_POINT`) advertising, discovery, connection lifecycle, `BYTES`/`FILE` payloads, `onBandwidthChanged`, 30 s watchdog |
| | `android/app/src/main/java/com/rohan/localshare/discovery/BleDiscoveryModule.kt` | Standalone non-connectable BLE beacon advertiser/scanner (disabled when Nearby is active; 10-byte service data suffix only) |
| | `android/app/src/main/java/com/rohan/localshare/discovery/NsdDiscoveryModule.kt` | Android `NsdManager` (`_localshare._tcp`) with `MulticastLock`, API 34+ `ServiceInfoCallback`, legacy serialized `resolveService` queue, 110 s periodic restart |
| | `android/app/src/main/java/com/rohan/localshare/discovery/UdpDiscoveryBeacon.kt` | Multi-interface UDP multicast (`239.255.77.77:53321`) + subnet broadcast + unicast echo beacon |
| | `src/engine/LocalShareNode.js` | Orchestrates mDNS/UDP, standalone BLE, Nearby, subnet probing (`192.168.x.1-254` on 53318/53328/53317), peer dedup, radio quiet mode, live link |
| **Connection Management & Signaling** | `src/engine/nearbyController.js` | State machine for Nearby sessions (`hello`, `offer`, `answer`, `directWifiReq`, `directWifiReady`, `fileStart`, `fileDone`, `ack`, `cancel`), bandwidth wait, custom Wi-Fi upgrade orchestration, fallback |
| | `src/engine/nearbyProtocol.js` | JSON control message validation/encoding/decoding for Nearby `BYTES` payloads (32 KiB limit) |
| | `src/native/NearbyTransport.js` | Adapter binding `NearbyController` to `NativeBridge` and `NativeEvents` |
| | `src/native/NativeBridge.js` | JS wrapper over all React Native native modules |
| | `src/native/NativeEvents.js` | `NativeEventEmitter` subscriptions for all native modules including `NearbyBandwidthChanged`, `WifiDirectGroupFormed`, `LocalNetworkLost` |
| | `src/engine/pairing.js` | Trust/PIN/approval evaluation (`PairingEngine`) |
| | `src/engine/receiveController.js` | Incoming session handling, one-time `upgradeTokens` bypass for Nearby→Wi-Fi Direct upgrades |
| | `src/engine/providers.js` | React context subscribing to engine events including `NEARBY_TRANSPORT_STATUS` toast |
| **Wi-Fi Direct / P2P / Hotspot Setup** | `android/app/src/main/java/com/rohan/localshare/discovery/WifiDirectModule.kt` | `startFastHotspotOrDirect()` (`LocalOnlyHotspot` first, `WifiP2pManager` 5 GHz group fallback), `connectToLocalWifi()` (`WifiNetworkSpecifier`), `removeGroup()`, `getNetworkDiagnostics()` |
| | `android/app/src/main/java/com/rohan/localshare/bootstrap/LocalHotspot.kt` | Android `WifiManager.startLocalOnlyHotspot()` wrapper (API 26+), IP polling via `NetworkInterface` enumeration |
| | `android/app/src/main/java/com/rohan/localshare/transfer/LocalNetworkBinder.kt` | Explicit `Network.bindSocket(socket)` binding to prevent cellular hijack on no-internet Wi-Fi Direct / hotspot links |
| | `android/app/src/main/java/com/rohan/localshare/bootstrap/OfflinePcModule.kt` | Phone↔PC BLE GATT credential bootstrap (ECDH P-256 → 6-digit code → AES-GCM encrypted hotspot credentials) |
| | `src/engine/pcBootstrapController.js` | JS state machine for offline PC hotspot connect |
| | `desktop/engine/offline-bootstrap.js`, `offline-session.js`, `wifi-join.js` | PC Web Bluetooth + `netsh` Wi-Fi joiner for offline phone↔PC |
| **File Reading, Chunking & Socket Transfer** | `android/app/src/main/java/com/rohan/localshare/transfer/TransferClientModule.kt` | OkHttp 4.12 client with `BoundSocket`, 2 MB buffers, TLS 1.3 spec, 4-stream parallel TCP striping (`PUT /v1/range`), sequential `PUT /v1/stream` & `PUT /v1/chunk`, retry/resume (`GET /v1/resume`), 18 s stall watchdog |
| | `android/app/src/main/java/com/rohan/localshare/transfer/TransferServerModule.kt` | Raw `ServerSocket` (53318 HTTP + 53329 TLS), routes `/v1/info`, `/v1/session`, `/v1/stream`, `/v1/range`, `/v1/chunk`, `/v1/resume`, `/v1/file/commit`, `/v1/cancel`, `/v1/fs/*`, `/v1/live/*`, `/v1/clipboard` |
| | `android/app/src/main/java/com/rohan/localshare/transfer/ChunkEngine.kt` | `.localshare.part` random-access file writes, resume offset, collision-safe commit |
| | `android/app/src/main/java/com/rohan/localshare/transfer/TransferSecurityHelper.kt` | Path confinement, token verification, chunk placement validation |
| | `android/app/src/main/java/com/rohan/localshare/crypto/EphemeralCertModule.kt` | Persistent AndroidKeyStore RSA-2048 identity & TLS `ServerSocket` on port `53329` |
| | `android/app/src/main/java/com/rohan/localshare/crypto/HashingModule.kt` | Streaming SHA-256 over `content://` and file paths |
| | `android/app/src/main/java/com/rohan/localshare/service/TransferForegroundService.kt` | Foreground service holding shared `WakeLock` + `WifiLock` (`WIFI_MODE_FULL_LOW_LATENCY`), notification & Dynamic Island overlay |
| | `src/engine/sendController.js` | Routes `transport === 'nearby'` to `NearbyController.send()`, `localsend` to `_sendLocalSend()`, LAN/Wi-Fi Direct to `_sendNative()` |
| | `nodejs-assets/nodejs-project/transfer-gateway.js` | PC / Node.js HTTP/TLS transfer gateway |
| | `desktop/engine/desktop-node.js` | Electron desktop engine (ports 53318 / 53317 / 53319) |
| **Native Package Registration** | `android/app/src/main/java/com/rohan/localshare/LocalSharePackage.kt` | Registers all 12 Kotlin native modules including `WifiDirectModule` and `NearbyModule` |

---

## 3. Permissions & Platform Configuration

### 3.1 `android/app/src/main/AndroidManifest.xml` (Verbatim Networking, BT, Wi-Fi, Location, FGS & Storage Permissions)

```xml
    <!-- Network & Wi-Fi permissions -->
    <uses-permission android:name="android.permission.INTERNET" />
    <uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />
    <uses-permission android:name="android.permission.CHANGE_NETWORK_STATE" />
    <uses-permission android:name="android.permission.ACCESS_WIFI_STATE" />
    <!-- Nearby Connections bandwidth upgrade (Wi-Fi Direct / hotspot) toggles Wi-Fi state -->
    <uses-permission android:name="android.permission.CHANGE_WIFI_STATE" />
    <uses-permission android:name="android.permission.CHANGE_WIFI_MULTICAST_STATE" />
    <!-- Nearby Connections needs unfiltered BLE/Wi-Fi scan results on Android 12-14+ -->
    <uses-permission android:name="android.permission.NEARBY_WIFI_DEVICES" />

    <!-- Bluetooth Low Energy (BLE) permissions -->
    <uses-permission android:name="android.permission.BLUETOOTH_SCAN" />
    <uses-permission android:name="android.permission.BLUETOOTH_ADVERTISE" />
    <uses-permission android:name="android.permission.BLUETOOTH_CONNECT" />
    <uses-permission
        android:name="android.permission.BLUETOOTH"
        android:maxSdkVersion="30" />
    <uses-permission
        android:name="android.permission.BLUETOOTH_ADMIN"
        android:maxSdkVersion="30" />
    <uses-permission android:name="android.permission.ACCESS_FINE_LOCATION" />
    <uses-permission android:name="android.permission.ACCESS_COARSE_LOCATION" />

    <!-- Foreground Service & Power Management -->
    <uses-permission android:name="android.permission.FOREGROUND_SERVICE" />
    <uses-permission android:name="android.permission.FOREGROUND_SERVICE_CONNECTED_DEVICE" />
    <uses-permission android:name="android.permission.FOREGROUND_SERVICE_DATA_SYNC" />
    <uses-permission android:name="android.permission.WAKE_LOCK" />
    <uses-permission android:name="android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS" />
    <uses-permission android:name="android.permission.POST_NOTIFICATIONS" />
    <!-- Android 16+ (API 36) Live Updates / Promoted Ongoing Notifications (Dynamic Island / Live Alerts) -->
    <uses-permission android:name="android.permission.POST_PROMOTED_NOTIFICATIONS" />
    <!-- Universal Dynamic Island fallback overlay (Android <= 15 / OEM-restricted ROMs / Always Overlay mode) -->
    <uses-permission android:name="android.permission.SYSTEM_ALERT_WINDOW" />

    <!-- Camera (QR scanning) -->
    <uses-permission android:name="android.permission.CAMERA" />

    <!-- All-files access so a paired PC can browse the whole phone storage (Android 11+) -->
    <uses-permission android:name="android.permission.MANAGE_EXTERNAL_STORAGE" />
    <!-- Allow launching the system package installer for received APKs -->
    <uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES" />

    <!-- Storage permissions (legacy fallback) -->
    <uses-permission
        android:name="android.permission.READ_EXTERNAL_STORAGE"
        android:maxSdkVersion="32" />
    <uses-permission
        android:name="android.permission.WRITE_EXTERNAL_STORAGE"
        android:maxSdkVersion="29" />
    <uses-permission android:name="android.permission.READ_MEDIA_IMAGES" />
    <uses-permission android:name="android.permission.READ_MEDIA_VIDEO" />
    <uses-permission android:name="android.permission.READ_MEDIA_AUDIO" />
```

Application/service flags relevant to networking (`android/app/src/main/AndroidManifest.xml:70-108`):
- `android:usesCleartextTraffic="true"`
- `<service android:name=".service.TransferForegroundService" android:foregroundServiceType="connectedDevice|dataSync" android:exported="false" />`

**Manifest vs. `app.json` drift:** `app.json` `expo.android.permissions` is **missing** `CHANGE_WIFI_STATE`, `FOREGROUND_SERVICE_CONNECTED_DEVICE`, `POST_PROMOTED_NOTIFICATIONS`, `SYSTEM_ALERT_WINDOW`, `MANAGE_EXTERNAL_STORAGE`, `REQUEST_INSTALL_PACKAGES`, and `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`. Running `expo prebuild` would silently remove `CHANGE_WIFI_STATE` (breaking Wi-Fi Direct and Nearby upgrades).

### 3.2 `app.json` iOS Configuration (No `ios/` Directory Present)

```json
"infoPlist": {
  "NSLocalNetworkUsageDescription": "LocalShare requires local network access to discover nearby devices and transfer files directly.",
  "NSBonjourServices": ["_localshare._tcp", "_localsend._tcp"],
  "NSBluetoothAlwaysUsageDescription": "LocalShare uses Bluetooth Low Energy for nearby peer discovery.",
  "NSBluetoothPeripheralUsageDescription": "LocalShare uses Bluetooth to advertise its presence to nearby devices.",
  "NSCameraUsageDescription": "LocalShare requires camera access to scan pairing QR codes."
}
```

### 3.3 Runtime Permission Requests & Checks

**File:** `src/utils/permissions.js:68-149` — `requestDiscoveryPermissions()`:
```js
export async function requestDiscoveryPermissions() {
  if (Platform.OS !== 'android') {
    return true;
  }
  if (inflightDiscoveryPerm) {
    return inflightDiscoveryPerm;
  }
  inflightDiscoveryPerm = (async () => {

  try {
    const permissions = [];

    // Android 13+ (API 33+)
    if (Platform.Version >= 33) {
      if (PermissionsAndroid.PERMISSIONS.NEARBY_WIFI_DEVICES) {
        permissions.push(PermissionsAndroid.PERMISSIONS.NEARBY_WIFI_DEVICES);
      }
      if (PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS) {
        permissions.push(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
      }
      if (PermissionsAndroid.PERMISSIONS.READ_MEDIA_IMAGES) {
        permissions.push(PermissionsAndroid.PERMISSIONS.READ_MEDIA_IMAGES);
      }
      if (PermissionsAndroid.PERMISSIONS.READ_MEDIA_VIDEO) {
        permissions.push(PermissionsAndroid.PERMISSIONS.READ_MEDIA_VIDEO);
      }
      if (PermissionsAndroid.PERMISSIONS.READ_MEDIA_AUDIO) {
        permissions.push(PermissionsAndroid.PERMISSIONS.READ_MEDIA_AUDIO);
      }
    }

    // Android 12+ (API 31+)
    if (Platform.Version >= 31) {
      if (PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN) {
        permissions.push(PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN);
      }
      if (PermissionsAndroid.PERMISSIONS.BLUETOOTH_ADVERTISE) {
        permissions.push(PermissionsAndroid.PERMISSIONS.BLUETOOTH_ADVERTISE);
      }
      if (PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT) {
        permissions.push(PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT);
      }
    }

    // Location is required for Nearby Connections BLE/Wi-Fi discovery (without neverForLocation)
    if (PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION) {
      permissions.push(PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION);
    }
    if (PermissionsAndroid.PERMISSIONS.ACCESS_COARSE_LOCATION) {
      permissions.push(PermissionsAndroid.PERMISSIONS.ACCESS_COARSE_LOCATION);
    }

    // Legacy storage permissions for Android <= 12
    if (Platform.Version <= 32) {
      if (PermissionsAndroid.PERMISSIONS.READ_EXTERNAL_STORAGE) {
        permissions.push(PermissionsAndroid.PERMISSIONS.READ_EXTERNAL_STORAGE);
      }
      if (PermissionsAndroid.PERMISSIONS.WRITE_EXTERNAL_STORAGE) {
        permissions.push(PermissionsAndroid.PERMISSIONS.WRITE_EXTERNAL_STORAGE);
      }
    }

    const uniquePermissions = Array.from(new Set(permissions));
    if (uniquePermissions.length === 0) {
      return true;
    }

    const results = await PermissionsAndroid.requestMultiple(
      /** @type {any} */ (uniquePermissions)
    );
    logger.info('Discovery permissions status:', results);
    return true;
  } catch (err) {
    logger.warn('Failed requesting discovery permissions:', err);
    return false;
  }
  })();
  try {
    return await inflightDiscoveryPerm;
  } finally {
    inflightDiscoveryPerm = null;
  }
}
```
- **Issue:** `requestDiscoveryPermissions()` never inspects `results` and unconditionally returns `true`.
- **Native checks:**
  - `BleDiscoveryModule.kt`: checks `BLUETOOTH_ADVERTISE` / `BLUETOOTH_SCAN` / `BLUETOOTH_CONNECT` on API 31+.
  - `WifiDirectModule.kt:106-113`: checks `NEARBY_WIFI_DEVICES` on API 33+, `ACCESS_FINE_LOCATION` on API ≤ 32. **Note:** `LocalHotspot.start()` does **not** check permissions before calling `wifi.startLocalOnlyHotspot(...)`, relying on catching `SecurityException`.
  - `NearbyModule.kt`: performs **no** runtime permission checks itself; relies on Play Services returning status codes (`8034`/`8035`/`8036`/`8031`/`8030`), mapped in `LocalShareNode.js:739-747`.
  - `src/utils/permissions.js:156-167`: `needsLocationServiceForNearby()` only checks system Location toggle for API ≤ 32, even though `NearbyModule.isSupported()` reports `locationOn` on **all** API levels and `LocalShareNode.js:659` displays a warning whenever `!locationOn`.

---

## 4. Device Discovery Flow (Phone-to-Phone)

### 4.1 Step-by-Step Discovery Channels

When `DevicesScreen` mounts (`src/screens/DevicesScreen.js:235`), it calls `startDiscovery()` (`src/engine/LocalShareNode.js:1126`). Simultaneously, `App.js:63-66` calls `node.start()`, which initializes `_ensureServerStarted()`, `_loadIdentity()`, native event subscriptions, `requestDiscoveryPermissions()`, and `_initNearby()`.

Four channels run in `LocalShareNode.startDiscovery()`:
1. **Google Nearby Connections (`NearbyModule.kt`) — PRIMARY offline phone-to-phone path**: Uses `SERVICE_ID = "com.rohan.localshare"` and `Strategy.P2P_POINT_TO_POINT` with `setLowPower(false)`. Advertises compact JSON `{"d": deviceId, "n": displayName, "p": platform, "v": 1}` (≤ 120 bytes, `kNearbyEndpointInfoMaxBytes`). Discovered phones arrive via `NearbyEndpointFound` → `NearbyController._onEndpointFound()` → `LocalShareNode._handlePeerSighting()` with `transport: 'nearby'`.
2. **mDNS / DNS-SD (`NsdDiscoveryModule.kt`) + UDP Beacon (`UdpDiscoveryBeacon.kt`) — Same-Wi-Fi path**: Registers `_localshare._tcp` with TXT attributes (`deviceId`, `displayName`, `fingerprint`, `platform`, `securePort`, `port`) and starts `UdpDiscoveryBeacon` on multicast `239.255.77.77:53321` + subnet broadcast across all active non-cellular IPv4 interfaces (`wlan0`, `p2p-wlan0-0`, `ap0`, `swlan0`, etc.) every 5 s. Peer discovery triggers a bidirectional unicast echo (both UDP `isEcho: true` and HTTP `POST /v1/peer/announce`).
3. **Active Subnet Probe (`LocalShareNode.scanSubnet()`) — Router/AP-isolation fallback**: Probes `.1–.254` on ports `53318`, `53328` (`/v1/info`) and `53317` (`/api/localsend/v2/info`) in batches of 12 (700 ms timeout) every 30 s while idle in foreground.
4. **Standalone BLE Beacon (`BleDiscoveryModule.kt`) — Only when Nearby is unavailable/disabled**: Advertises non-connectable UUID `6c4c6f63-616c-7368-6172-652d-30303031` with a 10-byte `deviceId` suffix in scan response. It **cannot** connect or transfer bytes; receiving a beacon only triggers `scanSubnet()`.

### 4.2 Startup & Radio-Contention Guard (`src/engine/LocalShareNode.js:723-755` & `1126-1197`)

```js
  async _startNearby() {
    if (!this.nearbySupported || !this.nearbyEnabled) return;
    // Always stop standalone BLE discovery before starting Nearby so the two never
    // compete for the BLE radio (even when startDiscovery() ran before _initNearby()).
    if (NativeBridge.isAvailable()) {
      await NativeBridge.stopBleScanning().catch((err) => logger.debug('BLE stop scan:', err.message));
      await NativeBridge.stopBleAdvertising().catch((err) => logger.debug('BLE stop adv:', err.message));
    }
    try {
      await this.nearby.startDiscovery();
      this.nearbyError = '';
      if (!this.nearbyBluetoothOn) {
        this.nearbyError = 'Turn on Bluetooth to discover nearby phones without Wi-Fi.';
      } else if (!this.nearbyLocationOn) {
        this.nearbyError = 'Turn on Location to discover nearby phones without Wi-Fi.';
      }
    } catch (err) {
      const msg = err && err.message ? String(err.message) : 'Offline discovery could not start';
      if (/8034|BLUETOOTH_SCAN|8035|BLUETOOTH_ADVERTISE|8036|BLUETOOTH_CONNECT/i.test(msg)) {
        this.nearbyError = 'Allow Bluetooth permissions to find phones without Wi-Fi.';
      } else if (/8031|LOCATION|8030/i.test(msg)) {
        this.nearbyError = 'Allow Location permission and turn Location on to find phones without Wi-Fi.';
      } else if (!this.nearbyBluetoothOn) {
        this.nearbyError = 'Turn on Bluetooth to discover nearby phones without Wi-Fi.';
      } else {
        this.nearbyError = msg;
      }
      logger.warn('Nearby discovery could not start:', msg);
    }
    this.events.emit('NEARBY_STATE_CHANGED', this.getNearbyState());
  }
```

```js
    const nearbyTask = this._startNearby();

    // Avoid fighting Google Nearby Connections for the BLE radio: only run standalone
    // BLE beacon advertising/scanning when Nearby is unavailable or turned off.
    const bleTask = (async () => {
      if (!NativeBridge.isAvailable()) return;
      if (this.nearbySupported && this.nearbyEnabled) {
        await NativeBridge.stopBleScanning().catch((err) => logger.debug('BLE stop scan:', err.message));
        await NativeBridge.stopBleAdvertising().catch((err) => logger.debug('BLE stop adv:', err.message));
        return;
      }
      try {
        // Legacy BLE service data stays <= 10 bytes (total packet <= 28 bytes < 31B limit).
        const compactId = String(this.selfDevice.deviceId || '').slice(-10);
        await NativeBridge.startBleAdvertising(kBleServiceUuid, compactId);
      } catch (err) {
        logger.debug('BLE advertising unavailable:', err.message);
      }
      try {
        await NativeBridge.startBleScanning(kBleServiceUuid);
      } catch (err) {
        logger.debug('BLE scanning unavailable:', err.message);
      }
    })();
    const subnetTask = this.scanSubnet().catch((err) => {
      logger.warn('Initial subnet scan warning:', err.message);
    });

    await Promise.allSettled([mdnsTask, bleTask, nearbyTask]);
```

### 4.3 Nearby Advertising, Discovery & Watchdog (`android/app/src/main/java/com/rohan/localshare/nearby/NearbyModule.kt:89-194`, `262-368`, `564-618`)

```kotlin
    private val watchdogRunnable = object : Runnable {
        override fun run() {
            if (!radioPausedForTransfer && wifiLockHolders.isEmpty() && (wasAdvertising || wasDiscovering)) {
                Log.d(TAG, "Nearby discovery watchdog refreshing adv=$wasAdvertising disc=$wasDiscovering")
                resumeRadioAfterTransfer()
            }
            if (wasAdvertising || wasDiscovering) {
                mainHandler.postDelayed(this, DISCOVERY_WATCHDOG_MS)
            }
        }
    }

    private fun scheduleWatchdog() {
        mainHandler.removeCallbacks(watchdogRunnable)
        if (wasAdvertising || wasDiscovering) {
            mainHandler.postDelayed(watchdogRunnable, DISCOVERY_WATCHDOG_MS)
        }
    }
```

```kotlin
    private fun resumeRadioAfterTransfer() {
        if (wasAdvertising && lastEndpointInfo.isNotEmpty()) {
            val opts = AdvertisingOptions.Builder()
                .setStrategy(STRATEGY)
                .setLowPower(false)
                .build()
            client.startAdvertising(lastEndpointInfo.toByteArray(Charsets.UTF_8), SERVICE_ID, lifecycleCallback, opts)
                .addOnFailureListener { e ->
                    if (statusOf(e) != ConnectionsStatusCodes.STATUS_ALREADY_ADVERTISING) {
                        Log.w(TAG, "Failed resuming Nearby advertising: ${e.message}")
                    }
                }
        }
        if (wasDiscovering) {
            val opts = DiscoveryOptions.Builder()
                .setStrategy(STRATEGY)
                .setLowPower(false)
                .build()
            client.startDiscovery(SERVICE_ID, discoveryCallback, opts)
                .addOnFailureListener { e ->
                    if (statusOf(e) != ConnectionsStatusCodes.STATUS_ALREADY_DISCOVERING) {
                        Log.w(TAG, "Failed resuming Nearby discovery: ${e.message}")
                    }
                }
        }
    }
```

```kotlin
    @ReactMethod
    fun startAdvertising(endpointInfo: String, promise: Promise) {
        lastEndpointInfo = endpointInfo
        wasAdvertising = true
        val options = AdvertisingOptions.Builder()
            .setStrategy(STRATEGY)
            .setLowPower(false)
            .build()
        client.startAdvertising(endpointInfo.toByteArray(Charsets.UTF_8), SERVICE_ID, lifecycleCallback, options)
            .addOnSuccessListener {
                scheduleWatchdog()
                promise.resolve(true)
            }
            .addOnFailureListener { e ->
                if (statusOf(e) == ConnectionsStatusCodes.STATUS_ALREADY_ADVERTISING) {
                    scheduleWatchdog()
                    promise.resolve(true)
                } else {
                    wasAdvertising = false
                    promise.reject("ERR_NEARBY_ADVERTISE", describe(e), e)
                }
            }
    }

    @ReactMethod
    fun startDiscovery(promise: Promise) {
        wasDiscovering = true
        val options = DiscoveryOptions.Builder()
            .setStrategy(STRATEGY)
            .setLowPower(false)
            .build()
        client.startDiscovery(SERVICE_ID, discoveryCallback, options)
            .addOnSuccessListener {
                scheduleWatchdog()
                promise.resolve(true)
            }
            .addOnFailureListener { e ->
                if (statusOf(e) == ConnectionsStatusCodes.STATUS_ALREADY_DISCOVERING) {
                    scheduleWatchdog()
                    promise.resolve(true)
                } else {
                    wasDiscovering = false
                    promise.reject("ERR_NEARBY_DISCOVERY", describe(e), e)
                }
            }
    }
```

```kotlin
    @ReactMethod
    fun requestConnection(endpointId: String, endpointInfo: String, promise: Promise) {
        val options = ConnectionOptions.Builder()
            .setLowPower(false)
            .setDisruptiveUpgrade(true)
            .build()
        client.requestConnection(endpointInfo.toByteArray(Charsets.UTF_8), endpointId, lifecycleCallback, options)
            .addOnSuccessListener { promise.resolve(true) }
            .addOnFailureListener { e ->
                if (statusOf(e) == ConnectionsStatusCodes.STATUS_ALREADY_CONNECTED_TO_ENDPOINT) {
                    promise.resolve(true)
                } else {
                    promise.reject("ERR_NEARBY_CONNECT", describe(e), e)
                }
            }
    }

    @ReactMethod
    fun acceptConnection(endpointId: String, promise: Promise) {
        client.acceptConnection(endpointId, payloadCallback)
            .addOnSuccessListener { promise.resolve(true) }
            .addOnFailureListener { e -> promise.reject("ERR_NEARBY_ACCEPT", describe(e), e) }
    }
```

```kotlin
        private const val TAG = "LocalShareNearby"
        const val SERVICE_ID = "com.rohan.localshare"
        // P2P_POINT_TO_POINT enables automatic high-bandwidth Wi-Fi Direct / SoftAP / Wi-Fi Aware
        // upgrades (30-80+ MB/s). P2P_CLUSTER strictly forbids Wi-Fi Direct/Hotspot and caps at ~50 KB/s BT!
        private val STRATEGY: Strategy = Strategy.P2P_POINT_TO_POINT
        /** ConnectionsClient.MAX_BYTES_DATA_SIZE (32 KiB). */
        const val MAX_BYTES_PAYLOAD = 32768
        private const val COPY_BUFFER = 512 * 1024
        private const val PROGRESS_INTERVAL_MS = 150L
        private const val DISCOVERY_WATCHDOG_MS = 30_000L
```

### 4.4 Standalone BLE Beacon (`android/app/src/main/java/com/rohan/localshare/discovery/BleDiscoveryModule.kt:64-141`, `167-237`)

```kotlin
            val settings = AdvertiseSettings.Builder()
                .setAdvertiseMode(AdvertiseSettings.ADVERTISE_MODE_LOW_LATENCY)
                .setTxPowerLevel(AdvertiseSettings.ADVERTISE_TX_POWER_MEDIUM)
                .setConnectable(false)
                .setTimeout(0)
                .build()

            // Legacy BLE advertise packet limit is strictly 31 bytes:
            // Primary: flags(3) + 128-bit UUID(18) = 21 bytes (<= 31)
            // ScanResponse: 128-bit service data header(18) + payload(<=10) = 28 bytes (<= 31)
            val primaryData = AdvertiseData.Builder()
                .setIncludeDeviceName(false)
                .addServiceUuid(parcelUuid)
                .build()

            val compactPayload = truncateUtf8(payloadStr, MAX_SERVICE_DATA_BYTES)
            val scanResponseData = AdvertiseData.Builder()
                .setIncludeDeviceName(false)
                .addServiceData(parcelUuid, compactPayload)
                .build()
```

### 4.5 Peer Transport Merging Rule (`src/engine/LocalShareNode.js:1464-1486`)

```js
    let refreshLastSeen = true;
    if (rawPeer.transport === 'nearby') {
      if (existing && existing.transport !== 'nearby') {
        patch = {
          deviceId: targetKey,
          endpointId: rawPeer.endpointId,
          ...(rawPeer.fingerprint && !existing.fingerprint ? { fingerprint: rawPeer.fingerprint } : {})
        };
        // LAN liveness is judged by LAN sightings only.
        refreshLastSeen = false;
      }
    } else if (existing && existing.transport === 'nearby') {
      patch = { ...patch, transport: 'lan' };
    }
```
When two phones are NOT on the same Wi-Fi, the peer remains `transport: 'nearby'` with `address: '0.0.0.0'` and a populated `endpointId`.

---

## 5. Connection Handshake & Transport Upgrade Logic (CRITICAL)

### 5.1 End-to-End Sequence After Bluetooth Discovery

```mermaid
sequenceDiagram
    participant Sender as Sender (JS + Native)
    participant Nearby as Google Nearby (BT -> auto Wi-Fi?)
    participant Receiver as Receiver (JS + Native)
    participant WiFi as LocalOnlyHotspot / WifiP2pManager

    Sender->>Nearby: requestConnection(endpointId, setDisruptiveUpgrade=true)
    Nearby->>Receiver: onConnectionInitiated (UKEY2 authDigits)
    Receiver->>Nearby: acceptConnection() [auto-accepted at transport layer]
    Sender->>Nearby: acceptConnection() [auto-accepted at transport layer]
    Sender->>Receiver: control: hello {deviceId, displayName, fingerprint, platform}
    Receiver->>Sender: control: hello
    Sender->>Receiver: control: offer (1..n parts, SHA-256 computed upfront)
    Note over Receiver: Approval prompt shown (UKEY2 4-digit code)
    Receiver->>Sender: control: answer {accepted: true}
    Note over Sender: Waits up to 5s (BANDWIDTH_UPGRADE_WAIT_MS)<br/>for Nearby onBandwidthChanged(HIGH)
    alt Nearby reports HIGH within 5s
        Sender->>Receiver: Nearby FILE payload (Wi-Fi Direct/SoftAP managed by GMS)
    else Nearby NOT HIGH after 5s
        Sender->>Receiver: control: directWifiReq {sessionId}
        Receiver->>WiFi: startFastHotspotOrDirect()<br/>1) LocalOnlyHotspot -> 2) WifiP2pManager 5GHz
        WiFi-->>Receiver: ssid, passphrase, ip (192.168.49.1 or ap IP)
        Receiver->>Sender: control: directWifiReady {ok, networkName, passphrase, groupOwnerIp, port, securePort, fingerprint, upgradeToken}
        Sender->>WiFi: connectToLocalWifi() via WifiNetworkSpecifier<br/>(system confirmation dialog! DHCP poll max 5s)
        alt Upgrade succeeds
            Sender->>Receiver: HTTP/TLS POST /v1/session (pin=upgradeToken) + PUT /v1/range (4x) or /v1/stream
            Sender->>Receiver: control: cancel {reason: "direct_wifi_done"}
        else ANY error / timeout / decline
            Note over Sender: Catches error, logs warning, emits toast:<br/>"Wi-Fi upgrade failed (...) — using Bluetooth"
            Sender->>Receiver: FALLBACK: _sendOneFile() over Nearby<br/>(waits another 5s, then sends FILE payload over BT!)
        end
    end
```

### 5.2 Complete Handshake & Upgrade Orchestration (`src/engine/nearbyController.js`)

**Constants (`src/engine/nearbyController.js:52-58`):**
```js
const BANDWIDTH_SAMPLE_MS = 3000;
const BANDWIDTH_UPGRADE_WAIT_MS = 5000;
const DIRECT_WIFI_UPGRADE_MIN_BYTES = 256 * 1024;
const DIRECT_WIFI_UPGRADE_TIMEOUT_MS = 25000;
const SLOW_BYTES_PER_SEC = 512 * 1024;
const FAST_BYTES_PER_SEC = 2 * 1024 * 1024;
```

**Connection lifecycle (`src/engine/nearbyController.js:585-621`):**
```js
  _onConnectionInitiated({ endpointId, endpointName, endpointInfo, authDigits, isIncoming }) {
    const ep = this._upsertEndpoint(endpointId, decodeEndpointInfo(endpointInfo, endpointName, endpointId));
    ep.authDigits = String(authDigits || '');
    ep.isIncoming = Boolean(isIncoming);
    if (ep.state !== 'connected') ep.state = 'connecting';
    this.events.emit(NEARBY_AUTH_EVENT, {
      endpointId,
      deviceId: ep.deviceId,
      displayName: ep.displayName,
      authDigits: ep.authDigits,
      isIncoming: ep.isIncoming
    });
    // Accepting the link writes nothing; the offer approval is the user's gate.
    Promise.resolve(this.transport.acceptConnection(endpointId)).catch((err) => {
      logger.warn('Nearby acceptConnection failed:', err.message);
      if (ep.connectWaiter) ep.connectWaiter.reject(err);
    });
  }

  _onConnectionResult({ endpointId, connected, statusMessage }) {
    const ep = this.endpoints.get(endpointId);
    if (!ep) return;
    if (connected) {
      // Keep a hello that already arrived: payloads can be delivered as soon as the
      // link was accepted, slightly before this callback fires.
      ep.state = 'connected';
      this._run(this._sendControl(endpointId, this._hello()), 'hello');
      return;
    }
    ep.state = 'discovered';
    if (ep.connectWaiter) {
      ep.connectWaiter.reject(new Error(`Could not connect over Nearby: ${statusMessage || 'rejected'}`));
    }
  }
```

**Bandwidth listener & wait (`src/engine/nearbyController.js:708-741`):**
```js
  _onBandwidthChanged({ endpointId, quality }) {
    const ep = this.endpoints.get(endpointId);
    if (!ep) return;
    const normalized = String(quality || '').toUpperCase();
    ep.bandwidthQuality = normalized;
    if (normalized === 'HIGH' || normalized === 'LOW') {
      this.onPeerBandwidth(endpointId, normalized);
    }
    if (normalized === 'HIGH' && ep.upgradeWaiter) {
      ep.upgradeWaiter.resolve('HIGH');
      ep.upgradeWaiter = null;
    }
  }

  async _waitForBandwidthUpgrade(ep, session) {
    if (ep.bandwidthQuality === 'HIGH') return;
    if (!ep.upgradeWaiter) {
      const waiter = createWaiter('nearby_bandwidth_upgrade', 0);
      const timer = this._later(() => {
        if (ep.upgradeWaiter === waiter) ep.upgradeWaiter = null;
        waiter.resolve('timeout');
      }, BANDWIDTH_UPGRADE_WAIT_MS);
      waiter.promise.finally(() => {
        clearTimeout(timer);
        this.timers.delete(timer);
      });
      session.waiters.add(waiter);
      waiter.promise.then(
        () => session.waiters.delete(waiter),
        () => session.waiters.delete(waiter)
      );
      ep.upgradeWaiter = waiter;
    }
    await ep.upgradeWaiter.promise;
  }
```

**Upgrade decision & fallback inside `send()` (`src/engine/nearbyController.js:369-407`):**
```js
      const answer = await session.answerWaiter.promise;
      if (!answer.accepted) {
        throw new PairingRejectedError(answer.reason || 'Peer declined the transfer', ep.remote.deviceId);
      }

      // Smart Wi-Fi Direct upgrade order:
      // 1) Let Google Nearby P2P_POINT_TO_POINT complete its automatic zero-popup Wi-Fi Direct /
      //    SoftAP upgrade first (gives 30-80+ MB/s on most Android phones with zero dialogs).
      // 2) Only if Nearby stays on a slow link (not HIGH), fall back to our custom 5GHz
      //    WifiDirectModule P2P group + BoundSocket parallel TCP (/v1/range) upgrade.
      const totalBytes = descriptors.reduce((acc, d) => acc + (d.fileSize || 0), 0);
      if (this.transport.supportsBandwidthUpgrade && ep.bandwidthQuality !== 'HIGH' && totalBytes >= DIRECT_WIFI_UPGRADE_MIN_BYTES) {
        await this._waitForBandwidthUpgrade(ep, session);
        this._throwIfCancelled(session);
      }
      if (ep.bandwidthQuality === 'HIGH') {
        this.onTelemetry({
          transportLabel: 'Nearby Wi-Fi',
          discoveryMethod: 'nearby'
        });
        this.events.emit('NEARBY_TRANSPORT_STATUS', { message: 'Fast Nearby Wi-Fi link active' });
      } else {
        this.events.emit('NEARBY_TRANSPORT_STATUS', { message: 'Starting 5GHz Wi-Fi hotspot for fast transfer…' });
        const upgraded = await this._trySendOverDirectWifi(session, ep, files, totalBytes);
        if (upgraded) {
          logger.info(`Nearby session ${sessionId} completed over Direct 5GHz Wi-Fi upgrade`);
          return;
        }
      }

      for (let idx = 0; idx < descriptors.length; idx++) {
        this._throwIfCancelled(session);
        const desc = descriptors[idx];
        const source = files[idx].path || files[idx].uri || files[idx].id;
        await this._sendOneFile(session, desc, source);
      }

      this.events.emit(EngineEventType.TRANSFER_COMPLETED, { sessionId, direction: 'send' });
      logger.info(`Nearby send session ${sessionId} completed`);
```

**Custom Wi-Fi upgrade sender & receiver (`src/engine/nearbyController.js:979-1132`):**
```js
  async _trySendOverDirectWifi(session, ep, files, totalBytes) {
    if (
      !this.transport.supportsDirectWifiUpgrade ||
      !this.onDirectWifiUpgradeSend ||
      typeof this.transport.connectDirectWifi !== 'function' ||
      totalBytes < DIRECT_WIFI_UPGRADE_MIN_BYTES
    ) {
      return false;
    }

    let connectedDirect = false;
    try {
      session.directWifiWaiter = this._wait(session, 'direct_wifi_ready', DIRECT_WIFI_UPGRADE_TIMEOUT_MS);
      await this.transport.sendControl(session.endpointId, encodeControl({
        t: NearbyMessageType.DIRECT_WIFI_REQ,
        sessionId: session.sessionId
      }));
      const ready = await session.directWifiWaiter.promise;
      session.directWifiWaiter = null;
      this._throwIfCancelled(session);

      if (!ready || !ready.ok || !ready.networkName || !ready.groupOwnerIp) {
        const reason = ready && ready.reason ? ready.reason : 'peer_unavailable';
        logger.info(`Direct Wi-Fi upgrade declined/unavailable (${reason}); falling back to Nearby`);
        this.onTelemetry({
          transportLabel: 'Nearby',
          disconnectReason: `DirectWifiUpgradeSkipped: ${reason}`
        });
        return false;
      }

      const transportLabel = ready.transportLabel || (ready.networkName && ready.networkName.startsWith('DIRECT-') ? 'Wi-Fi Direct' : 'Wi-Fi Hotspot');
      this.onTelemetry({
        discoveryMethod: 'nearby+wifi',
        transportLabel,
        band: ready.band || 'Unknown'
      });

      const joinInfo = await this.transport.connectDirectWifi(
        ready.networkName,
        ready.passphrase || '',
        transportLabel
      );
      connectedDirect = true;
      this.onTelemetry({
        transportLabel,
        band: ready.band || 'Unknown',
        boundInterface: (joinInfo && joinInfo.interfaceName) || 'local-hotspot'
      });
      this.events.emit('NEARBY_TRANSPORT_STATUS', {
        message: `Connected via ${transportLabel}${ready.band && ready.band !== 'Unknown' ? ` (${ready.band})` : ''}`
      });

      const directPeer = {
        deviceId: ep.remote.deviceId,
        displayName: ep.remote.displayName,
        address: ready.groupOwnerIp,
        port: ready.port || 53318,
        securePort: ready.securePort || 0,
        fingerprint: ready.fingerprint || ep.remote.fingerprint || '',
        platform: ep.remote.platform || 'android',
        useTls: Boolean(ready.securePort && ready.securePort > 0 && ready.fingerprint)
      };

      await this.onDirectWifiUpgradeSend(directPeer, files, ready.upgradeToken || '');
      return true;
    } catch (err) {
      if (session.cancelledBy) throw err;
      const reason = err && err.message ? err.message : String(err);
      logger.warn(`Direct 5GHz Wi-Fi upgrade failed (${reason}); falling back to Nearby`);
      this.onTelemetry({
        transportLabel: 'Nearby',
        disconnectReason: `DirectWifiUpgradeFallback: ${reason}`
      });
      this.events.emit('NEARBY_TRANSPORT_STATUS', {
        message: `Wi-Fi upgrade failed (${reason.slice(0, 60)}) — using Bluetooth`
      });
      return false;
    } finally {
      session.directWifiWaiter = null;
      if (connectedDirect && typeof this.transport.releaseDirectWifi === 'function') {
        this._run(this.transport.releaseDirectWifi(), 'release direct wifi network');
      }
      // Tell receiver to tear down its temporary P2P group if we ran the upgrade path.
      if (connectedDirect) {
        this._run(this._sendControl(session.endpointId, {
          t: NearbyMessageType.CANCEL,
          sessionId: session.sessionId,
          reason: 'direct_wifi_done'
        }), 'close direct wifi session');
      }
    }
  }

  async _handleDirectWifiReq(ep, msg) {
    const session = this.incoming.get(msg.sessionId);
    if (!session || session.endpointId !== ep.endpointId || !session.accepted || session.cancelled) {
      await this._sendControl(ep.endpointId, {
        t: NearbyMessageType.DIRECT_WIFI_READY,
        sessionId: msg.sessionId,
        ok: false,
        reason: 'session_not_approved'
      });
      return;
    }
    if (!this.transport.supportsDirectWifiUpgrade || typeof this.transport.startDirectWifiGroup !== 'function') {
      await this._sendControl(ep.endpointId, {
        t: NearbyMessageType.DIRECT_WIFI_READY,
        sessionId: msg.sessionId,
        ok: false,
        reason: 'unsupported_on_receiver'
      });
      return;
    }
    try {
      const group = await this.transport.startDirectWifiGroup();
      session.ownsDirectWifiGroup = true;
      const upgradeToken = `${Math.floor(100000 + Math.random() * 900000)}-${Date.now().toString(36)}`;
      if (this.onRegisterUpgradeToken && ep.remote && ep.remote.deviceId) {
        this.onRegisterUpgradeToken(upgradeToken, ep.remote.deviceId);
      }
      const groupLabel = (group && group.transportLabel) ||
        (group && group.networkName && group.networkName.startsWith('DIRECT-') ? 'Wi-Fi Direct' : 'Wi-Fi Hotspot');
      this.onTelemetry({
        discoveryMethod: 'nearby+wifi',
        transportLabel: groupLabel,
        band: (group && group.band) || 'Unknown',
        boundInterface: (group && group.interfaceName) || 'local-hotspot'
      });
      await this._sendControl(ep.endpointId, {
        t: NearbyMessageType.DIRECT_WIFI_READY,
        sessionId: msg.sessionId,
        ok: true,
        networkName: String((group && group.networkName) || ''),
        passphrase: String((group && group.passphrase) || ''),
        groupOwnerIp: String((group && group.groupOwnerIp) || '192.168.49.1'),
        port: Number(this.selfDevice.port) || 53318,
        securePort: Number(this.selfDevice.securePort) || 0,
        fingerprint: String(this.selfDevice.fingerprint || ''),
        band: String((group && group.band) || 'Unknown'),
        transportLabel: groupLabel,
        upgradeToken
      });
    } catch (err) {
      const reason = err && err.message ? err.message : 'group_create_failed';
      logger.warn(`Failed creating fast Wi-Fi hotspot/P2P group for upgrade: ${reason}`);
      await this._sendControl(ep.endpointId, {
        t: NearbyMessageType.DIRECT_WIFI_READY,
        sessionId: msg.sessionId,
        ok: false,
        reason: String(reason).slice(0, 200)
      });
    }
  }
```

### 5.3 Signaling Protocol (`src/engine/nearbyProtocol.js:26-36`, `200-226`)

```js
export const NearbyMessageType = {
  HELLO: 'hello',
  OFFER: 'offer',
  ANSWER: 'answer',
  DIRECT_WIFI_REQ: 'directWifiReq',
  DIRECT_WIFI_READY: 'directWifiReady',
  FILE_START: 'fileStart',
  FILE_DONE: 'fileDone',
  ACK: 'ack',
  CANCEL: 'cancel'
};
```
```js
    case NearbyMessageType.DIRECT_WIFI_REQ:
      return {
        t: type,
        sessionId: requireId(msg.sessionId, 'sessionId')
      };
    case NearbyMessageType.DIRECT_WIFI_READY: {
      const ok = requireBoolean(msg.ok, 'ok');
      const port = typeof msg.port === 'number' && Number.isInteger(msg.port) ? msg.port : 0;
      const securePort = typeof msg.securePort === 'number' && Number.isInteger(msg.securePort) ? msg.securePort : 0;
      return {
        t: type,
        sessionId: requireId(msg.sessionId, 'sessionId'),
        ok,
        networkName: optionalText(msg.networkName, 'networkName'),
        passphrase: optionalText(msg.passphrase, 'passphrase'),
        groupOwnerIp: optionalText(msg.groupOwnerIp, 'groupOwnerIp'),
        port,
        securePort,
        fingerprint: optionalText(msg.fingerprint, 'fingerprint'),
        band: optionalText(msg.band, 'band'),
        transportLabel: optionalText(msg.transportLabel, 'transportLabel'),
        upgradeToken: optionalText(msg.upgradeToken, 'upgradeToken'),
        reason: optionalText(msg.reason, 'reason')
      };
    }
```

### 5.4 `WifiDirectModule.kt` (Complete Group Creation, Hotspot Preference, `WifiNetworkSpecifier` & Listeners)

**Initialization & `BroadcastReceiver` (`WifiDirectModule.kt:67-102`, `115-186`):**
```kotlin
    private val p2pReceiver = object : BroadcastReceiver() {
        @SuppressLint("MissingPermission")
        override fun onReceive(context: Context, intent: Intent) {
            when (intent.action) {
                WifiP2pManager.WIFI_P2P_CONNECTION_CHANGED_ACTION -> {
                    val manager = p2pManager ?: return
                    val channel = ensureChannel() ?: return
                    manager.requestConnectionInfo(channel) { info ->
                        onConnectionInfoUpdated(info)
                    }
                    manager.requestGroupInfo(channel) { group ->
                        onGroupInfoUpdated(group)
                    }
                }
                WifiP2pManager.WIFI_P2P_PEERS_CHANGED_ACTION -> {
                    val manager = p2pManager ?: return
                    val channel = ensureChannel() ?: return
                    manager.requestPeers(channel) { peerList ->
                        val arr = Arguments.createArray()
                        for (device in peerList.deviceList) {
                            arr.pushMap(Arguments.createMap().apply {
                                putString("deviceName", device.deviceName ?: "Wi-Fi Direct Peer")
                                putString("deviceAddress", device.deviceAddress ?: "")
                                putInt("status", device.status)
                            })
                        }
                        sendEvent("WifiDirectPeersChanged", arr)
                    }
                }
            }
        }
    }

    init {
        LocalNetworkBinder.init(appContext)
        registerReceiverIfNeeded()
    }
```

**`startFastHotspotOrDirect()` (`WifiDirectModule.kt:447-479`):**
```kotlin
    @ReactMethod
    fun startFastHotspotOrDirect(promise: Promise) {
        if (localHotspot.isSupported()) {
            localHotspot.start(
                onReady = { creds ->
                    activeHotspotMode = true
                    activeGroupBand = creds.band
                    activeGroupOwnerIp = creds.ip
                    activeGroupInterface = "local-hotspot"
                    LocalNetworkBinder.setTransportMetadata("Wi-Fi Hotspot", creds.band)
                    Log.i(TAG, "Fast LocalOnlyHotspot ready: ssid=${creds.ssid} ip=${creds.ip} band=${creds.band}")
                    promise.resolve(Arguments.createMap().apply {
                        putString("networkName", creds.ssid)
                        putString("passphrase", creds.password)
                        putString("interfaceName", "local-hotspot")
                        putString("band", creds.band)
                        putString("transportLabel", "Wi-Fi Hotspot")
                        putInt("frequencyMhz", -1)
                        putString("groupOwnerIp", creds.ip)
                    })
                },
                onError = { code, msg ->
                    Log.w(TAG, "LocalOnlyHotspot failed ($code: $msg), falling back to Wi-Fi Direct 5GHz group")
                    startGroup5Ghz(promise)
                },
                onStopped = { msg ->
                    activeHotspotMode = false
                    Log.i(TAG, "Fast LocalOnlyHotspot stopped: $msg")
                }
            )
            return
        }
        startGroup5Ghz(promise)
    }
```

**`startGroup5Ghz()` (`WifiDirectModule.kt:189-263`):**
```kotlin
    @SuppressLint("MissingPermission")
    @ReactMethod
    fun startGroup5Ghz(promise: Promise) {
        if (!hasWifiDiscoveryPermission()) {
            promise.reject("ERR_P2P_PERMISSION", "NEARBY_WIFI_DEVICES (or Location) permission required for Wi-Fi Direct")
            return
        }
        val manager = p2pManager
        val channel = ensureChannel()
        if (manager == null || channel == null) {
            promise.reject("ERR_P2P_UNAVAILABLE", "Wi-Fi Direct is not available on this device")
            return
        }

        // Remove stale/persistent group first so OEM firmware doesn't stick on 2.4GHz or a broken state.
        removeStaleGroup(manager, channel) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val randomToken = generateSafeToken(4)
                val passphrase = generateSafeToken(10)
                val networkName = "DIRECT-LS-$randomToken"
                val config5g = WifiP2pConfig.Builder()
                    .setNetworkName(networkName)
                    .setPassphrase(passphrase)
                    .setGroupOperatingBand(WifiP2pConfig.GROUP_OWNER_BAND_5GHZ)
                    .build()

                try {
                    manager.createGroup(channel, config5g, object : WifiP2pManager.ActionListener {
                        override fun onSuccess() {
                            activeGroupBand = "5GHz"
                            LocalNetworkBinder.setTransportMetadata("Wi-Fi Direct", "5GHz")
                            Log.i(TAG, "Wi-Fi Direct 5GHz group created: $networkName")
                            resolveCreatedGroup(manager, channel, networkName, passphrase, "5GHz", promise)
                        }

                        override fun onFailure(reason: Int) {
                            Log.w(TAG, "5GHz P2P createGroup failed (reason=$reason), falling back to AUTO band")
                            val configAuto = WifiP2pConfig.Builder()
                                .setNetworkName(networkName)
                                .setPassphrase(passphrase)
                                .setGroupOperatingBand(WifiP2pConfig.GROUP_OWNER_BAND_AUTO)
                                .build()
                            manager.createGroup(channel, configAuto, object : WifiP2pManager.ActionListener {
                                override fun onSuccess() {
                                    activeGroupBand = "Auto"
                                    LocalNetworkBinder.setTransportMetadata("Wi-Fi Direct", "Auto")
                                    resolveCreatedGroup(manager, channel, networkName, passphrase, "Auto", promise)
                                }

                                override fun onFailure(fallbackReason: Int) {
                                    promise.reject("ERR_P2P_CREATE_FAILED", "createGroup failed: 5GHz=$reason auto=$fallbackReason")
                                }
                            })
                        }
                    })
                } catch (e: SecurityException) {
                    promise.reject("ERR_P2P_PERMISSION", e.localizedMessage, e)
                }
            } else {
                try {
                    manager.createGroup(channel, object : WifiP2pManager.ActionListener {
                        override fun onSuccess() {
                            activeGroupBand = "Auto"
                            LocalNetworkBinder.setTransportMetadata("Wi-Fi Direct", "Auto")
                            resolveCreatedGroup(manager, channel, "", "", "Auto", promise)
                        }

                        override fun onFailure(reason: Int) {
                            promise.reject("ERR_P2P_CREATE_FAILED", "Legacy createGroup failed: reason=$reason")
                        }
                    })
                } catch (e: SecurityException) {
                    promise.reject("ERR_P2P_PERMISSION", e.localizedMessage, e)
                }
            }
        }
    }
```

**`connectToLocalWifi()` (`WifiDirectModule.kt:516-605`):**
```kotlin
    @ReactMethod
    fun connectToLocalWifi(ssid: String, passphrase: String, transportLabel: String, promise: Promise) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            promise.reject("ERR_SPECIFIER_UNSUPPORTED", "WifiNetworkSpecifier requires Android 10 (API 29)+")
            return
        }
        val cm = appContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
        if (cm == null) {
            promise.reject("ERR_NO_CM", "ConnectivityManager unavailable")
            return
        }
        releaseBoundNetworkInternal()

        try {
            val specifier = WifiNetworkSpecifier.Builder()
                .setSsid(ssid)
                .apply {
                    if (passphrase.isNotEmpty()) setWpa2Passphrase(passphrase)
                }
                .build()

            val request = NetworkRequest.Builder()
                .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
                .removeCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .setNetworkSpecifier(specifier)
                .build()

            var settled = false
            val cb = object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    val waitStart = System.currentTimeMillis()
                    val ipPoll = object : Runnable {
                        override fun run() {
                            if (settled) return
                            val lp = cm.getLinkProperties(network)
                            val ifName = lp?.interfaceName ?: ""
                            val hasIpv4 = lp?.linkAddresses?.any { it.address is java.net.Inet4Address } == true
                            val elapsed = System.currentTimeMillis() - waitStart
                            if (!hasIpv4 && elapsed < DHCP_WAIT_TIMEOUT_MS) {
                                mainHandler.postDelayed(this, DHCP_POLL_INTERVAL_MS)
                                return
                            }
                            LocalNetworkBinder.setPreferredNetwork(
                                network,
                                ifName,
                                transportLabel.ifEmpty { "Wi-Fi Direct" }
                            )
                            Log.i(TAG, "WifiNetworkSpecifier ready in ${elapsed}ms: iface=$ifName hasIpv4=$hasIpv4 ssid=$ssid")
                            settled = true
                            promise.resolve(Arguments.createMap().apply {
                                putBoolean("connected", true)
                                putString("interfaceName", ifName)
                                putString("transportLabel", transportLabel.ifEmpty { "Wi-Fi Direct" })
                            })
                        }
                    }
                    mainHandler.post(ipPoll)
                }

                override fun onUnavailable() {
                    LocalNetworkBinder.clearPreferredNetwork()
                    if (!settled) {
                        settled = true
                        promise.reject("ERR_WIFI_SPECIFIER_UNAVAILABLE", "Could not join $ssid")
                    }
                }

                override fun onLost(network: Network) {
                    Log.w(TAG, "Bound local Wi-Fi network lost ($ssid)")
                    LocalNetworkBinder.clearPreferredNetwork()
                    sendEvent("LocalNetworkLost", Arguments.createMap().apply {
                        putString("ssid", ssid)
                        putString("reason", "network_lost")
                    })
                }
            }
            networkCallback = cb
            cm.requestNetwork(request, cb, 30_000)
        } catch (e: Exception) {
            promise.reject("ERR_WIFI_SPECIFIER", e.localizedMessage, e)
        }
    }
```

### 5.5 `LocalHotspot.kt` IP Resolution (`android/app/src/main/java/com/rohan/localshare/bootstrap/LocalHotspot.kt:238-291`)

```kotlin
    private fun findHotspotIp(exclude: Set<String>): String? {
        var best: String? = null
        var bestScore = 0
        val interfaces = try {
            NetworkInterface.getNetworkInterfaces()?.toList() ?: emptyList()
        } catch (e: Exception) {
            Log.w(TAG, "Could not list network interfaces", e)
            return null
        }
        for (ni in interfaces) {
            val name = ni.name.lowercase()
            if (!ni.isUp || ni.isLoopback || EXCLUDED_INTERFACE.containsMatchIn(name)) continue
            val score = when {
                HOTSPOT_INTERFACE.containsMatchIn(name) -> 3
                name.startsWith("wlan") -> 2
                else -> 1
            }
            for (address in ni.inetAddresses) {
                if (address !is Inet4Address || !address.isSiteLocalAddress) continue
                val ip = address.hostAddress ?: continue
                if (ip in exclude) continue
                if (score > bestScore) {
                    best = ip
                    bestScore = score
                }
            }
        }
        return best
    }
```
```kotlin
        private const val IP_WAIT_MS = 8000L
        private val HOTSPOT_INTERFACE = Regex("^(ap|swlan|softap)\\d*")
        private val EXCLUDED_INTERFACE = Regex("^(rmnet|ccmni|dummy|tun|p2p|rndis|lo|v4-|clat|ip6tnl|sit|bt-pan|usb)")
```

### 5.6 `LocalNetworkBinder.kt` Socket-Binding Logic (`android/app/src/main/java/com/rohan/localshare/transfer/LocalNetworkBinder.kt:94-156`)

```kotlin
    private fun resolveNetworkForHost(cm: ConnectivityManager, targetHost: String?): Pair<Network, String>? {
        val targetAddr = if (!targetHost.isNullOrBlank()) {
            try {
                InetAddress.getByName(targetHost) as? Inet4Address
            } catch (_: Exception) {
                null
            }
        } else null

        val pref = preferredNetwork
        if (pref != null) {
            val caps = cm.getNetworkCapabilities(pref)
            if (caps != null && !caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) {
                val lp = cm.getLinkProperties(pref)
                val ifName = lp?.interfaceName ?: preferredInterfaceName
                if (targetAddr == null || isSameSubnet(lp, targetAddr) || isP2pOrHotspotIface(ifName)) {
                    return Pair(pref, ifName)
                }
            }
        }
        ...
    }

    private fun isP2pOrHotspotIface(name: String): Boolean {
        val lower = name.lowercase()
        return lower.startsWith("p2p") || lower.startsWith("ap") || lower.startsWith("swlan") || lower.startsWith("softap")
    }
```

### 5.7 One-Time Upgrade Token Handling (`src/engine/receiveController.js:68-105`)

```js
  registerOneTimeUpgradeToken(token, deviceId, ttlMs = 60000) {
    if (!token || !deviceId) return;
    this.upgradeTokens.set(String(token), {
      deviceId: String(deviceId),
      expiresAt: Date.now() + Math.max(5000, ttlMs)
    });
  }

  _consumeUpgradeToken(token, deviceId) {
    if (!token || !deviceId) return false;
    const entry = this.upgradeTokens.get(String(token));
    if (!entry) return false;
    this.upgradeTokens.delete(String(token));
    if (Date.now() > entry.expiresAt) return false;
    return entry.deviceId === String(deviceId);
  }
```

---

## 6. File Transfer Engine & Data Channel

### 6.1 Transport Selection (`src/engine/sendController.js:230-251`)

```js
  async send(peer, files, options = {}) {
    // Nearby peers have no IP address, so they branch off before the address check.
    if (peer && peer.transport === 'nearby') {
      if (!this.nearby) {
        throw new Error('Offline sharing (Nearby) is not available on this device');
      }
      return this.nearby.send(peer, files);
    }
    if (!peer || !peer.address || !peer.port) {
      throw new Error('Invalid peer target: address and port required');
    }
    if (!files || files.length === 0) {
      throw new Error('No files provided for send operation');
    }

    if (peer.platform === 'localsend' || peer.platform === 'localsend-https') {
      return this._sendLocalSend(peer, files);
    }
    return this._sendNative(peer, files, options);
  }
```

### 6.2 Active Data Channels Compared

| Path | Protocol / Socket | Buffer / Chunk Size | Concurrency | Typical Speed |
|---|---|---|---|---|
| **Same Wi-Fi / Phone↔PC Hotspot** | HTTP (`53318`) or pinned TLS 1.3 (`53329`), OkHttp `BoundSocket` ↔ Java `ServerSocket` | `SO_SNDBUF`/`SO_RCVBUF = 2 MB` (fallback `1 MB`), `IO_BUFFER_BYTES = 1 MB`, `chunkSize = 4 MB` | **4 parallel TCP streams** (`PUT /v1/range`) for files ≥ `10 MB`; single `PUT /v1/stream` otherwise | High speed (full Wi-Fi LAN/SoftAP throughput) |
| **Phone↔Phone Nearby (upgraded)** | `play-services-nearby:19.3.0` `Payload.fromFile(pfd)` | Managed internally by GMS; `COPY_BUFFER = 512 KB` when saving to `Downloads/LocalShare` | Managed by GMS | High speed *only if* `onBandwidthChanged(HIGH)` completes |
| **Phone↔Phone Nearby (un-upgraded fallback)** | Same `Payload.fromFile(pfd)` over Bluetooth (RFCOMM/L2CAP inside GMS) | Managed by GMS | 1 | **~50–150 KB/s** |
| **Phone↔Phone Custom Direct Wi-Fi Upgrade** | `LocalOnlyHotspot` / `WifiP2pManager` + `WifiNetworkSpecifier` + `_sendNative()` HTTP/TLS | Same as LAN (`2 MB` socket, `1 MB` I/O, `4x /v1/range`) | 4 parallel TCP streams | High speed *only if* upgrade + DHCP + `BoundSocket` succeed |

### 6.3 Nearby Sender & Receiver Loops (`src/engine/nearbyController.js:437-481` & `NearbyModule.kt:401-434`, `477-538`)

**Sender loop (`src/engine/nearbyController.js:437-481`):**
```js
  async _sendOneFile(session, desc, source) {
    const prepared = await this.transport.prepareFile(source);
    const payloadId = String(prepared.payloadId);
    const transferWaiter = this._wait(session, `nearby_file_${desc.fileId}`, 0);
    this.outgoingPayloads.set(payloadId, {
      sessionId: session.sessionId,
      endpointId: session.endpointId,
      fileId: desc.fileId,
      fileName: desc.fileName,
      totalBytes: desc.fileSize,
      startedAt: Date.now(),
      bandwidthReported: false,
      waiter: transferWaiter
    });
    session.currentPayloadId = payloadId;

    // Wait briefly for Nearby Connections to upgrade from Bluetooth to Wi-Fi Direct/Hotspot
    // before sending large files so bytes don't start crawling on the slow BT channel.
    const ep = this.endpoints.get(session.endpointId);
    if (this.transport.supportsBandwidthUpgrade && ep && ep.bandwidthQuality !== 'HIGH' && desc.fileSize > 256 * 1024) {
      await this._waitForBandwidthUpgrade(ep, session);
      this._throwIfCancelled(session);
    }

    // Announce before the bytes flow; the receiver tolerates either arrival order.
    await this.transport.sendControl(session.endpointId, encodeControl({
      t: NearbyMessageType.FILE_START,
      sessionId: session.sessionId,
      fileId: desc.fileId,
      payloadId
    }));
    await this.transport.sendPreparedFile(session.endpointId, payloadId);
    await transferWaiter.promise;
    session.currentPayloadId = '';

    const ackWaiter = this._wait(session, `nearby_ack_${desc.fileId}`, kNearbyAckTimeoutMs);
    session.ackWaiters.set(desc.fileId, ackWaiter);
    await this.transport.sendControl(session.endpointId, encodeControl({
      t: NearbyMessageType.FILE_DONE,
      sessionId: session.sessionId,
      fileId: desc.fileId,
      sha256: desc.sha256
    }));
    const ack = await ackWaiter.promise;
    session.ackWaiters.delete(desc.fileId);
    if (!ack.ok) {
      throw new IntegrityCheckFailedError(desc.fileId, desc.sha256, ack.reason || 'remote_mismatch');
    }
  }
```
Notice lines 455–459: `_waitForBandwidthUpgrade()` is called a **second time** here after `_trySendOverDirectWifi()` already returned `false`—adding another 5-second stall per file before pushing the bytes over Bluetooth.

**Nearby native send/save (`NearbyModule.kt:401-434`, `496-526`):**
```kotlin
    @ReactMethod
    fun prepareFile(pathOrUri: String, promise: Promise) {
        try {
            val pfd = openForRead(pathOrUri)
            val payload = Payload.fromFile(pfd)
            val size = pfd.statSize
            outgoing[payload.id] = OutgoingFile(payload, pfd, size)
            val result = Arguments.createMap().apply {
                putString("payloadId", payload.id.toString())
                putDouble("totalBytes", size.toDouble())
            }
            promise.resolve(result)
        } catch (e: Exception) {
            promise.reject("ERR_NEARBY_PREPARE_FILE", e.localizedMessage, e)
        }
    }

    @ReactMethod
    fun sendPreparedFile(endpointId: String, payloadIdStr: String, promise: Promise) {
        val id = payloadIdStr.toLongOrNull()
        val record = id?.let { outgoing[it] }
        if (id == null || record == null) {
            promise.reject("ERR_NEARBY_UNKNOWN_PAYLOAD", "No prepared file for payload $payloadIdStr")
            return
        }
        acquireWifiLock(id)
        client.sendPayload(endpointId, record.payload)
            .addOnSuccessListener { promise.resolve(true) }
            .addOnFailureListener { e ->
                releaseWifiLock(id)
                releaseOutgoing(id)
                promise.reject("ERR_NEARBY_SEND_FILE", describe(e), e)
            }
    }
```
```kotlin
                    openIncoming(record.payload).use { input ->
                        BufferedOutputStream(FileOutputStream(target), COPY_BUFFER).use { out ->
                            val buffer = ByteArray(COPY_BUFFER)
                            while (true) {
                                val read = input.read(buffer)
                                if (read == -1) break
                                out.write(buffer, 0, read)
                                digest.update(buffer, 0, read)
                                size += read
                            }
                            out.flush()
                        }
                    }
```

### 6.4 High-Speed TCP/TLS Sender Loop (`TransferClientModule.kt:329-462`, `690-810`)

- **TLS/HTTP Endpoint Choice (`src/engine/sendController.js:326-330`):**
```js
    const secure = Boolean(peer.securePort && peer.securePort > 0 && peer.fingerprint);
    const certPin = secure ? peer.fingerprint : null;
    const baseUrl = secure
      ? `https://${peer.address}:${peer.securePort}`
      : `${peer.useTls === true ? 'https' : 'http'}://${peer.address}:${peer.port}`;
```
- **Parallel 4-Stream Striping (`TransferClientModule.kt:311-326`, `392-450`):** Enabled when `parallelAllowed && (totalBytes - startOffset) >= 10 MiB` (`PARALLEL_MIN_BYTES = 10L * 1024L * 1024L`, `PARALLEL_STREAMS = 4`). Each stream uses a `BoundSocket` (`LocalNetworkBinder.bindSocket()`), `IO_BUFFER_BYTES = 1 MB`, `SOCKET_BUFFER_BYTES = 2 MB`, `tcpNoDelay = true`, and writes to `PUT /v1/range`. SHA-256 runs concurrently on the 5th thread in `parallelExecutor`.
- **Sequential Stream (`TransferClientModule.kt:748-791`):** Used when `useStream == true` and file < 10 MB; writes the entire remainder in one `PUT /v1/stream` request with `IO_BUFFER_BYTES = 1 MB` while hashing in flight.
- **Chunk Fallback (`TransferClientModule.kt:792-826`):** `PUT /v1/chunk` with `chunkSize = 4 MB` (coerced to `[256 KB, 16 MB]`).

### 6.5 High-Speed TCP/TLS Receiver Loops (`TransferServerModule.kt:351-432`, `1720-1985`)

- Plain HTTP `ServerSocket` on `53318` (`SO_RCVBUF = 2 MB`, fallback `1 MB`, `reuseAddress = true`) and TLS `ServerSocket` on `53329` via `EphemeralCertModule.createServerSocket(SECURE_PORT)`.
- Thread pool: `Executors.newFixedThreadPool(16)`.
- Per-socket tuning (`handleClient`): `tcpNoDelay = true`, `keepAlive = true`, `soTimeout = 120_000`, `receiveBufferSize = 2 MB`, `sendBufferSize = 2 MB`, `BufferedInputStream(512 KB)`, `BufferedOutputStream(128 KB)`.
- **`PUT /v1/range` (`TransferServerModule.kt:1720-1780`):** Reads with `ByteArray(1 MB)` → `ByteBuffer.allocateDirect(1 MB)` → `RandomAccessFile.channel.write(directBuf, writePos)` at `x-offset`.
- **`PUT /v1/stream` (`TransferServerModule.kt:1782-1869`):** Reads with `ByteArray(1 MB)` → `BufferedOutputStream(FileOutputStream(partFile), 1 MB)` while hashing SHA-256 in flight.
- **`PUT /v1/chunk` (`TransferServerModule.kt:1871-1980`):** Streams into `ChunkEngine.writeChunkFromStream()` (`256 KB` buffer).

---

## 7. Current Logs, Errors & Suspected Bottlenecks

### 7.1 Places Where Bluetooth Carries File Payloads (Instead of Metadata/Signaling Only)

There is **no** raw `BluetoothSocket` / `RFCOMM` file transfer code written in this repo. Instead, Bluetooth payload transfers happen **inside Google Play Services Nearby Connections (`NearbyModule.kt`)**:
1. `src/engine/nearbyController.js:393-404` — when `ep.bandwidthQuality !== 'HIGH'` after 5 s AND `_trySendOverDirectWifi()` returns `false`, `send()` calls `this._sendOneFile(session, desc, source)`.
2. `src/engine/nearbyController.js:455-469` — `_sendOneFile()` calls `this.transport.sendPreparedFile(session.endpointId, payloadId)` even when `ep.bandwidthQuality !== 'HIGH'`, pushing the entire `Payload.fromFile(pfd)` over Nearby's Bluetooth link (~50–150 KB/s).
3. `src/engine/nearbyController.js:713-715` — `_onBandwidthChanged()` ignores `quality === 'MEDIUM'` when updating `onPeerBandwidth()`, and `send()` treats anything other than `'HIGH'` as slow/un-upgraded.

### 7.2 Ranked Suspected Bottlenecks & Bugs

| Severity | Location | Exact Issue |
|---|---|---|
| **Critical** | `src/engine/nearbyController.js:54`, `381`, `457` | `BANDWIDTH_UPGRADE_WAIT_MS = 5000` is too short for GMS Wi-Fi Direct / SoftAP upgrades. Also called twice (in `send()` and again in `_sendOneFile()`), stalling per file before sending over BT. |
| **Critical** | `src/engine/nearbyController.js:392-397`, `990-1068` & `WifiDirectModule.kt:447-479` | Starts `LocalOnlyHotspot` / `WifiP2pManager` **while Nearby Connections (`setDisruptiveUpgrade(true)`) is still connected** and racing for the same Wi-Fi chip. Never pauses/disconnects Nearby's upgrade first. |
| **Critical** | `android/app/src/main/java/com/rohan/localshare/nearby/NearbyModule.kt:89-103`, `166-194`, `868` | `watchdogRunnable` re-invokes `startAdvertising()` + `startDiscovery()` every `30_000 ms` whenever `wifiLockHolders` is empty — which includes the entire connection, approval, bandwidth-wait, and Wi-Fi Direct upgrade phase! |
| **Critical** | `src/engine/nearbyController.js:1044-1056` | Silent fallback to Bluetooth on **any** Direct Wi-Fi upgrade failure (even mid-transfer failure or a multi-GB file), with no user prompt to retry Wi-Fi Direct or abort. |
| **High** | `android/app/src/main/java/com/rohan/localshare/discovery/WifiDirectModule.kt:555-577` & `LocalNetworkBinder.kt:94-156` | `connectToLocalWifi()` resolves `connected: true` after `DHCP_WAIT_TIMEOUT_MS = 5_000L` even when `hasIpv4 == false`. Combined with `LocalNetworkBinder.isP2pOrHotspotIface()` not matching `wlan0` (typical client iface for `LocalOnlyHotspot`), `BoundSocket` can miss the hotspot `Network` binding and fail the 2-second `_postSessionRequest` retry window. |
| **High** | `android/app/src/main/java/com/rohan/localshare/nearby/NearbyModule.kt:267-271` vs `345-348` | `setDisruptiveUpgrade(true)` is set on `ConnectionOptions` (`requestConnection`, sender side only), **not** configured on `AdvertisingOptions` (`startAdvertising`, receiver side). |
| **High** | `android/app/src/main/java/com/rohan/localshare/bootstrap/LocalHotspot.kt:238-265`, `314-315` | `EXCLUDED_INTERFACE` excludes `p2p`, and `findHotspotIp()` relies on interface name heuristics (`ap`/`swlan`/`softap`/`wlan`) minus `stationAddresses()`. Fails with `ERR_HOTSPOT_NO_IP` on OEMs using unexpected hotspot interface names or dual-STA routing. |
| **High** | `src/engine/receiveController.js:68-83` | One-time `upgradeToken` expires in 60 s (tight if `WifiNetworkSpecifier` dialog + DHCP is slow) and is deleted on first read even if a handshake attempt is retried. |
| **Medium** | `src/utils/permissions.js:133-137` | `requestDiscoveryPermissions()` logs results and unconditionally returns `true`, hiding denied `NEARBY_WIFI_DEVICES` / `ACCESS_FINE_LOCATION` permissions that break Wi-Fi Direct and Nearby upgrades. |
| **Medium** | `app.json:33-57` vs `AndroidManifest.xml:9` | `CHANGE_WIFI_STATE` (and `POST_PROMOTED_NOTIFICATIONS`, `SYSTEM_ALERT_WINDOW`, `MANAGE_EXTERNAL_STORAGE`, `FOREGROUND_SERVICE_CONNECTED_DEVICE`) exist in `AndroidManifest.xml` but are missing from `app.json`. |
| **Medium** | `src/engine/nearbyController.js:1061-1067` | Sends `CANCEL {reason: 'direct_wifi_done'}` in `finally`, immediately destroying the Wi-Fi Direct/Hotspot group after one batch even for back-to-back transfers. |
| **Medium** | `src/engine/LocalShareNode.js:1271-1287` | `_exitTransferRadioQuiet()` resumes mDNS (and standalone BLE if Nearby is off), but does **not** resume `p2pResumePeerDiscovery()` or ensure Nearby advertising/discovery restarted. |
| **Medium** | `android/app/src/main/java/com/rohan/localshare/crypto/EphemeralCertModule.kt:95-114` | TLS `ServerSocket` on `53329` does not set `receiveBufferSize` before `bind()` (unlike plain HTTP `ServerSocket` on `53318`). |
| **Low** | `android/app/src/main/java/com/rohan/localshare/transfer/TransferServerModule.kt:2500` | `sendJsonResponse()` uses `"Error"` as HTTP reason phrase for all status codes except `200` and `404`. |
| **Low** | `src/engine/nearbyController.js:1095` | `upgradeToken` is built with `Math.random()` instead of CSPRNG. |
| **Low** | `android/app/build.gradle:35-50` | `release` build uses `debug.keystore` and `minifyEnabled false`. |

### 7.3 `TODO`/`FIXME` Markers & Silent Empty `catch` Blocks

- **`TODO` / `FIXME` / `HACK` / `XXX` count in networking layer:** **0** matches across `android/app/src/main/java`, `src/engine`, `src/native`, `src/utils`, `desktop/engine`, and `nodejs-assets/nodejs-project`.
- **Empty `catch (_: Exception) {}` blocks found in Android native code:**
  - `android/app/src/main/java/com/rohan/localshare/storage/StorageModule.kt:397`
  - `android/app/src/main/java/com/rohan/localshare/transfer/TransferClientModule.kt:229` (`call.cancel()`)
  - `android/app/src/main/java/com/rohan/localshare/transfer/TransferClientModule.kt:325` (`pfd.close()`)
  - `android/app/src/main/java/com/rohan/localshare/transfer/TransferClientModule.kt:1076` (`MediaScannerConnection.scanFile`)
  - `android/app/src/main/java/com/rohan/localshare/transfer/TransferClientModule.kt:1184` (`call.cancel()`)
  - `android/app/src/main/java/com/rohan/localshare/transfer/TransferServerModule.kt:232` (`loadPersistedTokens`)
  - `android/app/src/main/java/com/rohan/localshare/transfer/TransferServerModule.kt:240` (`persistTokens`)
  - `android/app/src/main/java/com/rohan/localshare/transfer/TransferServerModule.kt:359` (`existing?.close()`)
  - `android/app/src/main/java/com/rohan/localshare/transfer/TransferServerModule.kt:368` (`sock.receiveBufferSize` fallback)
  - `android/app/src/main/java/com/rohan/localshare/transfer/TransferServerModule.kt:472` (`sock.close()`)
  - `android/app/src/main/java/com/rohan/localshare/transfer/TransferServerModule.kt:1395` (`socket.receiveBufferSize`/`sendBufferSize` fallback)
  - `android/app/src/main/java/com/rohan/localshare/transfer/TransferServerModule.kt:2035` (`MediaScannerConnection.scanFile`)
- **Silent exception-returning fallbacks (not empty, but hide root causes):**
  - `EphemeralCertModule.kt:111-113`: `createServerSocket()` returns `null` on any exception (silently drops TLS).
  - `TransferServerModule.kt:434-436`: swallows TLS listener startup failure (`// TLS is optional`).
  - `WifiDirectModule.kt:336-339`, `419-420`, `501-503`: `removeGroup` / `stopPeerDiscovery` swallow exceptions.
  - `NearbyModule.kt:183-189`, `207-215`: silently defaults `bluetoothOn`/`locationOn` to `false` on exception.

### 7.4 Hardcoded Networking Constants

| Constant | Value | File |
|---|---|---|
| `kDefaultPort` | `53318` (fallback `53328`) | `src/utils/protocol.js`, `LocalShareNode.js` |
| `SECURE_PORT` | `53329` | `TransferServerModule.kt:2514` |
| `kLocalSendPort` | `53317` | `src/utils/protocol.js` |
| `MULTICAST_GROUP` / `DISCOVERY_PORT` | `239.255.77.77` / `53321` | `UdpDiscoveryBeacon.kt:228-229` |
| `SERVICE_ID` (Nearby) | `"com.rohan.localshare"` | `NearbyModule.kt:860` |
| `STRATEGY` (Nearby) | `Strategy.P2P_POINT_TO_POINT` | `NearbyModule.kt:863` |
| `BANDWIDTH_UPGRADE_WAIT_MS` | `5000` ms | `nearbyController.js:54` |
| `DIRECT_WIFI_UPGRADE_MIN_BYTES` | `262144` (256 KiB) | `nearbyController.js:55` |
| `DIRECT_WIFI_UPGRADE_TIMEOUT_MS` | `25000` ms | `nearbyController.js:56` |
| `DISCOVERY_WATCHDOG_MS` | `30000` ms | `NearbyModule.kt:868` |
| `DHCP_WAIT_TIMEOUT_MS` | `5000` ms | `WifiDirectModule.kt:689` |
| `GROUP_READY_TIMEOUT_MS` | `6000` ms | `WifiDirectModule.kt:687` |
| `IP_WAIT_MS` (`LocalHotspot`) | `8000` ms | `LocalHotspot.kt:313` |
| `MAX_SERVICE_DATA_BYTES` (BLE) | `10` bytes | `BleDiscoveryModule.kt:294` |
| `SOCKET_BUFFER_BYTES` | `2097152` (2 MiB) | `TransferClientModule.kt:1165` |
| `PARALLEL_MIN_BYTES` / `PARALLEL_STREAMS` | `10 MiB` / `4` | `TransferClientModule.kt:1168-1169` |
| `STALL_WATCHDOG_TIMEOUT_MS` | `18000` ms | `TransferClientModule.kt:1170` |
| Fallback P2P GO IP | `"192.168.49.1"` | `WifiDirectModule.kt:310`, `nearbyController.js:1113` |
