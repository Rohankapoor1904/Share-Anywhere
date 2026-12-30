package com.rohan.localshare.storage

import android.app.DownloadManager
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.Settings
import android.webkit.MimeTypeMap
import androidx.core.content.FileProvider
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.UiThreadUtil
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Native Android storage resolver adhering to Scoped Storage and SAF guidelines.
 * Also exposes all-files access management and system clipboard access.
 */
class StorageModule(reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {

    @Volatile private var lastWrittenHash: String = ""
    private var clipListener: ClipboardManager.OnPrimaryClipChangedListener? = null

    override fun getName(): String = "StorageModule"

    override fun invalidate() {
        stopClipboardMonitoring(null)
        super.invalidate()
    }

    private fun sha256(text: String): String {
        val md = MessageDigest.getInstance("SHA-256")
        return md.digest(text.toByteArray(Charsets.UTF_8)).joinToString("") { String.format("%02x", it) }
    }

    private fun sendEvent(eventName: String, params: Any?) {
        if (reactApplicationContext.hasActiveReactInstance()) {
            reactApplicationContext
                .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                .emit(eventName, params)
        }
    }

    @ReactMethod
    fun getDownloadsDirectory(promise: Promise) {
        try {
            val downloadsDir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
            val localShareDir = File(downloadsDir, "LocalShare")
            if (!localShareDir.exists()) {
                localShareDir.mkdirs()
            }
            promise.resolve(localShareDir.absolutePath)
        } catch (e: Exception) {
            val fallback = File(reactApplicationContext.filesDir, "received")
            if (!fallback.exists()) {
                fallback.mkdirs()
            }
            promise.resolve(fallback.absolutePath)
        }
    }

    @ReactMethod
    fun getCacheDirectory(promise: Promise) {
        try {
            val cacheDir = File(reactApplicationContext.cacheDir, "transfers")
            if (!cacheDir.exists()) {
                cacheDir.mkdirs()
            }
            promise.resolve(cacheDir.absolutePath)
        } catch (e: Exception) {
            promise.reject("ERR_CACHE_DIR", e.localizedMessage, e)
        }
    }

    /**
     * Whether the app currently holds MANAGE_EXTERNAL_STORAGE (all-files) access.
     */
    @ReactMethod
    fun hasAllFilesAccess(promise: Promise) {
        try {
            val granted = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                Environment.isExternalStorageManager()
            } else {
                true
            }
            promise.resolve(granted)
        } catch (e: Exception) {
            promise.reject("ERR_ALL_FILES_ACCESS", e.localizedMessage, e)
        }
    }

    /**
     * Launch the system "All files access" settings screen for this app (Android 11+).
     */
    @ReactMethod
    fun requestAllFilesAccess(promise: Promise) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                val intent = Intent(
                    Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
                    Uri.parse("package:${reactApplicationContext.packageName}")
                ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                reactApplicationContext.startActivity(intent)
                promise.resolve(true)
            } else {
                promise.resolve(true)
            }
        } catch (e: Exception) {
            promise.reject("ERR_REQUEST_ALL_FILES_ACCESS", e.localizedMessage, e)
        }
    }

    /**
     * Open a remote media URL in the device's native player/browser.
     */
    private fun resolveMimeType(file: File, explicitMime: String?): String {
        if (!explicitMime.isNullOrBlank() && explicitMime != "application/octet-stream") {
            return explicitMime
        }
        return when (val ext = file.extension.lowercase()) {
            "apk", "xapk", "apkm", "apks" -> "application/vnd.android.package-archive"
            "jpg", "jpeg" -> "image/jpeg"
            "png" -> "image/png"
            "gif" -> "image/gif"
            "webp" -> "image/webp"
            "bmp" -> "image/bmp"
            "heic", "heif" -> "image/heic"
            "mp4", "m4v" -> "video/mp4"
            "mkv" -> "video/x-matroska"
            "webm" -> "video/webm"
            "mov" -> "video/quicktime"
            "avi" -> "video/x-msvideo"
            "3gp" -> "video/3gpp"
            "mp3" -> "audio/mpeg"
            "m4a" -> "audio/mp4"
            "wav" -> "audio/wav"
            "ogg", "opus" -> "audio/ogg"
            "flac" -> "audio/flac"
            "aac" -> "audio/aac"
            "pdf" -> "application/pdf"
            "zip" -> "application/zip"
            "rar" -> "application/vnd.rar"
            "7z" -> "application/x-7z-compressed"
            "txt", "md", "log", "json", "csv", "xml" -> "text/plain"
            else -> MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: "*/*"
        }
    }

    @ReactMethod
    fun openLocalFile(filePath: String, mimeType: String?, showChooser: Boolean, promise: Promise) {
        try {
            val cleanPath = filePath.removePrefix("file://")
            val file = File(cleanPath)
            if (!file.exists()) {
                promise.reject("ERR_FILE_NOT_FOUND", "File does not exist: $cleanPath")
                return
            }
            val resolvedMime = resolveMimeType(file, mimeType)
            val uri = FileProvider.getUriForFile(
                reactApplicationContext,
                "${reactApplicationContext.packageName}.fileprovider",
                file
            )
            val baseIntent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, resolvedMime)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            try {
                if (showChooser) {
                    val chooser = Intent.createChooser(baseIntent, "Open with").apply {
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                    reactApplicationContext.startActivity(chooser)
                } else {
                    reactApplicationContext.startActivity(baseIntent)
                }
                promise.resolve("opened")
            } catch (_: ActivityNotFoundException) {
                val wildcardIntent = Intent(Intent.ACTION_VIEW).apply {
                    setDataAndType(uri, "*/*")
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                try {
                    val chooser = Intent.createChooser(wildcardIntent, "Open with").apply {
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                    reactApplicationContext.startActivity(chooser)
                    promise.resolve("opened")
                } catch (_: ActivityNotFoundException) {
                    openFolderInternal(file)
                    promise.resolve("folder")
                }
            }
        } catch (e: Exception) {
            promise.reject("ERR_OPEN_FILE", e.localizedMessage ?: "Could not open file", e)
        }
    }

    private fun openFolderInternal(target: File) {
        val dir = if (target.isDirectory) target else (target.parentFile ?: target)
        val extRoot = Environment.getExternalStorageDirectory().absolutePath.replace('\\', '/').trimEnd('/')
        val dirAbs = dir.absolutePath.replace('\\', '/')
        if (dirAbs.startsWith(extRoot)) {
            val rel = dirAbs.removePrefix(extRoot).trimStart('/')
            val encodedRel = Uri.encode(rel)
            val docUri = Uri.parse("content://com.android.externalstorage.documents/document/primary%3A$encodedRel")
            val docIntent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(docUri, "vnd.android.document/directory")
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            try {
                reactApplicationContext.startActivity(docIntent)
                return
            } catch (_: Exception) {
                // Fallback to Downloads UI below
            }
        }
        val downloadsIntent = Intent(DownloadManager.ACTION_VIEW_DOWNLOADS).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        reactApplicationContext.startActivity(downloadsIntent)
    }

    @ReactMethod
    fun openContainingFolder(filePath: String, promise: Promise) {
        try {
            val cleanPath = filePath.removePrefix("file://")
            val target = File(cleanPath)
            openFolderInternal(target)
            promise.resolve(true)
        } catch (e: Exception) {
            promise.reject("ERR_OPEN_FOLDER", e.localizedMessage ?: "Could not open folder", e)
        }
    }

    @ReactMethod
    fun openRemoteStreamUrl(url: String, mimeType: String, promise: Promise) {
        try {
            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(Uri.parse(url), mimeType)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            reactApplicationContext.startActivity(intent)
            promise.resolve(true)
        } catch (e: Exception) {
            promise.reject("ERR_OPEN_STREAM", e.localizedMessage, e)
        }
    }

    @ReactMethod
    fun getClipboardText(promise: Promise) {
        val latch = CountDownLatch(1)
        var result = ""
        UiThreadUtil.runOnUiThread {
            try {
                val manager = reactApplicationContext
                    .getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                val clip = manager.primaryClip
                if (clip != null && clip.itemCount > 0) {
                    result = clip.getItemAt(0).coerceToText(reactApplicationContext)?.toString() ?: ""
                }
            } finally {
                latch.countDown()
            }
        }
        latch.await(2, TimeUnit.SECONDS)
        promise.resolve(result)
    }

    @ReactMethod
    fun setClipboardText(text: String, incomingHash: String? = null, promise: Promise) {
        val hash = if (!incomingHash.isNullOrEmpty()) incomingHash else sha256(text)
        lastWrittenHash = hash
        ClipboardSyncState.lastHash = hash
        val latch = CountDownLatch(1)
        UiThreadUtil.runOnUiThread {
            try {
                val manager = reactApplicationContext
                    .getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                manager.setPrimaryClip(ClipData.newPlainText("LocalShare", text))
            } finally {
                latch.countDown()
            }
        }
        latch.await(2, TimeUnit.SECONDS)
        promise.resolve(true)
    }

    @ReactMethod
    fun startClipboardMonitoring(promise: Promise? = null) {
        UiThreadUtil.runOnUiThread {
            try {
                if (clipListener == null) {
                    val manager = reactApplicationContext.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                    clipListener = ClipboardManager.OnPrimaryClipChangedListener {
                        val clip = manager.primaryClip
                        if (clip != null && clip.itemCount > 0) {
                            val text = clip.getItemAt(0).coerceToText(reactApplicationContext)?.toString() ?: ""
                            if (text.isNotEmpty()) {
                                val hash = sha256(text)
                                if (hash != lastWrittenHash && hash != ClipboardSyncState.lastHash) {
                                    lastWrittenHash = hash
                                    ClipboardSyncState.lastHash = hash
                                    val params = Arguments.createMap().apply {
                                        putString("text", text)
                                        putString("hash", hash)
                                        putDouble("timestamp", System.currentTimeMillis().toDouble())
                                    }
                                    sendEvent("ClipboardChanged", params)
                                }
                            }
                        }
                    }
                    manager.addPrimaryClipChangedListener(clipListener)
                }
                promise?.resolve(true)
            } catch (e: Exception) {
                promise?.reject("ERR_CLIPBOARD_MONITOR", e.localizedMessage, e)
            }
        }
    }

    @ReactMethod
    fun stopClipboardMonitoring(promise: Promise? = null) {
        UiThreadUtil.runOnUiThread {
            try {
                if (clipListener != null) {
                    val manager = reactApplicationContext.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                    manager.removePrimaryClipChangedListener(clipListener)
                    clipListener = null
                }
                promise?.resolve(true)
            } catch (e: Exception) {
                promise?.reject("ERR_CLIPBOARD_MONITOR", e.localizedMessage, e)
            }
        }
    }

    @ReactMethod
    fun checkClipboardOnActive(promise: Promise? = null) {
        UiThreadUtil.runOnUiThread {
            try {
                val manager = reactApplicationContext.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                val clip = manager.primaryClip
                if (clip != null && clip.itemCount > 0) {
                    val text = clip.getItemAt(0).coerceToText(reactApplicationContext)?.toString() ?: ""
                    if (text.isNotEmpty()) {
                        val hash = sha256(text)
                        if (hash != lastWrittenHash && hash != ClipboardSyncState.lastHash) {
                            lastWrittenHash = hash
                            ClipboardSyncState.lastHash = hash
                            val params = Arguments.createMap().apply {
                                putString("text", text)
                                putString("hash", hash)
                                putDouble("timestamp", System.currentTimeMillis().toDouble())
                            }
                            sendEvent("ClipboardChanged", params)
                        }
                    }
                }
                promise?.resolve(true)
            } catch (e: Exception) {
                promise?.reject("ERR_CLIPBOARD_CHECK", e.localizedMessage, e)
            }
        }
    }

    @ReactMethod
    fun listReceivedFiles(promise: Promise) {
        Thread {
            try {
                val results = Arguments.createArray()
                val seenNames = mutableSetOf<String>()

                val dirs = mutableListOf<File>()
                try {
                    val downloads = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
                    val localShare = File(downloads, "LocalShare")
                    if (localShare.exists() && localShare.isDirectory) dirs.add(localShare)
                } catch (_: Exception) {}

                val fallback = File(reactApplicationContext.filesDir, "received")
                if (fallback.exists() && fallback.isDirectory) dirs.add(fallback)

                for (dir in dirs) {
                    val files = dir.listFiles() ?: continue
                    for (file in files) {
                        if (file.isFile && !file.name.endsWith(".localshare.part") && seenNames.add(file.name)) {
                            val map = Arguments.createMap().apply {
                                putString("id", "file-${file.absolutePath}")
                                putString("name", file.name)
                                putString("path", file.absolutePath)
                                putDouble("size", file.length().toDouble())
                                putDouble("lastModified", file.lastModified().toDouble())
                            }
                            results.pushMap(map)
                        }
                    }
                }
                promise.resolve(results)
            } catch (e: Exception) {
                promise.reject("ERR_LIST_RECEIVED_FILES", e.localizedMessage, e)
            }
        }.start()
    }

    @ReactMethod
    fun getBackCameraId(promise: Promise) {
        try {
            val manager = reactApplicationContext.getSystemService(Context.CAMERA_SERVICE) as? CameraManager
            if (manager == null) {
                promise.resolve(null)
                return
            }
            val ids = manager.cameraIdList
            var backId: String? = null
            for (id in ids) {
                val chars = manager.getCameraCharacteristics(id)
                val facing = chars.get(CameraCharacteristics.LENS_FACING)
                if (facing == CameraCharacteristics.LENS_FACING_BACK) {
                    backId = id
                    break
                }
            }
            promise.resolve(backId ?: ids.firstOrNull())
        } catch (e: Exception) {
            promise.resolve(null)
        }
    }

    @ReactMethod
    fun getFileSize(fileUri: String, promise: Promise) {
        try {
            val size = if (fileUri.startsWith("content://")) {
                val uri = Uri.parse(fileUri)
                var resolved = -1L
                reactApplicationContext.contentResolver.openAssetFileDescriptor(uri, "r")?.use { afd ->
                    resolved = afd.length
                }
                if (resolved < 0L) {
                    reactApplicationContext.contentResolver.query(
                        uri,
                        arrayOf(android.provider.OpenableColumns.SIZE),
                        null,
                        null,
                        null
                    )?.use { cursor ->
                        if (cursor.moveToFirst()) {
                            val idx = cursor.getColumnIndex(android.provider.OpenableColumns.SIZE)
                            if (idx >= 0 && !cursor.isNull(idx)) resolved = cursor.getLong(idx)
                        }
                    }
                }
                maxOf(0L, resolved)
            } else {
                val clean = if (fileUri.startsWith("file://")) Uri.decode(fileUri.removePrefix("file://")) else fileUri
                File(clean).let { if (it.exists() && it.isFile) it.length() else 0L }
            }
            promise.resolve(size.toDouble())
        } catch (e: Exception) {
            promise.resolve(0.0)
        }
    }

    @ReactMethod
    fun addListener(eventName: String) {
        // Required for RN NativeEventEmitter
    }

    @ReactMethod
    fun removeListeners(count: Int) {
        // Required for RN NativeEventEmitter
    }
}
