package com.rohan.localshare.service

import android.app.PendingIntent
import android.os.Build
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import android.util.Log
import androidx.annotation.RequiresApi

/**
 * Quick Settings Tile launching ClipboardCaptureActivity from anywhere in Android 10–16
 * so the user can push the phone's clipboard to their paired PC with a single swipe+tap.
 */
@RequiresApi(Build.VERSION_CODES.N)
class LocalShareClipboardTileService : TileService() {

    override fun onStartListening() {
        super.onStartListening()
        qsTile?.apply {
            state = Tile.STATE_INACTIVE
            label = "Send Clipboard"
            updateTile()
        }
    }

    override fun onClick() {
        super.onClick()
        val intent = ClipboardCaptureActivity.createIntent(
            applicationContext,
            trigger = "quick_settings_tile",
            silent = false,
            forcePush = true
        )
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                val pending = PendingIntent.getActivity(
                    applicationContext,
                    53390,
                    intent,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
                )
                startActivityAndCollapse(pending)
            } else {
                @Suppress("DEPRECATION")
                startActivityAndCollapse(intent)
            }
        } catch (e: Exception) {
            Log.w(TAG, "Quick Settings clipboard tile launch failed: ${e.message}")
        }
    }

    companion object {
        private const val TAG = "LocalShareClipTile"
    }
}
