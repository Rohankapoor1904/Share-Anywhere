# LocalShare Documentation

Authoritative documentation for **LocalShare**: a serverless cross-platform local file sharing app built on React Native + Expo (JavaScript/JSX), Kotlin Android native modules, and embedded Node.js gateway.

> **Current implementation:** plaintext HTTP (no TLS), mDNS/subnet discovery, and a BLE
> module that is not yet usable for transfers. See the session handoff for verified state
> and open P0 work.

## Table of Contents
- [Session Handoff (resume here)](audit/SESSION_HANDOFF.md)
- [Architecture Overview](architecture/overview.md)
- [Audit & Change Log](audit/change_log.md)
- [Anti-Fake Contract Compliance](../AI_BUILD_SPEC%20(1).md#3-anti-fake-contract-most-important-section)
- [Protocol Specifications](../AI_BUILD_SPEC%20(1).md#6-wire-protocol-native-tls--implement-exactly)

## Directory Structure
- `docs/architecture/` - System architecture, data flow, protocols, security model.
- `docs/audit/` - Cause-level and line-level audit trails of all modifications.
- `docs/features/` - Detailed specifications of individual modules and screens.

