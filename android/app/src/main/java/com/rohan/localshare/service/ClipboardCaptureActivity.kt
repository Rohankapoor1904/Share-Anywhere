package com.rohan.localshare.service

import android.app.Activity
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.widget.Toast
import com.rohan.localshare.storage.ClipboardSyncState

/**
 * Translucent zero-friction focus trampoline for Android 10–16 clipboard capture.
 *
 * Launched from:
 * 1. Companion notification "Send Clipboard" button
 * 2. Quick Settings Tile (LocalShareClipboardTileService)
 * 3. Android Share / Text Selection menu (ACTION_SEND / ACTION_PROCESS_TEXT)
 * 4. Dynamic Island Pill tap / long-press
 * 5. Optional ClipboardAccessibilityService (silent mode)
 *
 * On window focus, reads primaryClip, enforces the Android 13+ EXTRA_IS_SENSITIVE guard,
 * pushes natively to all persisted paired peers, shows a brief confirmation (unless silent),
 * and immediately finishes with zero animation.
 */
class ClipboardCaptureActivity : Activity() {

    private var handled = false
    private val mainHandler = Handler(Looper.getMainLooper())
    private val safetyFinishRunnable = Runnable {
        if (!handled) {
            handled = true
            finishSilently()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val silent = intent?.getBooleanExtra(EXTRA_SILENT, false) == true

        // Direct text-share intents (ACTION_SEND / ACTION_PROCESS_TEXT) need no clipboard read.
        val sharedText = extractDirectSharedText(intent)
        if (!sharedText.isNullOrEmpty()) {
            handled = true
            pushTextAndFinish(sharedText, trigger = "share_intent", silent = silent, bypassDedup = true)
            return
        }

        // Wait briefly for onWindowFocusChanged(true) so Android 10+ grants clipboard access.
        mainHandler.postDelayed(safetyFinishRunnable, FOCUS_TIMEOUT_MS)
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (!hasFocus || handled) return
        handled = true
        mainHandler.removeCallbacks(safetyFinishRunnable)

        val silent = intent?.getBooleanExtra(EXTRA_SILENT, false) == true
        val bypassDedup = intent?.getBooleanExtra(EXTRA_FORCE_PUSH, !silent) ?: !silent
        val trigger = intent?.getStringExtra(EXTRA_TRIGGER) ?: "trampoline"

        try {
            val manager = getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
            val clip = manager?.primaryClip
            if (clip == null || clip.itemCount <= 0) {
                if (!silent) toast("Clipboard is empty")
                finishSilently()
                return
            }
            if (ClipboardSyncState.isSensitiveClip(clip)) {
                Log.i(TAG, "Blocked sensitive clipboard content (EXTRA_IS_SENSITIVE=true)")
                if (!silent) toast("Sensitive clipboard blocked for privacy")
                finishSilently()
                return
            }
            val text = clip.getItemAt(0)?.coerceToText(applicationContext)?.toString().orEmpty()
            if (text.isEmpty()) {
                if (!silent) toast("Clipboard has no text to sync")
                finishSilently()
                return
            }
            pushTextAndFinish(text, trigger = trigger, silent = silent, bypassDedup = bypassDedup)
        } catch (e: Exception) {
            Log.w(TAG, "Clipboard capture failed: ${e.message}")
            if (!silent) toast("Could not read clipboard")
            finishSilently()
        }
    }

    private fun pushTextAndFinish(text: String, trigger: String, silent: Boolean, bypassDedup: Boolean) {
        val peers = ClipboardSyncState.getActivePeers(applicationContext).filter { it.clipboardSyncEnabled }
        if (peers.isEmpty()) {
            if (!silent) toast("No paired PC connected")
            finishSilently()
            return
        }
        ClipboardSyncState.pushClipboardToPeersAsync(
            applicationContext,
            text,
            triggerLabel = trigger,
            bypassDedup = bypassDedup
        ) { sent, total ->
            if (!silent) {
                mainHandler.post {
                    if (sent > 0) {
                        toast("Clipboard synced to $sent device(s)")
                    } else if (total > 0) {
                        toast("Could not reach paired device")
                    }
                }
            }
        }
        finishSilently()
    }

    private fun extractDirectSharedText(intent: Intent?): String? {
        if (intent == null) return null
        return when (intent.action) {
            Intent.ACTION_SEND -> if (intent.type?.startsWith("text/") == true) {
                intent.getStringExtra(Intent.EXTRA_TEXT)
            } else null
            Intent.ACTION_PROCESS_TEXT -> intent.getCharSequenceExtra(Intent.EXTRA_PROCESS_TEXT)?.toString()
            else -> null
        }
    }

    private fun toast(message: String) {
        Toast.makeText(applicationContext, message, Toast.LENGTH_SHORT).show()
    }

    @Suppress("DEPRECATION")
    private fun finishSilently() {
        mainHandler.removeCallbacks(safetyFinishRunnable)
        finish()
        overridePendingTransition(0, 0)
    }

    override fun onDestroy() {
        mainHandler.removeCallbacks(safetyFinishRunnable)
        super.onDestroy()
    }

    companion object {
        private const val TAG = "LocalShareClipCapture"
        private const val FOCUS_TIMEOUT_MS = 1800L
        const val EXTRA_SILENT = "com.rohan.localshare.EXTRA_CLIP_SILENT"
        const val EXTRA_FORCE_PUSH = "com.rohan.localshare.EXTRA_CLIP_FORCE"
        const val EXTRA_TRIGGER = "com.rohan.localshare.EXTRA_CLIP_TRIGGER"

        fun createIntent(context: Context, trigger: String, silent: Boolean = false, forcePush: Boolean = !silent): Intent {
            return Intent(context.applicationContext, ClipboardCaptureActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_ANIMATION or Intent.FLAG_ACTIVITY_EXCLUDE_FROM_RECENTS)
                putExtra(EXTRA_TRIGGER, trigger)
                putExtra(EXTRA_SILENT, silent)
                putExtra(EXTRA_FORCE_PUSH, forcePush)
            }
        }
    }
}
