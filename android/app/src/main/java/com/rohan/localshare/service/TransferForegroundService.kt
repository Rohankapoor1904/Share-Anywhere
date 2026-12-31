package com.rohan.localshare.service

import android.app.Service
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.util.Log
import androidx.core.app.NotificationManagerCompat
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.rohan.localshare.storage.ClipboardSyncState
import com.rohan.localshare.transfer.TransferClientModule

/**
 * Android Foreground Service maintaining CPU WakeLock, low-latency WifiLock,
 * Android 16 Live Updates notification, and the universal WindowManager Dynamic Island overlay.
 */
class TransferForegroundService : Service() {

    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var overlayManager: DynamicIslandOverlayManager? = null
    private var wifiNetworkCallback: ConnectivityManager.NetworkCallback? = null
    @Volatile private var isTransferModeActive = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        isServiceRunning = true
        activeServiceRef = this
        NotificationHelper.ensureChannels(this)

        pendingTerminalOverlay?.dismissImmediately()
        pendingTerminalOverlay = null

        overlayManager = DynamicIslandOverlayManager(this) {
            handleCancelRequested("overlay_cancel")
        }

        // Battery discipline: Companion Mode does NOT hold a permanent idle CPU WakeLock.
        // Locks are acquired on-demand only during MODE_TRANSFER or active HTTP/clipboard work.
        registerWifiReconnectCallback()
    }

    private fun registerWifiReconnectCallback() {
        if (wifiNetworkCallback != null) return
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
        val req = NetworkRequest.Builder()
            .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
            .build()
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                Log.i(TAG, "Wi-Fi available in background; triggering discovery re-announce")
                onNetworkReconnectedCallback?.invoke()
            }
        }
        try {
            cm.registerNetworkCallback(req, cb)
            wifiNetworkCallback = cb
        } catch (e: Exception) {
            Log.w(TAG, "Failed registering Wi-Fi reconnect callback: ${e.message}")
        }
    }

    private fun unregisterWifiReconnectCallback() {
        val cb = wifiNetworkCallback ?: return
        wifiNetworkCallback = null
        try {
            val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            cm?.unregisterNetworkCallback(cb)
        } catch (e: Exception) {
            Log.w(TAG, "Failed unregistering Wi-Fi reconnect callback: ${e.message}")
        }
    }

    private fun handleCancelRequested(reason: String) {
        Log.i(TAG, "Transfer cancel triggered ($reason)")
        TransferClientModule.cancelAllActive()
        activeModuleRef?.emitCancelRequested()
        teardownAndStop(reason)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action
        if (action == NotificationHelper.ACTION_CANCEL_TRANSFER) {
            handleCancelRequested("user_notification_cancel")
            return START_NOT_STICKY
        }

        if (action == ACTION_STOP_COMPANION || action == ACTION_KEEPALIVE_STOP) {
            activeKeepAlivePeerName = null
            if (action == ACTION_STOP_COMPANION) {
                ClipboardSyncState.setCompanionEnabled(this, false)
            }
            if (!isTransferModeActive) {
                teardownAndStop(if (action == ACTION_STOP_COMPANION) "user_stop_companion" else "keepalive_stopped")
            }
            return START_NOT_STICKY
        }

        if (action == ACTION_KEEPALIVE_START) {
            if (isTransferModeActive) {
                return START_STICKY
            }
            val peerName = intent.getStringExtra("peerName") ?: "paired device"
            activeKeepAlivePeerName = peerName
            // Companion mode: do NOT hold a permanent idle CPU WakeLock; use connectedDevice FGS type.
            releaseServiceLocks()
            val keepAliveNotif = NotificationHelper.buildKeepAliveNotification(this, peerName)
            startForegroundSafe(
                NotificationHelper.KEEPALIVE_NOTIFICATION_ID,
                keepAliveNotif,
                companionOnly = true
            )
            return START_STICKY
        }

        // Null intent means START_STICKY restarted the service after OS reclaim -> resume Companion Mode.
        if (intent == null) {
            if (ClipboardSyncState.isCompanionEnabled(this)) {
                val peerName = activeKeepAlivePeerName
                    ?: ClipboardSyncState.getActivePeers(this).firstOrNull()?.displayName
                    ?: "paired device"
                activeKeepAlivePeerName = peerName
                releaseServiceLocks()
                val keepAliveNotif = NotificationHelper.buildKeepAliveNotification(this, peerName)
                startForegroundSafe(
                    NotificationHelper.KEEPALIVE_NOTIFICATION_ID,
                    keepAliveNotif,
                    companionOnly = true
                )
                return START_STICKY
            }
            teardownAndStop("sticky_restart_disabled")
            return START_NOT_STICKY
        }

        isTransferModeActive = true
        ensureAndRenewServiceLocks()

        val title = intent.getStringExtra("title") ?: "LocalShare Transfer"
        val content = intent.getStringExtra("content") ?: "Transferring files over local network..."
        val progress = intent.getIntExtra("progress", -1)

        val notification = NotificationHelper.buildOngoingTransferNotification(
            this,
            title,
            content,
            progress,
            includeCancelAction = true
        )

        startForegroundSafe(NOTIFICATION_ID, notification, companionOnly = false)
        NotificationHelper.lastTeardownStatus = "Active"

        if (progress >= 0 && NotificationHelper.canPostNotifications(this)) {
            try {
                NotificationManagerCompat.from(this).notify(NOTIFICATION_ID, notification)
            } catch (e: SecurityException) {
                Log.w(TAG, "notify skipped due to missing POST_NOTIFICATIONS: ${e.message}")
            }
        }

        updateOverlayIfNeeded(this, title, content, progress)
        return START_NOT_STICKY
    }

    private fun startForegroundSafe(
        notificationId: Int,
        notification: android.app.Notification,
        companionOnly: Boolean = false
    ) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                val type = resolveForegroundServiceType(companionOnly)
                startForeground(notificationId, notification, type)
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val type = if (companionOnly) {
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE
                } else {
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
                }
                startForeground(notificationId, notification, type)
            } else {
                startForeground(notificationId, notification)
            }
        } catch (e: Exception) {
            Log.w(TAG, "startForeground failed (fallback attempt): ${e.message}")
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                try {
                    startForeground(
                        notificationId,
                        notification,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
                    )
                } catch (inner: Exception) {
                    Log.e(TAG, "Fallback startForeground failed: ${inner.message}", inner)
                }
            }
        }
    }

    fun markTransferEndedReturnToKeepAlive() {
        isTransferModeActive = false
        releaseServiceLocks()
        val peerName = activeKeepAlivePeerName
        if (!peerName.isNullOrBlank() && ClipboardSyncState.isCompanionEnabled(this)) {
            NotificationHelper.cancelTransferNotification(this, "returned_to_keepalive")
            val keepAliveNotif = NotificationHelper.buildKeepAliveNotification(this, peerName)
            startForegroundSafe(
                NotificationHelper.KEEPALIVE_NOTIFICATION_ID,
                keepAliveNotif,
                companionOnly = true
            )
        }
    }

    fun updateOverlayIfNeeded(
        context: Context,
        title: String,
        content: String,
        progress: Int,
        fileName: String = "",
        detailText: String = "",
        speedText: String = "",
        etaText: String = ""
    ) {
        val manager = overlayManager ?: return
        val mode = getSavedIslandMode(context)
        val direction = if (title.contains("Receiv", ignoreCase = true)) "receive" else "send"
        val canOverlay = manager.canDrawOverlays()
        val osPromoted = NotificationHelper.canPostPromotedNotifications(context) &&
            NotificationHelper.isTransferNotificationActuallyPromoted(context)

        val shouldShow = when (mode) {
            MODE_OFF -> false
            MODE_ALWAYS_OVERLAY -> canOverlay
            else -> canOverlay && !osPromoted
        }

        if (shouldShow) {
            if (fileName.isNotEmpty() || detailText.isNotEmpty() || speedText.isNotEmpty() || etaText.isNotEmpty()) {
                manager.showOrUpdateRich(title, fileName, detailText, progress, direction, speedText, etaText)
            } else {
                manager.showOrUpdate(title, content, progress, direction)
            }
            lastActiveMode = "CUSTOM_OVERLAY"
        } else {
            if (manager.isOverlayVisible()) {
                manager.dismissImmediately()
            }
            lastActiveMode = if (osPromoted) "OS_LIVE_UPDATE" else "NOTIFICATION_ONLY"
        }
    }

    fun showOverlayTerminal(success: Boolean, label: String) {
        val manager = overlayManager ?: return
        pendingTerminalOverlay = manager
        manager.showTerminal(success, label) {
            if (pendingTerminalOverlay === manager) {
                pendingTerminalOverlay = null
            }
        }
    }

    fun dismissOverlayNow() {
        overlayManager?.dismissImmediately()
    }

    fun getOverlayLastError(): String? = overlayManager?.lastError

    private fun resolveForegroundServiceType(companionOnly: Boolean = false): Int {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            return if (companionOnly) {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE
            } else {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            }
        }
        val hasConnectedDevicePrereq =
            checkSelfPermission(android.Manifest.permission.CHANGE_WIFI_STATE) == PackageManager.PERMISSION_GRANTED ||
                checkSelfPermission(android.Manifest.permission.CHANGE_NETWORK_STATE) == PackageManager.PERMISSION_GRANTED
        // Companion mode MUST use connectedDevice only (avoiding Android 15+ dataSync 6h/24h timeout).
        if (companionOnly && hasConnectedDevicePrereq) {
            return ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE
        }
        return if (hasConnectedDevicePrereq) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE or ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
        } else {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
        }
    }

    private fun ensureAndRenewServiceLocks() {
        try {
            val wl = wakeLock ?: (getSystemService(Context.POWER_SERVICE) as? PowerManager)
                ?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "LocalShare:TransferServiceWakeLock")
                ?.apply { setReferenceCounted(false) }
                ?.also { wakeLock = it }
            wl?.acquire(LOCK_TIMEOUT_MS)
        } catch (e: Exception) {
            Log.w(TAG, "WakeLock renew failed: ${e.message}")
        }
        try {
            val wfl = wifiLock ?: run {
                val wifiManager = applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
                val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    WifiManager.WIFI_MODE_FULL_LOW_LATENCY
                } else {
                    @Suppress("DEPRECATION")
                    WifiManager.WIFI_MODE_FULL_HIGH_PERF
                }
                wifiManager?.createWifiLock(mode, "LocalShare:TransferServiceWifiLock")
                    ?.apply { setReferenceCounted(false) }
                    ?.also { wifiLock = it }
            }
            wfl?.let { if (!it.isHeld) it.acquire() }
        } catch (e: Exception) {
            Log.w(TAG, "WifiLock renew failed: ${e.message}")
        }
    }

    override fun onTimeout(startId: Int) {
        onTimeout(startId, 0)
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        Log.w(TAG, "Foreground service timeout reached (fgsType=$fgsType); downgrading/stopping cleanly")
        overlayManager?.dismissImmediately()
        TransferClientModule.cancelAllActive()
        if (fgsType == ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC &&
            ClipboardSyncState.isCompanionEnabled(this) &&
            !activeKeepAlivePeerName.isNullOrBlank()
        ) {
            markTransferEndedReturnToKeepAlive()
            return
        }
        teardownAndStop("service_timeout_$fgsType")
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        if (ClipboardSyncState.isCompanionEnabled(this) && !activeKeepAlivePeerName.isNullOrBlank()) {
            Log.i(TAG, "App task swiped away while Companion Mode active; keeping server & companion alive")
            markTransferEndedReturnToKeepAlive()
            super.onTaskRemoved(rootIntent)
            return
        }
        Log.i(TAG, "App task swiped away; clearing active transfer notifications & overlay")
        overlayManager?.dismissImmediately()
        TransferClientModule.cancelAllActive()
        NotificationHelper.cancelAllOrphaned(this, "task_removed")
        teardownAndStop("task_removed")
        super.onTaskRemoved(rootIntent)
    }

    private fun teardownAndStop(reason: String) {
        if (reason == "user_notification_cancel" || reason == "overlay_cancel" || reason == "service_timeout" || reason == "task_removed") {
            overlayManager?.dismissImmediately()
        }
        unregisterWifiReconnectCallback()
        releaseServiceLocks()
        removeForegroundCompat()
        NotificationHelper.cancelTransferNotification(this, reason)
        NotificationHelper.cancelAllRequestNotifications(this)
        lastActiveMode = "NOTIFICATION_ONLY"
        stopSelf()
    }

    private fun removeForegroundCompat() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(Service.STOP_FOREGROUND_REMOVE)
            } else {
                @Suppress("DEPRECATION")
                stopForeground(true)
            }
        } catch (e: Exception) {
            Log.w(TAG, "stopForeground failed: ${e.message}")
        }
    }

    private fun releaseServiceLocks() {
        try {
            wifiLock?.let { if (it.isHeld) it.release() }
        } catch (e: Exception) {
            Log.w(TAG, "WifiLock release failed: ${e.message}")
        }
        wifiLock = null
        try {
            wakeLock?.let { if (it.isHeld) it.release() }
        } catch (e: Exception) {
            Log.w(TAG, "WakeLock release failed: ${e.message}")
        }
        wakeLock = null
    }

    override fun onDestroy() {
        isServiceRunning = false
        activeServiceRef = null
        val manager = overlayManager
        overlayManager = null
        if (manager != null) {
            if (manager.hasPendingTerminalDismiss() && manager.isOverlayVisible()) {
                pendingTerminalOverlay = manager
            } else {
                if (pendingTerminalOverlay === manager) {
                    pendingTerminalOverlay = null
                }
                manager.dismissImmediately()
            }
        }
        unregisterWifiReconnectCallback()
        releaseServiceLocks()
        removeForegroundCompat()
        lastActiveMode = "NOTIFICATION_ONLY"
        NotificationHelper.cancelTransferNotification(this, "onDestroy")
        NotificationHelper.cancelAllRequestNotifications(this)
        super.onDestroy()
    }

    companion object {
        private const val TAG = "LocalShareFGS"
        private const val PREFS_NAME = "localshare_island_prefs"
        private const val KEY_ISLAND_MODE = "dynamic_island_mode"
        const val ACTION_KEEPALIVE_START = "com.rohan.localshare.ACTION_KEEPALIVE_START"
        const val ACTION_KEEPALIVE_STOP = "com.rohan.localshare.ACTION_KEEPALIVE_STOP"
        const val ACTION_STOP_COMPANION = NotificationHelper.ACTION_STOP_COMPANION
        const val MODE_AUTO = "auto"
        const val MODE_ALWAYS_OVERLAY = "always_overlay"
        const val MODE_OFF = "off"

        const val CHANNEL_ID = NotificationHelper.CHANNEL_ID
        const val NOTIFICATION_ID = NotificationHelper.TRANSFER_NOTIFICATION_ID
        private const val LOCK_TIMEOUT_MS = 30 * 60 * 1000L
        private const val SHORT_LOCK_IDLE_MS = 15_000L

        @Volatile var isServiceRunning: Boolean = false
        @Volatile var lastActiveMode: String = "NOTIFICATION_ONLY"
        @Volatile var activeKeepAlivePeerName: String? = null
        @Volatile var onNetworkReconnectedCallback: (() -> Unit)? = null
        @Volatile private var activeServiceRef: TransferForegroundService? = null
        @Volatile private var activeModuleRef: TransferForegroundServiceModule? = null
        @Volatile private var pendingTerminalOverlay: DynamicIslandOverlayManager? = null

        private val lockGuard = Any()
        private var activeLockRefs = 0
        @Volatile private var sharedWakeLock: PowerManager.WakeLock? = null
        @Volatile private var sharedWifiLock: WifiManager.WifiLock? = null
        private val mainLockHandler = Handler(Looper.getMainLooper())
        private val idleReleaseRunnable = Runnable {
            synchronized(lockGuard) {
                if (activeLockRefs <= 0) {
                    try {
                        sharedWifiLock?.let { if (it.isHeld) it.release() }
                    } catch (e: Exception) {
                        Log.w(TAG, "Idle WifiLock release failed: ${e.message}")
                    }
                    try {
                        sharedWakeLock?.let { if (it.isHeld) it.release() }
                    } catch (e: Exception) {
                        Log.w(TAG, "Idle WakeLock release failed: ${e.message}")
                    }
                }
            }
        }

        fun acquireShortLivedRequestLocks(context: Context) {
            acquireTransferLocks(context)
        }

        fun setActiveModule(module: TransferForegroundServiceModule?) {
            activeModuleRef = module
        }

        fun getSavedIslandMode(context: Context): String {
            return try {
                val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                val raw = prefs.getString(KEY_ISLAND_MODE, MODE_AUTO) ?: MODE_AUTO
                if (raw == MODE_ALWAYS_OVERLAY || raw == MODE_OFF || raw == MODE_AUTO) raw else MODE_AUTO
            } catch (_: Exception) {
                MODE_AUTO
            }
        }

        fun saveIslandMode(context: Context, mode: String) {
            val normalized = if (mode == MODE_ALWAYS_OVERLAY || mode == MODE_OFF || mode == MODE_AUTO) mode else MODE_AUTO
            try {
                context.applicationContext
                    .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                    .edit()
                    .putString(KEY_ISLAND_MODE, normalized)
                    .apply()
            } catch (e: Exception) {
                Log.e(TAG, "Failed saving dynamic island mode: ${e.message}", e)
            }
        }

        fun getActiveService(): TransferForegroundService? = activeServiceRef

        fun stopAndClear(context: Context, reason: String = "transfer_ended", dismissOverlay: Boolean = true) {
            val appCtx = context.applicationContext
            if (dismissOverlay) {
                pendingTerminalOverlay?.dismissImmediately()
                pendingTerminalOverlay = null
                activeServiceRef?.dismissOverlayNow()
            }
            try {
                appCtx.stopService(Intent(appCtx, TransferForegroundService::class.java))
            } catch (e: Exception) {
                Log.w(TAG, "stopService failed ($reason): ${e.message}")
            }
            NotificationHelper.cancelTransferNotification(appCtx, reason)
        }

        fun acquireTransferLocks(context: Context) {
            val appCtx = context.applicationContext
            synchronized(lockGuard) {
                activeLockRefs += 1
                try {
                    val wl = sharedWakeLock ?: (appCtx.getSystemService(Context.POWER_SERVICE) as? PowerManager)
                        ?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "LocalShare:ActiveTransferWakeLock")
                        ?.apply { setReferenceCounted(false) }
                        ?.also { sharedWakeLock = it }
                    wl?.acquire(LOCK_TIMEOUT_MS)
                } catch (e: Exception) {
                    Log.w(TAG, "Shared WakeLock acquire failed: ${e.message}")
                }
                try {
                    val wfl = sharedWifiLock ?: run {
                        val wm = appCtx.getSystemService(Context.WIFI_SERVICE) as? WifiManager
                        val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                            WifiManager.WIFI_MODE_FULL_LOW_LATENCY
                        } else {
                            @Suppress("DEPRECATION")
                            WifiManager.WIFI_MODE_FULL_HIGH_PERF
                        }
                        val created = wm?.createWifiLock(mode, "LocalShare:ActiveTransferWifiLock")
                            ?.apply { setReferenceCounted(false) }
                        sharedWifiLock = created
                        created
                    }
                    if (wfl != null && !wfl.isHeld) {
                        wfl.acquire()
                    }
                } catch (e: Exception) {
                    Log.w(TAG, "Shared WifiLock acquire failed: ${e.message}")
                }
                Unit
            }
        }

        fun releaseTransferLocks() {
            synchronized(lockGuard) {
                if (activeLockRefs <= 0) return
                activeLockRefs -= 1
                if (activeLockRefs == 0) {
                    mainLockHandler.removeCallbacks(idleReleaseRunnable)
                    mainLockHandler.postDelayed(idleReleaseRunnable, SHORT_LOCK_IDLE_MS)
                }
                Unit
            }
        }
    }
}

/**
 * React Native Module exposing Foreground Service, Android 16 Live Updates diagnostics,
 * and Dynamic Island overlay controls.
 */
class TransferForegroundServiceModule(reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    init {
        TransferForegroundService.setActiveModule(this)
    }

    override fun getName(): String = "TransferForegroundService"

    override fun invalidate() {
        TransferForegroundService.setActiveModule(null)
        super.invalidate()
    }

    fun emitCancelRequested() {
        sendEvent("CancelTransferRequested", true)
    }

    @ReactMethod
    fun startService(title: String, content: String) {
        try {
            val context = reactApplicationContext
            val intent = Intent(context, TransferForegroundService::class.java).apply {
                putExtra("title", title)
                putExtra("content", content)
            }

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }

            sendEvent("ServiceState", "started")
        } catch (e: Exception) {
            Log.w("LocalShareFGS", "startService rejected: ${e.message}")
            sendEvent("ServiceState", "start_failed")
        }
    }

    @ReactMethod
    fun startKeepAlive(peerName: String) {
        if (!ClipboardSyncState.isCompanionEnabled(reactApplicationContext)) {
            return
        }
        try {
            val context = reactApplicationContext
            val intent = Intent(context, TransferForegroundService::class.java).apply {
                action = TransferForegroundService.ACTION_KEEPALIVE_START
                putExtra("peerName", peerName)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        } catch (e: Exception) {
            Log.w("LocalShareFGS", "startKeepAlive failed: ${e.message}")
        }
    }

    @ReactMethod
    fun setCompanionModeEnabled(enabled: Boolean, promise: Promise) {
        ClipboardSyncState.setCompanionEnabled(reactApplicationContext, enabled)
        if (!enabled) {
            stopKeepAlive()
        } else {
            val peerName = TransferForegroundService.activeKeepAlivePeerName
                ?: ClipboardSyncState.getActivePeers(reactApplicationContext).firstOrNull()?.displayName
            if (!peerName.isNullOrBlank()) {
                startKeepAlive(peerName)
            }
        }
        promise.resolve(enabled)
    }

    @ReactMethod
    fun isCompanionModeEnabled(promise: Promise) {
        promise.resolve(ClipboardSyncState.isCompanionEnabled(reactApplicationContext))
    }

    @ReactMethod
    fun setBgClipboardSyncEnabled(enabled: Boolean, promise: Promise) {
        ClipboardSyncState.setBgClipboardSyncEnabled(reactApplicationContext, enabled)
        promise.resolve(enabled)
    }

    @ReactMethod
    fun isBgClipboardSyncEnabled(promise: Promise) {
        promise.resolve(ClipboardSyncState.isBgClipboardSyncEnabled(reactApplicationContext))
    }

    @ReactMethod
    fun saveBgPeer(deviceId: String, displayName: String, address: String, port: Int, accessToken: String, clipboardSyncEnabled: Boolean) {
        ClipboardSyncState.saveActivePeer(
            reactApplicationContext,
            ClipboardSyncState.BgPeer(
                deviceId = deviceId,
                displayName = displayName,
                address = address,
                port = port,
                accessToken = accessToken,
                clipboardSyncEnabled = clipboardSyncEnabled
            )
        )
    }

    @ReactMethod
    fun removeBgPeer(deviceId: String) {
        ClipboardSyncState.removeActivePeer(reactApplicationContext, deviceId)
    }

    @ReactMethod
    fun isAccessibilityClipboardEnabled(promise: Promise) {
        // AccessibilityService removed to comply with Google Play Protect Enhanced Fraud Protection.
        promise.resolve(false)
    }

    @ReactMethod
    fun openAccessibilitySettings(promise: Promise) {
        promise.resolve(false)
    }

    @ReactMethod
    fun openOemAutostartSettings(promise: Promise) {
        val candidates = listOf(
            ComponentName("com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity"),
            ComponentName("com.coloros.safecenter", "com.coloros.safecenter.permission.startup.StartupAppListActivity"),
            ComponentName("com.coloros.safecenter", "com.coloros.safecenter.startupapp.StartupAppListActivity"),
            ComponentName("com.oplus.safecenter", "com.oplus.safecenter.permission.startup.StartupAppListActivity"),
            ComponentName("com.oppo.safe", "com.oppo.safe.permission.startup.StartupAppListActivity"),
            ComponentName("com.vivo.permissionmanager", "com.vivo.permissionmanager.activity.BgStartUpManagerActivity"),
            ComponentName("com.iqoo.secure", "com.iqoo.secure.ui.phoneoptimize.AddWhiteListActivity"),
            ComponentName("com.samsung.android.lool", "com.samsung.android.sm.battery.ui.BatteryActivity")
        )
        for (cn in candidates) {
            try {
                val intent = Intent().setComponent(cn).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                if (reactApplicationContext.packageManager.resolveActivity(intent, 0) != null) {
                    reactApplicationContext.startActivity(intent)
                    promise.resolve(true)
                    return
                }
            } catch (e: Exception) {
                Log.d("LocalShareFGS", "OEM autostart candidate ${cn.packageName} unavailable: ${e.message}")
            }
        }
        try {
            val fallback = Intent(
                Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                Uri.parse("package:${reactApplicationContext.packageName}")
            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            reactApplicationContext.startActivity(fallback)
            promise.resolve(true)
        } catch (e: Exception) {
            promise.reject("ERR_AUTOSTART_SETTINGS", e.localizedMessage, e)
        }
    }

    @ReactMethod
    fun stopKeepAlive() {
        try {
            TransferForegroundService.activeKeepAlivePeerName = null
            val context = reactApplicationContext
            val intent = Intent(context, TransferForegroundService::class.java).apply {
                action = TransferForegroundService.ACTION_KEEPALIVE_STOP
            }
            context.startService(intent)
        } catch (e: Exception) {
            Log.w("LocalShareFGS", "stopKeepAlive failed: ${e.message}")
        }
    }

    @ReactMethod
    fun updateProgress(title: String, content: String, progress: Int) {
        updateProgressRich(title, content, progress, "", "", "", "")
    }

    @ReactMethod
    fun updateProgressRich(
        title: String,
        content: String,
        progress: Int,
        fileName: String,
        detailText: String,
        speedText: String,
        etaText: String
    ) {
        try {
            if (!TransferForegroundService.isServiceRunning) {
                sendEvent("ServiceState", "progress_skipped_stopped")
                return
            }
            val context = reactApplicationContext
            if (!NotificationHelper.canPostNotifications(context)) {
                sendEvent("ServiceState", "progress_skipped")
                return
            }
            val notification = NotificationHelper.buildOngoingTransferNotification(
                context,
                title,
                content,
                progress,
                includeCancelAction = true
            )
            NotificationManagerCompat.from(context).notify(
                TransferForegroundService.NOTIFICATION_ID,
                notification
            )
            TransferForegroundService.getActiveService()?.updateOverlayIfNeeded(
                context, title, content, progress, fileName, detailText, speedText, etaText
            )
            sendEvent("ServiceState", "progress")
        } catch (e: Exception) {
            Log.e("LocalShareFGS", "updateProgress failed: ${e.message}", e)
            sendEvent("ServiceState", "progress_failed")
        }
    }

    @ReactMethod
    fun stopService() {
        TransferForegroundService.stopAndClear(reactApplicationContext, "stopService")
        sendEvent("ServiceState", "stopped")
    }

    @ReactMethod
    fun clearAllNotifications() {
        TransferForegroundService.getActiveService()?.dismissOverlayNow()
        NotificationHelper.cancelAllOrphaned(reactApplicationContext, "clearAllNotifications")
        TransferForegroundService.stopAndClear(reactApplicationContext, "clearAllNotifications")
        sendEvent("ServiceState", "cleared")
    }

    @ReactMethod
    fun dismissRequestNotification(sessionId: String) {
        NotificationHelper.cancelRequestNotification(reactApplicationContext, sessionId)
    }

    @ReactMethod
    fun showTerminalNotification(title: String, content: String) {
        val isSuccess = title.contains("complete", ignoreCase = true) ||
            title.contains("sent", ignoreCase = true) ||
            title.contains("saved", ignoreCase = true)
        val service = TransferForegroundService.getActiveService()
        val keepAliveActive = !TransferForegroundService.activeKeepAlivePeerName.isNullOrBlank()
        if (service != null) {
            service.showOverlayTerminal(isSuccess, if (isSuccess) "Done" else "Failed")
            if (keepAliveActive) {
                service.markTransferEndedReturnToKeepAlive()
            } else {
                // Let the overlay finish its 2.2s morph before onDestroy tears it down.
                TransferForegroundService.stopAndClear(reactApplicationContext, "terminal_summary", dismissOverlay = false)
            }
        } else if (!keepAliveActive) {
            TransferForegroundService.stopAndClear(reactApplicationContext, "terminal_summary")
        }
        NotificationHelper.showDismissibleTerminalNotification(reactApplicationContext, title, content)
    }

    @ReactMethod
    fun isIgnoringBatteryOptimizations(promise: Promise) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
            promise.resolve(true)
            return
        }
        val pm = reactApplicationContext.getSystemService(Context.POWER_SERVICE) as? android.os.PowerManager
        val ignoring = pm?.isIgnoringBatteryOptimizations(reactApplicationContext.packageName) ?: false
        promise.resolve(ignoring)
    }

    @ReactMethod
    fun requestIgnoreBatteryOptimizations(promise: Promise) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                val pm = reactApplicationContext.getSystemService(Context.POWER_SERVICE) as? android.os.PowerManager
                if (pm?.isIgnoringBatteryOptimizations(reactApplicationContext.packageName) == true) {
                    promise.resolve(true)
                    return
                }
                val intent = Intent(
                    Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                    Uri.parse("package:${reactApplicationContext.packageName}")
                ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                reactApplicationContext.startActivity(intent)
            }
            promise.resolve(true)
        } catch (e: Exception) {
            try {
                val fallback = Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                reactApplicationContext.startActivity(fallback)
                promise.resolve(true)
            } catch (inner: Exception) {
                promise.reject("ERR_BATTERY_SETTINGS", inner.localizedMessage, inner)
            }
        }
    }

    @ReactMethod
    fun canDrawOverlays(promise: Promise) {
        val granted = Build.VERSION.SDK_INT < Build.VERSION_CODES.M ||
            Settings.canDrawOverlays(reactApplicationContext)
        promise.resolve(granted)
    }

    @ReactMethod
    fun requestOverlayPermission(promise: Promise) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                val intent = Intent(
                    Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                    Uri.parse("package:${reactApplicationContext.packageName}")
                ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                reactApplicationContext.startActivity(intent)
            }
            promise.resolve(true)
        } catch (e: Exception) {
            promise.reject("ERR_OVERLAY_SETTINGS", e.localizedMessage, e)
        }
    }

    @ReactMethod
    fun openLiveUpdatesSettings(promise: Promise) {
        promise.resolve(NotificationHelper.openLiveUpdatesSettings(reactApplicationContext))
    }

    @ReactMethod
    fun setDynamicIslandMode(mode: String, promise: Promise) {
        TransferForegroundService.saveIslandMode(reactApplicationContext, mode)
        if (mode == TransferForegroundService.MODE_OFF) {
            TransferForegroundService.getActiveService()?.dismissOverlayNow()
        }
        promise.resolve(TransferForegroundService.getSavedIslandMode(reactApplicationContext))
    }

    @ReactMethod
    fun getDynamicIslandMode(promise: Promise) {
        promise.resolve(TransferForegroundService.getSavedIslandMode(reactApplicationContext))
    }

    @ReactMethod
    fun getLiveUpdateDiagnostics(promise: Promise) {
        val ctx = reactApplicationContext
        val canPostNotif = NotificationHelper.canPostNotifications(ctx)
        val canPromote = NotificationHelper.canPostPromotedNotifications(ctx)
        val actuallyPromoted = NotificationHelper.isTransferNotificationActuallyPromoted(ctx)
        val canOverlay = Build.VERSION.SDK_INT < Build.VERSION_CODES.M || Settings.canDrawOverlays(ctx)
        val islandMode = TransferForegroundService.getSavedIslandMode(ctx)
        val activeMode = when {
            islandMode == TransferForegroundService.MODE_ALWAYS_OVERLAY && canOverlay -> "CUSTOM_OVERLAY"
            actuallyPromoted -> "OS_LIVE_UPDATE"
            islandMode == TransferForegroundService.MODE_AUTO && canOverlay && TransferForegroundService.isServiceRunning -> "CUSTOM_OVERLAY"
            else -> TransferForegroundService.lastActiveMode
        }
        val errMsg = NotificationHelper.lastError ?: TransferForegroundService.getActiveService()?.getOverlayLastError()

        promise.resolve(Arguments.createMap().apply {
            putInt("sdkInt", Build.VERSION.SDK_INT)
            putBoolean("canPostNotifications", canPostNotif)
            putBoolean("canPostPromotedNotifications", canPromote)
            putBoolean("hasPromotableCharacteristics", NotificationHelper.lastHasPromotableCharacteristics)
            putBoolean("isActuallyPromoted", actuallyPromoted)
            putBoolean("canDrawOverlays", canOverlay)
            putString("activeMode", activeMode)
            putString("dynamicIslandMode", islandMode)
            if (errMsg != null) putString("lastError", errMsg) else putNull("lastError")
        })
    }

    private fun sendEvent(eventName: String, params: Any?) {
        if (reactApplicationContext.hasActiveReactInstance()) {
            reactApplicationContext
                .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                .emit(eventName, params)
        }
    }

    @ReactMethod
    fun addListener(eventName: String) {
        // Required for React Native NativeEventEmitter
    }

    @ReactMethod
    fun removeListeners(count: Int) {
        // Required for React Native NativeEventEmitter
    }
}
