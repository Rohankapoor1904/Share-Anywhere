# Dynamic Island / Live Alerts Technical Briefing Report

**Date:** 2026-12-30  
**Project:** LocalShare (`com.rohan.localshare`, v1.2.84)  
**Scope:** Root-cause briefing for why the Dynamic Island / Live Alerts capsule bar is not displaying on Android despite enabling Live Alerts in system settings.  
**Code Changes:** None (inspection & briefing only).

---

## 1. Implementation Approach & Architecture

- **Mechanism Used:** **Android 16+ Live Updates / Promoted Ongoing Notification** (standard OS status-bar / Live Alerts capsule API).
  - There is **no** `WindowManager` system overlay (`TYPE_APPLICATION_OVERLAY`).
  - There is **no** `AccessibilityService` overlay.
  - There is **no** in-app floating Dynamic Island view.
- **UI Toolkit:** Native Android **`android.app.Notification.Builder`** on API 26+ (with `androidx.core.app.NotificationCompat.Builder` fallback on API 24–25). Not Jetpack Compose, XML custom views, Flutter, or React Native.
- **Host Component:** Built inside `NotificationHelper` (`object`) and posted by **`TransferForegroundService`** (`Service`) via `startForeground(NOTIFICATION_ID, notification, type)` and `NotificationManagerCompat.notify(NOTIFICATION_ID, notification)`.

---

## 2. Permissions & Manifest Configuration

From `android/app/src/main/AndroidManifest.xml`:

- **Permissions declared for notifications / foreground service:**
  - `android.permission.FOREGROUND_SERVICE`
  - `android.permission.FOREGROUND_SERVICE_CONNECTED_DEVICE`
  - `android.permission.FOREGROUND_SERVICE_DATA_SYNC`
  - `android.permission.WAKE_LOCK`
  - `android.permission.POST_NOTIFICATIONS`
  - `android.permission.POST_PROMOTED_NOTIFICATIONS` *(Android 16+ API 36)*
- **Not declared / not requested:**
  - `SYSTEM_ALERT_WINDOW` (`Settings.canDrawOverlays(context)`)
  - `BIND_ACCESSIBILITY_SERVICE`
- **Service declaration:**
  ```xml
  <service
      android:name=".service.TransferForegroundService"
      android:foregroundServiceType="connectedDevice|dataSync"
      android:exported="false" />
  ```
- **Runtime FGS type selection (`TransferForegroundService.resolveForegroundServiceType()`):**
  - On API 34+, uses `FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE | FOREGROUND_SERVICE_TYPE_DATA_SYNC` if `CHANGE_WIFI_STATE` or `CHANGE_NETWORK_STATE` is granted; otherwise falls back to `FOREGROUND_SERVICE_TYPE_DATA_SYNC`.
- **SDK levels (`android/build.gradle`):**
  - `minSdkVersion = 24`
  - `compileSdkVersion = 34`
  - `targetSdkVersion = 34`

---

## 3. WindowManager & Cutout / Status Bar LayoutParams

**Not applicable.** No `WindowManager` or `WindowManager.LayoutParams` (`type`, `flags`, `gravity`, `x`, `y`, `width`, `height`, `layoutInDisplayCutoutMode`) are used anywhere in the repository.

Capsule / chip visibility is governed entirely by the **Notification Channel + Notification Builder** configuration:

| Property | Value |
| :--- | :--- |
| Channel ID | `localshare_transfers_live_v3` |
| Channel Importance | `NotificationManager.IMPORTANCE_DEFAULT` |
| Sound / Vibration / Badge | `setSound(null, null)`, `enableVibration(false)`, `setShowBadge(false)` |
| Lockscreen Visibility | `Notification.VISIBILITY_PUBLIC` |
| Notification ID | `53319` (terminal summary: `53320`, incoming request: `53400 + hash`) |
| Category | `Notification.CATEGORY_PROGRESS` |
| Ongoing / Alert Once / Colorized | `setOngoing(true)`, `setOnlyAlertOnce(true)`, `setColorized(false)` |
| Progress | `setProgress(100, clamped, false)` *(always determinate)* |
| Small Icon | `android.R.drawable.stat_sys_download` *(system drawable)* |
| Promotion Extras | `android.requestPromotedOngoing = true`, `android.shortCriticalText = "<clamped>%"` |
| API 36 Reflection Calls | `setShortCriticalText(CharSequence)`, `setRequestPromotedOngoing(boolean)`, `android.app.Notification$ProgressStyle` (`setProgress`, `setStyledByProgress`) |

---

## 4. Trigger Conditions & Lifecycle

- **Exact Trigger:**
  1. `EngineEventType.TRANSFER_QUEUED` in `src/engine/LocalShareNode.js` calls `NativeBridge.startForegroundService(title, content)` → `context.startForegroundService(intent)` → `TransferForegroundService.onStartCommand()` → `startForeground(53319, notification, type)`.
  2. `EngineEventType.TRANSFER_PROGRESS` in `src/engine/LocalShareNode.js` calls `_updateProgressNotification()` (throttled to `>= 450ms` or `>= 3%` delta, always on `100%`) → `NativeBridge.updateForegroundProgress(...)` → `NotificationManagerCompat.notify(53319, notification)`.
  3. On `TRANSFER_COMPLETED` / `TRANSFER_FAILED`, `showTerminalNotification()` stops the foreground service, cancels ID `53319`, and posts dismissible summary ID `53320`. On `TRANSFER_CANCELLED`, `clearAllNotifications()` stops the foreground service and clears all tracked notification IDs.
- **Silent Guards That Can Return Early:**
  1. `TransferForegroundServiceModule.updateProgress()` returns early (`progress_skipped_stopped`) if `!TransferForegroundService.isServiceRunning`.
  2. `updateProgress()` returns early (`progress_skipped`) if `!NotificationHelper.canPostNotifications(context)` (`POST_NOTIFICATIONS` denied on Android 13+).
  3. All four Android 16 reflection calls (`setShortCriticalText`, `setRequestPromotedOngoing`, `Notification$ProgressStyle`, `hasPromotableCharacteristics`) are wrapped in empty `catch (_: Exception) {}` blocks — any missing method, wrong signature, or validation exception (e.g. `ProgressStyle` without segments) is silently swallowed.
  4. `TransferForegroundService.onStartCommand()` only calls `NotificationManagerCompat.notify(53319, notification)` when `progress >= 0`; the initial `TRANSFER_QUEUED` intent omits `progress` (defaults to `-1`, so `startForeground()` posts with `clamped = 0` and skips the extra `notify()`).
  5. `compileSdkVersion = 34` and `targetSdkVersion = 34` (Android 14) instead of API 36 (Android 16) — OEM Live Updates promotion may require `targetSdk >= 35/36` or official SDK 36 APIs.
- **Compose in Service:** Not applicable (no `ComposeView` used).

---

## 5. Error Handling & Visibility Checks

- **Swallowed Exceptions:**
  - `NotificationHelper.kt` lines 148–170 catch `Exception` with empty blocks around:
    - `setShortCriticalText(CharSequence)`
    - `setRequestPromotedOngoing(Boolean)`
    - `android.app.Notification$ProgressStyle` (`newInstance`, `setProgress`, `setStyledByProgress`, `setStyle`)
    - `hasPromotableCharacteristics()`
  - `TransferForegroundService.onStartCommand()` catches `Exception` around `startForeground()`, logs `Log.w`, and retries with `FOREGROUND_SERVICE_TYPE_DATA_SYNC`.
  - `TransferForegroundServiceModule.startService()` catches `Exception`, logs `Log.w`, and emits `ServiceState = "start_failed"`.
  - No `windowManager.addView(...)` exists, so `BadTokenException` does not apply.
- **View Visibility / Alpha / Dimensions / Background Color:** Not applicable (capsule is OS-rendered, not an app-owned `View`). Note `setColorized(false)` and `android.R.drawable.stat_sys_download` are used.

---

## 6. Relevant Files & Exact Code Snippet

### Involved Files
- `android/app/src/main/java/com/rohan/localshare/service/NotificationHelper.kt`
- `android/app/src/main/java/com/rohan/localshare/service/TransferForegroundService.kt`
- `android/app/src/main/AndroidManifest.xml`
- `android/build.gradle`
- `src/engine/LocalShareNode.js`
- `src/native/NativeBridge.js`

### Notification Builder Code (`NotificationHelper.kt`, lines 106–171)

```kotlin
fun buildOngoingTransferNotification(
    context: Context,
    title: String,
    content: String,
    progress: Int,
    includeCancelAction: Boolean = true
): Notification {
    ensureChannels(context)
    val clamped = if (progress in 0..100) progress else 0
    val chipText = "$clamped%"
    val launchIntent = buildLaunchIntent(context)
    val cancelPendingIntent = if (includeCancelAction) buildCancelActionPendingIntent(context) else null

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        val nativeBuilder = Notification.Builder(context, CHANNEL_ID)
            .setContentTitle(title)
            .setContentText(content)
            .setSmallIcon(android.R.drawable.stat_sys_download)
            .setCategory(Notification.CATEGORY_PROGRESS)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setColorized(false)
            .setProgress(100, clamped, false)
            .setExtras(android.os.Bundle().apply {
                putBoolean("android.requestPromotedOngoing", true)
                putString("android.shortCriticalText", chipText)
            })

        launchIntent?.let { nativeBuilder.setContentIntent(it) }

        if (cancelPendingIntent != null) {
            val icon = android.graphics.drawable.Icon.createWithResource(
                context,
                android.R.drawable.ic_menu_close_clear_cancel
            )
            nativeBuilder.addAction(Notification.Action.Builder(icon, "Cancel", cancelPendingIntent).build())
        }

        try {
            val setShort = nativeBuilder.javaClass.getMethod("setShortCriticalText", CharSequence::class.java)
            setShort.invoke(nativeBuilder, chipText)
        } catch (_: Exception) {}

        try {
            val setPromoted = nativeBuilder.javaClass.getMethod("setRequestPromotedOngoing", Boolean::class.javaPrimitiveType)
            setPromoted.invoke(nativeBuilder, true)
        } catch (_: Exception) {}

        try {
            val styleCls = Class.forName("android.app.Notification\$ProgressStyle")
            val style = styleCls.getDeclaredConstructor().newInstance()
            styleCls.getMethod("setProgress", Int::class.javaPrimitiveType).invoke(style, clamped)
            styleCls.getMethod("setStyledByProgress", Boolean::class.javaPrimitiveType).invoke(style, true)
            nativeBuilder.setStyle(style as Notification.Style)
        } catch (_: Exception) {}

        val built = nativeBuilder.build()
        try {
            val hasPromo = built.javaClass.getMethod("hasPromotableCharacteristics").invoke(built)
            Log.d(TAG, "Built live transfer notif progress=$clamped% chip=$chipText promotable=$hasPromo")
        } catch (_: Exception) {}
        return built
    }
    // ... API 24-25 NotificationCompat.Builder fallback
}
```

---

## Likely Root Causes Summary

1. **No `WindowManager` overlay exists** — capsule display depends 100% on Android 16+ Live Updates / OEM Live Alerts promotion.
2. **Swallowed reflection exceptions** — failures in `setShortCriticalText`, `setRequestPromotedOngoing`, `Notification$ProgressStyle` (e.g., missing `Segment` entries on API 36), and `hasPromotableCharacteristics()` are hidden by empty `catch (_: Exception) {}` blocks.
3. **`compileSdkVersion = 34` / `targetSdkVersion = 34`** — older target SDK without compile-time API 36 Live Updates bindings.
4. **System small icon (`android.R.drawable.stat_sys_download`)** instead of an app monochrome icon, and promotion diagnostics are only written to `Log.d` rather than surfaced inside `TelemetryHud`.
