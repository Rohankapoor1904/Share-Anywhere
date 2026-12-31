package com.rohan.localshare.service

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.drawable.Icon
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import com.rohan.localshare.R
import java.util.concurrent.ConcurrentHashMap

/**
 * Centralized notification lifecycle manager enforcing:
 * - Strict Android 16 (API 36) Live Updates / Promotable Ongoing compliance using typed SDK 36 APIs
 *   (zero reflection, zero empty catch blocks).
 * - Single source of truth for NOTIFICATION_ID and tracked incoming-request notification IDs.
 * - Working Cancel action PendingIntent (FLAG_IMMUTABLE | FLAG_UPDATE_CURRENT).
 * - Dismissible terminal notifications (setOngoing(false), setAutoCancel(true), no progress bar).
 * - Cold-start and service-destroy orphan cleanup + live promotion diagnostics.
 */
object NotificationHelper {

    private const val TAG = "LocalShareNotif"
    const val CHANNEL_ID = "localshare_transfers_live_v3"
    const val KEEPALIVE_CHANNEL_ID = "localshare_livelink_silent_v1"
    const val REQUEST_CHANNEL_ID = "localshare_incoming_requests"
    const val TRANSFER_NOTIFICATION_ID = 53319
    const val KEEPALIVE_NOTIFICATION_ID = 53318
    const val TERMINAL_NOTIFICATION_ID = 53320
    const val REQUEST_NOTIFICATION_BASE_ID = 53400
    const val ACTION_CANCEL_TRANSFER = "com.rohan.localshare.ACTION_CANCEL_TRANSFER"
    const val ACTION_STOP_COMPANION = "com.rohan.localshare.ACTION_STOP_COMPANION"
    private const val EXTRA_REQUEST_PROMOTED_ONGOING = "android.requestPromotedOngoing"
    private const val COLOR_SEND = "#3B82F6"
    private const val COLOR_RECEIVE = "#10B981"
    private const val COLOR_TRACK = "#475569"

    private val activeRequestNotificationIds = ConcurrentHashMap<String, Int>()
    @Volatile var lastTeardownStatus: String = "Idle"
    @Volatile var lastHasPromotableCharacteristics: Boolean = false
    @Volatile var lastError: String? = null

    fun ensureChannels(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        try {
            val manager = context.getSystemService(NotificationManager::class.java) ?: return
            val transferChannel = NotificationChannel(
                CHANNEL_ID,
                "LocalShare File Transfers",
                NotificationManager.IMPORTANCE_DEFAULT
            ).apply {
                description = "Live progress of active local network file transfers"
                setSound(null, null)
                enableVibration(false)
                setShowBadge(false)
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            }
            val requestChannel = NotificationChannel(
                REQUEST_CHANNEL_ID,
                "Incoming Transfer Requests",
                NotificationManager.IMPORTANCE_HIGH
            ).apply {
                description = "Alerts when a nearby device wants to send files"
            }
            val keepAliveChannel = NotificationChannel(
                KEEPALIVE_CHANNEL_ID,
                "Background Companion Sync",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Keeps your paired PC or phone connected for remote files and clipboard sync"
                setSound(null, null)
                enableVibration(false)
                setShowBadge(false)
            }
            manager.createNotificationChannel(transferChannel)
            manager.createNotificationChannel(requestChannel)
            manager.createNotificationChannel(keepAliveChannel)
        } catch (e: Exception) {
            recordError("ensureChannels failed: ${e.message}", e)
        }
    }

    private fun recordError(message: String, error: Throwable? = null) {
        lastError = message
        if (error != null) {
            Log.e(TAG, message, error)
        } else {
            Log.e(TAG, message)
        }
    }

    fun canPostNotifications(context: Context): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            context.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) ==
                PackageManager.PERMISSION_GRANTED
        } else {
            NotificationManagerCompat.from(context).areNotificationsEnabled()
        }
    }

    fun canPostPromotedNotifications(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.BAKLAVA) {
            return false
        }
        return try {
            val manager = context.getSystemService(NotificationManager::class.java) ?: return false
            manager.canPostPromotedNotifications()
        } catch (e: Exception) {
            recordError("canPostPromotedNotifications failed: ${e.message}", e)
            false
        }
    }

    fun isTransferNotificationActuallyPromoted(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.BAKLAVA) {
            return false
        }
        return try {
            val manager = context.getSystemService(NotificationManager::class.java) ?: return false
            val active = manager.activeNotifications.firstOrNull { it.id == TRANSFER_NOTIFICATION_ID }
                ?: return false
            (active.notification.flags and Notification.FLAG_PROMOTED_ONGOING) != 0
        } catch (e: Exception) {
            recordError("isTransferNotificationActuallyPromoted failed: ${e.message}", e)
            false
        }
    }

    fun openLiveUpdatesSettings(context: Context): Boolean {
        val appCtx = context.applicationContext
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.BAKLAVA) {
            try {
                val intent = Intent(Settings.ACTION_APP_NOTIFICATION_PROMOTION_SETTINGS).apply {
                    putExtra(Settings.EXTRA_APP_PACKAGE, appCtx.packageName)
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                appCtx.startActivity(intent)
                return true
            } catch (e: ActivityNotFoundException) {
                Log.w(TAG, "ACTION_APP_NOTIFICATION_PROMOTION_SETTINGS unavailable, falling back: ${e.message}")
            } catch (e: Exception) {
                recordError("openLiveUpdatesSettings promotion intent failed: ${e.message}", e)
            }
        }
        return try {
            val fallback = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
                putExtra(Settings.EXTRA_APP_PACKAGE, appCtx.packageName)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            appCtx.startActivity(fallback)
            true
        } catch (e: Exception) {
            recordError("openLiveUpdatesSettings fallback failed: ${e.message}", e)
            false
        }
    }

    private fun buildLaunchIntent(context: Context): PendingIntent? {
        return try {
            val launchIntent = context.packageManager
                .getLaunchIntentForPackage(context.packageName)
                ?.apply { flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP }
                ?: return null
            PendingIntent.getActivity(
                context,
                TRANSFER_NOTIFICATION_ID,
                launchIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
        } catch (e: Exception) {
            recordError("buildLaunchIntent failed: ${e.message}", e)
            null
        }
    }

    private fun buildCancelActionPendingIntent(context: Context): PendingIntent {
        val cancelIntent = Intent(context, TransferForegroundService::class.java).apply {
            action = ACTION_CANCEL_TRANSFER
        }
        return PendingIntent.getService(
            context,
            TRANSFER_NOTIFICATION_ID + 1,
            cancelIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
    }

    fun buildOngoingTransferNotification(
        context: Context,
        title: String,
        content: String,
        progress: Int,
        includeCancelAction: Boolean = true
    ): Notification {
        ensureChannels(context)
        val clamped = if (progress in 0..100) progress else 0
        // Keep short critical text strictly < 7 chars for the status-bar / Live Alerts chip.
        val chipText = "$clamped%"
        val safeTitle = title.ifBlank { "LocalShare Transfer" }
        val safeContent = content.ifBlank { "$clamped%" }
        val launchIntent = buildLaunchIntent(context)
        val cancelPendingIntent = if (includeCancelAction) buildCancelActionPendingIntent(context) else null

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val builder = Notification.Builder(context, CHANNEL_ID)
                .setContentTitle(safeTitle)
                .setContentText(safeContent)
                .setSmallIcon(R.drawable.ic_stat_localshare)
                .setCategory(Notification.CATEGORY_PROGRESS)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setColorized(false)
                .setGroupSummary(false)
                .setShowWhen(false)
                .addExtras(Bundle().apply {
                    putBoolean(EXTRA_REQUEST_PROMOTED_ONGOING, true)
                })

            launchIntent?.let { builder.setContentIntent(it) }

            if (cancelPendingIntent != null) {
                val cancelIcon = Icon.createWithResource(
                    context,
                    android.R.drawable.ic_menu_close_clear_cancel
                )
                builder.addAction(Notification.Action.Builder(cancelIcon, "Cancel", cancelPendingIntent).build())
            }

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.BAKLAVA) {
                // On API 36+, use two explicit positive-length Segments with setStyledByProgress(false)
                // so filled/remaining progress matches the exact percentage across OEM renderers.
                try {
                    val isReceive = safeTitle.contains("Receiv", ignoreCase = true)
                    val accentColor = Color.parseColor(if (isReceive) COLOR_RECEIVE else COLOR_SEND)
                    val trackColor = Color.parseColor(COLOR_TRACK)
                    val segments = when {
                        clamped <= 0 -> listOf(
                            Notification.ProgressStyle.Segment(100).setColor(trackColor)
                        )
                        clamped >= 100 -> listOf(
                            Notification.ProgressStyle.Segment(100).setColor(accentColor)
                        )
                        else -> listOf(
                            Notification.ProgressStyle.Segment(clamped).setColor(accentColor),
                            Notification.ProgressStyle.Segment(100 - clamped).setColor(trackColor)
                        )
                    }
                    val progressStyle = Notification.ProgressStyle()
                        .setProgressSegments(segments)
                        .setProgress(clamped)
                        .setStyledByProgress(false)
                    builder.setStyle(progressStyle)
                    builder.setShortCriticalText(chipText)
                } catch (e: Exception) {
                    recordError("ProgressStyle API 36 failed: ${e.message}", e)
                    builder.setProgress(100, clamped, false)
                }
            } else {
                builder.setProgress(100, clamped, false)
            }

            val notification = builder.build()
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.BAKLAVA) {
                try {
                    lastHasPromotableCharacteristics = notification.hasPromotableCharacteristics()
                } catch (e: Exception) {
                    lastHasPromotableCharacteristics = false
                    recordError("hasPromotableCharacteristics failed: ${e.message}", e)
                }
            } else {
                lastHasPromotableCharacteristics = false
            }
            return notification
        }

        lastHasPromotableCharacteristics = false
        val legacyBuilder = NotificationCompat.Builder(context, CHANNEL_ID)
            .setContentTitle(safeTitle)
            .setContentText(safeContent)
            .setSmallIcon(R.drawable.ic_stat_localshare)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setColorized(false)
            .setGroupSummary(false)
            .setShowWhen(false)
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .setProgress(100, clamped, false)

        launchIntent?.let { legacyBuilder.setContentIntent(it) }
        if (cancelPendingIntent != null) {
            legacyBuilder.addAction(
                android.R.drawable.ic_menu_close_clear_cancel,
                "Cancel",
                cancelPendingIntent
            )
        }
        return legacyBuilder.build()
    }

    /**
     * Quiet ongoing notification for Background Companion Mode (no active transfer)
     * with one-tap "Send Clipboard" (focus trampoline) and "Stop Background" actions.
     */
    fun buildKeepAliveNotification(context: Context, peerName: String): Notification {
        ensureChannels(context)
        val safeName = peerName.ifBlank { "paired device" }
        val launchIntent = buildLaunchIntent(context)
        val sendClipIntent = PendingIntent.getActivity(
            context,
            KEEPALIVE_NOTIFICATION_ID + 10,
            ClipboardCaptureActivity.createIntent(
                context,
                trigger = "companion_notification",
                silent = false,
                forcePush = true
            ),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val stopCompanionIntent = PendingIntent.getService(
            context,
            KEEPALIVE_NOTIFICATION_ID + 11,
            Intent(context, TransferForegroundService::class.java).apply {
                action = ACTION_STOP_COMPANION
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val builder = NotificationCompat.Builder(context, KEEPALIVE_CHANNEL_ID)
            .setContentTitle("Connected to $safeName")
            .setContentText("Ready for remote files & clipboard sync")
            .setSmallIcon(R.drawable.ic_stat_localshare)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .addAction(android.R.drawable.ic_menu_share, "Send Clipboard", sendClipIntent)
            .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Stop Background", stopCompanionIntent)
        launchIntent?.let { builder.setContentIntent(it) }
        return builder.build()
    }

    /**
     * Post a dismissible terminal notification (never ongoing, no progress bar).
     */
    fun showDismissibleTerminalNotification(
        context: Context,
        title: String,
        content: String
    ) {
        if (!canPostNotifications(context)) return
        try {
            ensureChannels(context)
            val builder = NotificationCompat.Builder(context, CHANNEL_ID)
                .setContentTitle(title)
                .setContentText(content)
                .setSmallIcon(R.drawable.ic_stat_localshare)
                .setOngoing(false)
                .setAutoCancel(true)
                .setProgress(0, 0, false)
                .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            buildLaunchIntent(context)?.let { builder.setContentIntent(it) }
            NotificationManagerCompat.from(context).notify(TERMINAL_NOTIFICATION_ID, builder.build())
        } catch (e: Exception) {
            recordError("showDismissibleTerminalNotification failed: ${e.message}", e)
        }
    }

    fun trackRequestNotification(sessionId: String, notificationId: Int) {
        activeRequestNotificationIds[sessionId] = notificationId
    }

    fun cancelRequestNotification(context: Context, sessionId: String) {
        val id = activeRequestNotificationIds.remove(sessionId)
            ?: (REQUEST_NOTIFICATION_BASE_ID + (sessionId.hashCode() and 0xFFFF))
        try {
            NotificationManagerCompat.from(context).cancel(id)
        } catch (e: Exception) {
            recordError("cancelRequestNotification($sessionId) failed: ${e.message}", e)
        }
    }

    fun cancelAllRequestNotifications(context: Context) {
        val ids = activeRequestNotificationIds.values.toList()
        activeRequestNotificationIds.clear()
        val manager = NotificationManagerCompat.from(context)
        for (id in ids) {
            try {
                manager.cancel(id)
            } catch (e: Exception) {
                recordError("cancel request notification $id failed: ${e.message}", e)
            }
        }
    }

    fun cancelTransferNotification(context: Context, reason: String = "STOP_FOREGROUND_REMOVE") {
        try {
            NotificationManagerCompat.from(context).cancel(TRANSFER_NOTIFICATION_ID)
            lastTeardownStatus = "Cleared ($reason)"
        } catch (e: Exception) {
            recordError("cancelTransferNotification failed: ${e.message}", e)
        }
    }

    fun cancelAllOrphaned(context: Context, reason: String = "orphan_cleanup") {
        cancelTransferNotification(context, reason)
        cancelAllRequestNotifications(context)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            try {
                val nm = context.getSystemService(NotificationManager::class.java) ?: return
                for (sbn in nm.activeNotifications) {
                    val id = sbn.id
                    if (id == TRANSFER_NOTIFICATION_ID ||
                        (id in REQUEST_NOTIFICATION_BASE_ID until REQUEST_NOTIFICATION_BASE_ID + 0x10000)
                    ) {
                        nm.cancel(id)
                    }
                }
            } catch (e: Exception) {
                recordError("Sweeping active notifications failed: ${e.message}", e)
            }
        }
    }
}
