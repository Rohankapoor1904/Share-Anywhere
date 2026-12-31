package com.rohan.localshare

import android.content.ClipboardManager
import android.content.Context
import android.os.Bundle
import android.util.Log
import android.view.View
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import com.facebook.react.ReactActivity
import com.facebook.react.ReactActivityDelegate
import com.facebook.react.defaults.DefaultNewArchitectureEntryPoint.fabricEnabled
import com.facebook.react.defaults.DefaultReactActivityDelegate
import com.rohan.localshare.storage.ClipboardSyncState
import expo.modules.ReactActivityDelegateWrapper

class MainActivity : ReactActivity() {

    override fun getMainComponentName(): String = "main"

    override fun onCreate(savedInstanceState: Bundle?) {
        // react-native-screens requires null to prevent state restoration crashes
        super.onCreate(null)
        applySystemBarInsets()
    }

    /**
     * Android 15-17 (API 35-37) enforce edge-to-edge drawing behind system bars and ignore
     * windowOptOutEdgeToEdgeEnforcement on API 36+. Padding the root content view with
     * systemBars() | displayCutout() | ime() and returning CONSUMED keeps the app in normal
     * window bounds below the status bar / camera cutout and above the nav bar without
     * double-padding React Native SafeArea hooks.
     */
    private fun applySystemBarInsets() {
        val contentView = findViewById<View>(android.R.id.content) ?: return
        ViewCompat.setOnApplyWindowInsetsListener(contentView) { view, windowInsets ->
            val insets = windowInsets.getInsets(
                WindowInsetsCompat.Type.systemBars() or
                    WindowInsetsCompat.Type.displayCutout() or
                    WindowInsetsCompat.Type.ime()
            )
            view.setPadding(insets.left, insets.top, insets.right, insets.bottom)
            WindowInsetsCompat.CONSUMED
        }
        ViewCompat.requestApplyInsets(contentView)
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (!hasFocus) return
        // Tier 2: Instant auto-sync on app resume / window focus using native ClipboardManager.
        if (!ClipboardSyncState.isBgClipboardSyncEnabled(applicationContext)) return
        try {
            val manager = getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return
            val clip = manager.primaryClip ?: return
            if (clip.itemCount <= 0) return
            if (ClipboardSyncState.isSensitiveClip(clip)) {
                Log.i("LocalShareMain", "Skipping sensitive clipboard on window focus")
                return
            }
            val text = clip.getItemAt(0)?.coerceToText(applicationContext)?.toString().orEmpty()
            if (text.isNotEmpty()) {
                ClipboardSyncState.pushClipboardToPeersAsync(
                    applicationContext,
                    text,
                    triggerLabel = "app_resume_focus",
                    bypassDedup = false
                )
            }
        } catch (e: Exception) {
            Log.w("LocalShareMain", "Focus clipboard sync failed: ${e.message}")
        }
    }

    override fun createReactActivityDelegate(): ReactActivityDelegate {
        return ReactActivityDelegateWrapper(
            this,
            BuildConfig.IS_NEW_ARCHITECTURE_ENABLED,
            DefaultReactActivityDelegate(this, mainComponentName, fabricEnabled)
        )
    }
}
