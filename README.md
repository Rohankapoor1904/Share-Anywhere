# LocalShare

LocalShare is a cross-platform, serverless local file sharing app built with React Native + Expo, Kotlin Android native modules, and an embedded Node.js gateway.

> **Current implementation status:** transfers use plaintext HTTP, not TLS. BLE discovery
> is present in native code but is not currently usable for transfers. Android has no
> LocalSend receive endpoints. iOS receive support is not implemented. See
> `docs/audit/SESSION_HANDOFF.md` for verified state and open work.

## Features
- **LAN Direct Sharing**: Zero-cloud, direct peer-to-peer file transfer over Wi-Fi/LAN.
  Transport is currently plaintext HTTP; session tokens, SHA-256, and TOFU fingerprint
  checks provide integrity/authentication but not confidentiality.
- **mDNS & Subnet Discovery**: Real-time mDNS advertising plus active subnet probing.
  The BLE module exists but peers without a routable IP are hidden.
- **Anti-Tamper & Security**: Ephemeral keypair fingerprint, TOFU trust store, SHA-256
  verification, and constant-time 6-digit PIN verification. There is no TLS server.
- **Resumable Chunk Transfers**: Streaming chunk transfers (`.localshare.part`) with hash-verified resume.
- **LocalSend v2.2 Interop**: Desktop can send/receive; Android is currently send-only.
- **Adaptive Cross-Platform UI**: Android and desktop are implemented. iOS receive is not
  implemented; iOS is not currently a supported transfer target.
- **Pure Standalone Windows Desktop App**: Native Windows desktop application with drag-and-drop file sharing, native Windows Explorer integration, and standalone packaging into `LocalShare.exe`.

## Quick Start & Running

### Windows PC Desktop
- **Standalone Executable**: Double-click `dist/LocalShare-win32-x64/LocalShare.exe`
- **1-Click Batch Launcher**: Run `.\LocalShare-PC.bat`
- **Development Mode**: `npm run desktop`
- **Compile Standalone Binary**: `npm run desktop:build` (or run `.\build_pc.ps1`)

### Android Mobile
- **Physical Phone APK (arm64-v8a)**: `android/app/build/outputs/apk/release/app-arm64-v8a-release.apk`
- **Emulator / Windows Subsystem for Android (x86_64)**: `android/app/build/outputs/apk/release/app-x86_64-release.apk`
- **Universal APK**: `android/app/build/outputs/apk/release/app-universal-release.apk`
- **Build APKs**: Run `.\build_release.ps1`

## Documentation
See [docs/README.md](docs/README.md) for full architectural documentation and [docs/audit/change_log.md](docs/audit/change_log.md) for audit logs.

