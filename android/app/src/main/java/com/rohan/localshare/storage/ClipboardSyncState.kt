package com.rohan.localshare.storage

import android.content.ClipData
import android.content.ClipDescription
import android.content.Context
import android.os.Build
import android.util.Log
import com.rohan.localshare.service.TransferForegroundService
import com.rohan.localshare.transfer.LocalNetworkBinder
import org.json.JSONArray
import org.json.JSONObject
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.Executors

/**
 * Thread-safe shared state for clipboard hash synchronization, Android 13+ sensitive clip
 * blocking, and native persisted peer registry so background clipboard push works even
 * when the React Native JS runtime is frozen or destroyed.
 */
object ClipboardSyncState {

    private const val TAG = "LocalShareClipSync"
    private const val PREFS_NAME = "localshare_bg_sync"
    private const val KEY_PEERS = "active_peers_json"
    private const val KEY_COMPANION_ENABLED = "companion_mode_enabled"
    private const val KEY_BG_CLIPBOARD_ENABLED = "bg_clipboard_auto_enabled"
    private const val KEY_SELF_DEVICE_ID = "self_device_id"
    private const val KEY_SELF_DISPLAY_NAME = "self_display_name"
    private const val KEY_SELF_PLATFORM = "self_platform"
    private const val DEDUP_WINDOW_MS = 10_000L

    private val pushExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "LocalShare-BgClipPush").apply { isDaemon = true }
    }

    @Volatile var lastHash: String = ""
    @Volatile var lastHashAtMs: Long = 0L

    data class BgPeer(
        val deviceId: String,
        val displayName: String,
        val address: String,
        val port: Int,
        val accessToken: String,
        val clipboardSyncEnabled: Boolean = true
    )

    fun sha256Hex(text: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(text.toByteArray(Charsets.UTF_8))
        return digest.joinToString("") { "%02x".format(it) }
    }

    /**
     * Mandatory Android 13+ (API 33+) sensitive clip guard (passwords, OTPs, secrets).
     */
    fun isSensitiveClip(clip: ClipData?): Boolean {
        val desc = clip?.description ?: return false
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            isSensitiveExtrasFlag(desc.extras?.getBoolean(ClipDescription.EXTRA_IS_SENSITIVE, false) == true)
        } else {
            // Backwards-compat check for apps setting the documented string extra before API 33.
            isSensitiveExtrasFlag(desc.extras?.getBoolean("android.content.extra.IS_SENSITIVE", false) == true)
        }
    }

    /** Pure helper extracted for JVM unit testing without Android framework stubs. */
    internal fun isSensitiveExtrasFlag(extraIsSensitive: Boolean): Boolean = extraIsSensitive

    /**
     * Pure deduplication check for outgoing (Phone -> PC/Peer) clipboard updates.
     * Prevents echo loops when a clip just arrived from a peer or was already pushed.
     */
    @Synchronized
    fun shouldSyncOutgoing(text: String, nowMs: Long = System.currentTimeMillis()): Boolean {
        if (text.isEmpty()) return false
        val hash = sha256Hex(text)
        if (hash == lastHash && (nowMs - lastHashAtMs) < DEDUP_WINDOW_MS) {
            return false
        }
        if (hash == lastHash && lastHashAtMs == 0L) {
            return false
        }
        lastHash = hash
        lastHashAtMs = nowMs
        return true
    }

    /**
     * Pure deduplication check for incoming (PC/Peer -> Phone) clipboard updates.
     */
    @Synchronized
    fun shouldApplyIncoming(text: String, nowMs: Long = System.currentTimeMillis()): Boolean {
        val hash = sha256Hex(text)
        if (hash == lastHash && (nowMs - lastHashAtMs) < DEDUP_WINDOW_MS) {
            return false
        }
        if (hash == lastHash && lastHashAtMs == 0L) {
            return false
        }
        lastHash = hash
        lastHashAtMs = nowMs
        return true
    }

    @Synchronized
    fun markHash(hash: String, nowMs: Long = System.currentTimeMillis()) {
        if (hash.isNotEmpty()) {
            lastHash = hash
            lastHashAtMs = nowMs
        }
    }

    @Synchronized
    fun resetForTest() {
        lastHash = ""
        lastHashAtMs = 0L
    }

    private fun prefs(context: Context) =
        context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun saveSelfMetadata(context: Context, deviceId: String, displayName: String, platform: String) {
        try {
            prefs(context).edit()
                .putString(KEY_SELF_DEVICE_ID, deviceId)
                .putString(KEY_SELF_DISPLAY_NAME, displayName)
                .putString(KEY_SELF_PLATFORM, platform)
                .apply()
        } catch (e: Exception) {
            Log.w(TAG, "saveSelfMetadata failed: ${e.message}")
        }
    }

    fun getSelfDeviceId(context: Context): String =
        try {
            prefs(context).getString(KEY_SELF_DEVICE_ID, "android-device") ?: "android-device"
        } catch (e: Exception) {
            Log.w(TAG, "getSelfDeviceId failed: ${e.message}")
            "android-device"
        }

    fun isCompanionEnabled(context: Context): Boolean =
        try {
            prefs(context).getBoolean(KEY_COMPANION_ENABLED, true)
        } catch (e: Exception) {
            Log.w(TAG, "isCompanionEnabled failed: ${e.message}")
            false
        }

    fun setCompanionEnabled(context: Context, enabled: Boolean) {
        try {
            prefs(context).edit().putBoolean(KEY_COMPANION_ENABLED, enabled).apply()
        } catch (e: Exception) {
            Log.w(TAG, "setCompanionEnabled failed: ${e.message}")
        }
    }

    fun isBgClipboardSyncEnabled(context: Context): Boolean =
        try {
            prefs(context).getBoolean(KEY_BG_CLIPBOARD_ENABLED, true)
        } catch (e: Exception) {
            Log.w(TAG, "isBgClipboardSyncEnabled failed: ${e.message}")
            false
        }

    fun setBgClipboardSyncEnabled(context: Context, enabled: Boolean) {
        try {
            prefs(context).edit().putBoolean(KEY_BG_CLIPBOARD_ENABLED, enabled).apply()
        } catch (e: Exception) {
            Log.w(TAG, "setBgClipboardSyncEnabled failed: ${e.message}")
        }
    }

    fun saveActivePeer(context: Context, peer: BgPeer) {
        if (peer.address.isBlank() || peer.port <= 0) return
        try {
            val current = getActivePeers(context).toMutableList()
            current.removeAll { it.deviceId == peer.deviceId || (it.address == peer.address && it.port == peer.port) }
            current.add(0, peer)
            val trimmed = current.take(8)
            val arr = JSONArray()
            for (p in trimmed) {
                arr.put(JSONObject().apply {
                    put("deviceId", p.deviceId)
                    put("displayName", p.displayName)
                    put("address", p.address)
                    put("port", p.port)
                    put("accessToken", p.accessToken)
                    put("clipboardSyncEnabled", p.clipboardSyncEnabled)
                })
            }
            prefs(context).edit().putString(KEY_PEERS, arr.toString()).apply()
            Log.i(TAG, "Saved background peer ${peer.displayName} (${peer.address}:${peer.port})")
        } catch (e: Exception) {
            Log.w(TAG, "saveActivePeer failed: ${e.message}")
        }
    }

    fun removeActivePeer(context: Context, deviceId: String?) {
        try {
            if (deviceId.isNullOrBlank()) {
                prefs(context).edit().remove(KEY_PEERS).apply()
                return
            }
            val current = getActivePeers(context).filterNot { it.deviceId == deviceId }
            val arr = JSONArray()
            for (p in current) {
                arr.put(JSONObject().apply {
                    put("deviceId", p.deviceId)
                    put("displayName", p.displayName)
                    put("address", p.address)
                    put("port", p.port)
                    put("accessToken", p.accessToken)
                    put("clipboardSyncEnabled", p.clipboardSyncEnabled)
                })
            }
            prefs(context).edit().putString(KEY_PEERS, arr.toString()).apply()
        } catch (e: Exception) {
            Log.w(TAG, "removeActivePeer failed: ${e.message}")
        }
    }

    fun getActivePeers(context: Context): List<BgPeer> {
        return try {
            val raw = prefs(context).getString(KEY_PEERS, null) ?: return emptyList()
            val arr = JSONArray(raw)
            val out = mutableListOf<BgPeer>()
            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i) ?: continue
                val addr = obj.optString("address", "")
                val port = obj.optInt("port", 0)
                if (addr.isBlank() || port <= 0) continue
                out.add(
                    BgPeer(
                        deviceId = obj.optString("deviceId", addr),
                        displayName = obj.optString("displayName", "Paired PC"),
                        address = addr,
                        port = port,
                        accessToken = obj.optString("accessToken", ""),
                        clipboardSyncEnabled = obj.optBoolean("clipboardSyncEnabled", true)
                    )
                )
            }
            out
        } catch (e: Exception) {
            Log.w(TAG, "getActivePeers failed: ${e.message}")
            emptyList()
        }
    }

    /**
     * Push clipboard text natively over HTTP to all active paired/live-linked peers without
     * needing the React Native JS thread. Acquires short-lived WakeLock + WifiLock for the
     * duration of the POST and releases immediately.
     */
    fun pushClipboardToPeersAsync(
        context: Context,
        text: String,
        triggerLabel: String,
        bypassDedup: Boolean = false,
        onComplete: ((sentCount: Int, totalPeers: Int) -> Unit)? = null
    ) {
        val appCtx = context.applicationContext
        if (text.isEmpty()) {
            onComplete?.invoke(0, 0)
            return
        }
        val peers = getActivePeers(appCtx).filter { it.clipboardSyncEnabled }
        if (peers.isEmpty()) {
            onComplete?.invoke(0, 0)
            return
        }
        if (!bypassDedup && !shouldSyncOutgoing(text)) {
            Log.d(TAG, "Clipboard push skipped (dedup) trigger=$triggerLabel")
            onComplete?.invoke(0, peers.size)
            return
        }
        if (bypassDedup) {
            markHash(sha256Hex(text))
        }

        val hash = sha256Hex(text)
        val selfId = getSelfDeviceId(appCtx)
        val payload = JSONObject().apply {
            put("text", text)
            put("hash", hash)
            put("senderDeviceId", selfId)
            put("timestamp", System.currentTimeMillis())
        }.toString()

        pushExecutor.execute {
            TransferForegroundService.acquireShortLivedRequestLocks(appCtx)
            var sent = 0
            try {
                for (peer in peers) {
                    if (postClipboardToSinglePeer(peer, payload)) {
                        sent += 1
                    }
                }
                Log.i(TAG, "Native clipboard push ($triggerLabel): delivered to $sent/${peers.size} peer(s)")
            } finally {
                TransferForegroundService.releaseTransferLocks()
                onComplete?.invoke(sent, peers.size)
            }
        }
    }

    private fun postClipboardToSinglePeer(peer: BgPeer, payloadJson: String): Boolean {
        return try {
            val url = URL("http://${peer.address}:${peer.port}/v1/clipboard")
            val conn = (url.openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = 4000
                readTimeout = 4000
                doOutput = true
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
                if (peer.accessToken.isNotEmpty()) {
                    setRequestProperty("x-localshare-token", peer.accessToken)
                }
            }
            // Bind route sanity check via LocalNetworkBinder if on an explicit local Wi-Fi link.
            try {
                Socket().use { probe ->
                    LocalNetworkBinder.bindSocket(probe, peer.address)
                    probe.connect(InetSocketAddress(peer.address, peer.port), 1500)
                }
            } catch (probeErr: Exception) {
                Log.d(TAG, "Clipboard pre-connect probe for ${peer.address}:${peer.port}: ${probeErr.message}")
            }
            OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { writer ->
                writer.write(payloadJson)
                writer.flush()
            }
            val code = conn.responseCode
            conn.disconnect()
            code in 200..299
        } catch (e: Exception) {
            Log.w(TAG, "Clipboard push to ${peer.address}:${peer.port} failed: ${e.message}")
            false
        }
    }
}
