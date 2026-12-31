package com.rohan.localshare.storage

import android.app.DownloadManager
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ImageDecoder
import android.graphics.pdf.PdfRenderer
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.ParcelFileDescriptor
import android.provider.Settings
import android.util.Log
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
import java.io.FileInputStream
import java.io.FileOutputStream
import java.security.MessageDigest
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.zip.ZipFile

/**
 * Native Android storage resolver adhering to Scoped Storage and SAF guidelines.
 * Also exposes all-files access management and system clipboard access.
 */
class StorageModule(reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {

    @Volatile private var lastWrittenHash: String = ""
    private var clipListener: ClipboardManager.OnPrimaryClipChangedListener? = null
    private val previewExecutor = Executors.newFixedThreadPool(2)

    override fun getName(): String = "StorageModule"

    override fun invalidate() {
        stopClipboardMonitoring(null)
        previewExecutor.shutdownNow()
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

    private fun resolveReadableFile(rawPath: String): File {
        val cleaned = when {
            rawPath.startsWith("file://") -> {
                val stripped = rawPath.removePrefix("file://")
                try {
                    Uri.decode(stripped) ?: stripped
                } catch (_: Exception) {
                    stripped
                }
            }
            else -> rawPath
        }
        return File(cleaned)
    }

    private fun savePreviewBitmap(bitmap: Bitmap, cacheFile: File, format: Bitmap.CompressFormat = Bitmap.CompressFormat.JPEG, quality: Int = 82): String {
        cacheFile.parentFile?.mkdirs()
        FileOutputStream(cacheFile).use { out ->
            bitmap.compress(format, quality, out)
            out.flush()
        }
        return Uri.fromFile(cacheFile).toString()
    }

    private fun scaleDownIfNeeded(bitmap: Bitmap, maxDim: Int): Bitmap {
        val w = bitmap.width
        val h = bitmap.height
        if (w <= maxDim && h <= maxDim) return bitmap
        val ratio = if (w >= h) maxDim.toFloat() / w else maxDim.toFloat() / h
        val nw = maxOf(1, (w * ratio).toInt())
        val nh = maxOf(1, (h * ratio).toInt())
        return Bitmap.createScaledBitmap(bitmap, nw, nh, true)
    }

    private fun decodeSampledBitmap(file: File, maxDim: Int): Pair<Bitmap?, Pair<Int, Int>> {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            try {
                val src = ImageDecoder.createSource(file)
                var origW = 0
                var origH = 0
                val bmp = ImageDecoder.decodeBitmap(src) { decoder, info, _ ->
                    origW = info.size.width
                    origH = info.size.height
                    val longest = maxOf(origW, origH)
                    if (longest > maxDim) {
                        val scale = maxDim.toFloat() / longest
                        decoder.setTargetSize(maxOf(1, (origW * scale).toInt()), maxOf(1, (origH * scale).toInt()))
                    }
                    decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
                }
                return Pair(bmp, Pair(origW, origH))
            } catch (e: Exception) {
                Log.d("StorageModule", "ImageDecoder failed for ${file.name}, using BitmapFactory: ${e.message}")
            }
        }
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(file.absolutePath, bounds)
        val origW = bounds.outWidth
        val origH = bounds.outHeight
        var sample = 1
        while (origW / sample > maxDim * 2 || origH / sample > maxDim * 2) {
            sample *= 2
        }
        val opts = BitmapFactory.Options().apply { inSampleSize = sample }
        val bmp = BitmapFactory.decodeFile(file.absolutePath, opts)
        return Pair(bmp, Pair(origW, origH))
    }

    private fun resolvePreviewCacheFile(file: File, maxDim: Int, ext: String): File {
        val key = sha256("${file.absolutePath}:${file.length()}:${file.lastModified()}:$maxDim").take(24)
        return File(File(reactApplicationContext.cacheDir, "previews"), "$key.$ext")
    }

    /**
     * Generates a real preview (thumbnail, text snippet, archive listing, or metadata)
     * for any local received file using built-in Android SDK APIs.
     */
    @ReactMethod
    fun getFilePreview(filePath: String, maxDimRaw: Int, promise: Promise) {
        val maxDim = maxDimRaw.coerceIn(120, 1024)
        try {
            previewExecutor.execute {
                try {
                    val file = resolveReadableFile(filePath)
                    val map = Arguments.createMap()
                    val mime = resolveMimeType(file, null)
                    map.putString("mimeType", mime)
                    map.putBoolean("exists", file.exists() && file.isFile)
                    map.putDouble("size", if (file.isFile) file.length().toDouble() else 0.0)
                    if (!file.exists() || !file.isFile) {
                        map.putString("kind", "missing")
                        promise.resolve(map)
                        return@execute
                    }
                    val ext = file.extension.lowercase()
                    when {
                        ext in IMAGE_EXTS -> {
                            map.putString("kind", "image")
                            val cacheFile = resolvePreviewCacheFile(file, maxDim, "jpg")
                            if (cacheFile.exists() && cacheFile.length() > 0L) {
                                map.putString("thumbnailUri", Uri.fromFile(cacheFile).toString())
                            } else {
                                val (bmp, dims) = decodeSampledBitmap(file, maxDim)
                                if (dims.first > 0) map.putInt("width", dims.first)
                                if (dims.second > 0) map.putInt("height", dims.second)
                                if (bmp != null) {
                                    val scaled = scaleDownIfNeeded(bmp, maxDim)
                                    map.putString("thumbnailUri", savePreviewBitmap(scaled, cacheFile))
                                    if (scaled !== bmp) scaled.recycle()
                                    bmp.recycle()
                                }
                            }
                        }
                        ext in VIDEO_EXTS -> {
                            map.putString("kind", "video")
                            val cacheFile = resolvePreviewCacheFile(file, maxDim, "jpg")
                            val retriever = MediaMetadataRetriever()
                            try {
                                retriever.setDataSource(file.absolutePath)
                                retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull()?.let {
                                    map.putDouble("durationMs", it.toDouble())
                                }
                                retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH)?.toIntOrNull()?.let {
                                    map.putInt("width", it)
                                }
                                retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT)?.toIntOrNull()?.let {
                                    map.putInt("height", it)
                                }
                                if (cacheFile.exists() && cacheFile.length() > 0L) {
                                    map.putString("thumbnailUri", Uri.fromFile(cacheFile).toString())
                                } else {
                                    val frame = retriever.getFrameAtTime(1_000_000L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
                                        ?: retriever.frameAtTime
                                    if (frame != null) {
                                        val scaled = scaleDownIfNeeded(frame, maxDim)
                                        map.putString("thumbnailUri", savePreviewBitmap(scaled, cacheFile))
                                        if (scaled !== frame) scaled.recycle()
                                        frame.recycle()
                                    }
                                }
                            } finally {
                                try {
                                    retriever.release()
                                } catch (e: Exception) {
                                    Log.d("StorageModule", "MediaMetadataRetriever release: ${e.message}")
                                }
                            }
                        }
                        ext == "pdf" -> {
                            map.putString("kind", "pdf")
                            val cacheFile = resolvePreviewCacheFile(file, maxDim, "jpg")
                            ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY).use { pfd ->
                                PdfRenderer(pfd).use { renderer ->
                                    map.putInt("pageCount", renderer.pageCount)
                                    if (cacheFile.exists() && cacheFile.length() > 0L) {
                                        map.putString("thumbnailUri", Uri.fromFile(cacheFile).toString())
                                    } else if (renderer.pageCount > 0) {
                                        renderer.openPage(0).use { page ->
                                            val scale = minOf(
                                                maxDim.toFloat() / maxOf(1, page.width),
                                                maxDim.toFloat() / maxOf(1, page.height)
                                            )
                                            val bmpW = maxOf(1, (page.width * scale).toInt())
                                            val bmpH = maxOf(1, (page.height * scale).toInt())
                                            val bmp = Bitmap.createBitmap(bmpW, bmpH, Bitmap.Config.ARGB_8888)
                                            bmp.eraseColor(Color.WHITE)
                                            page.render(bmp, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                                            map.putString("thumbnailUri", savePreviewBitmap(bmp, cacheFile, Bitmap.CompressFormat.JPEG, 86))
                                            bmp.recycle()
                                        }
                                    }
                                }
                            }
                        }
                        ext in AUDIO_EXTS -> {
                            map.putString("kind", "audio")
                            val cacheFile = resolvePreviewCacheFile(file, maxDim, "jpg")
                            val retriever = MediaMetadataRetriever()
                            try {
                                retriever.setDataSource(file.absolutePath)
                                retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull()?.let {
                                    map.putDouble("durationMs", it.toDouble())
                                }
                                retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_TITLE)?.let {
                                    map.putString("title", it)
                                }
                                retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ARTIST)?.let {
                                    map.putString("artist", it)
                                }
                                retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ALBUM)?.let {
                                    map.putString("album", it)
                                }
                                if (cacheFile.exists() && cacheFile.length() > 0L) {
                                    map.putString("thumbnailUri", Uri.fromFile(cacheFile).toString())
                                } else {
                                    val art = retriever.embeddedPicture
                                    if (art != null && art.isNotEmpty()) {
                                        val bmp = BitmapFactory.decodeByteArray(art, 0, art.size)
                                        if (bmp != null) {
                                            val scaled = scaleDownIfNeeded(bmp, maxDim)
                                            map.putString("thumbnailUri", savePreviewBitmap(scaled, cacheFile))
                                            if (scaled !== bmp) scaled.recycle()
                                            bmp.recycle()
                                        }
                                    }
                                }
                            } finally {
                                try {
                                    retriever.release()
                                } catch (e: Exception) {
                                    Log.d("StorageModule", "MediaMetadataRetriever release: ${e.message}")
                                }
                            }
                        }
                        ext in TEXT_EXTS -> {
                            map.putString("kind", "text")
                            val maxBytes = 8192
                            val buf = ByteArray(maxBytes)
                            var totalRead = 0
                            FileInputStream(file).use { input ->
                                while (totalRead < maxBytes) {
                                    val r = input.read(buf, totalRead, maxBytes - totalRead)
                                    if (r <= 0) break
                                    totalRead += r
                                }
                            }
                            map.putString("textPreview", String(buf, 0, totalRead, Charsets.UTF_8))
                            map.putBoolean("truncated", file.length() > totalRead)
                        }
                        ext == "apk" -> {
                            map.putString("kind", "apk")
                            val pm = reactApplicationContext.packageManager
                            val pkgInfo = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                                pm.getPackageArchiveInfo(file.absolutePath, PackageManager.PackageInfoFlags.of(0))
                            } else {
                                @Suppress("DEPRECATION")
                                pm.getPackageArchiveInfo(file.absolutePath, 0)
                            }
                            if (pkgInfo != null) {
                                map.putString("packageName", pkgInfo.packageName ?: "")
                                map.putString("versionName", pkgInfo.versionName ?: "")
                                val appInfo = pkgInfo.applicationInfo
                                if (appInfo != null) {
                                    appInfo.sourceDir = file.absolutePath
                                    appInfo.publicSourceDir = file.absolutePath
                                    val label = pm.getApplicationLabel(appInfo)?.toString()
                                    if (!label.isNullOrBlank()) map.putString("appLabel", label)
                                    val cacheFile = resolvePreviewCacheFile(file, maxDim, "png")
                                    if (cacheFile.exists() && cacheFile.length() > 0L) {
                                        map.putString("thumbnailUri", Uri.fromFile(cacheFile).toString())
                                    } else {
                                        val drawable = pm.getApplicationIcon(appInfo)
                                        val size = minOf(maxDim, 256)
                                        val bmp = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
                                        val canvas = Canvas(bmp)
                                        drawable.setBounds(0, 0, size, size)
                                        drawable.draw(canvas)
                                        map.putString("thumbnailUri", savePreviewBitmap(bmp, cacheFile, Bitmap.CompressFormat.PNG, 95))
                                        bmp.recycle()
                                    }
                                }
                            }
                        }
                        ext in ARCHIVE_EXTS -> {
                            map.putString("kind", "archive")
                            val entriesArr = Arguments.createArray()
                            var count = 0
                            ZipFile(file).use { zf ->
                                val en = zf.entries()
                                while (en.hasMoreElements()) {
                                    val entry = en.nextElement()
                                    count++
                                    if (entriesArr.size() < 25) {
                                        entriesArr.pushString(entry.name)
                                    }
                                }
                            }
                            map.putArray("entries", entriesArr)
                            map.putInt("entryCount", count)
                        }
                        else -> {
                            map.putString("kind", "other")
                        }
                    }
                    promise.resolve(map)
                } catch (e: Exception) {
                    Log.w("StorageModule", "getFilePreview failed for $filePath: ${e.message}")
                    val fallback = Arguments.createMap().apply {
                        putString("kind", "other")
                        putString("error", e.localizedMessage ?: "Preview unavailable")
                    }
                    promise.resolve(fallback)
                }
            }
        } catch (e: Exception) {
            promise.reject("ERR_PREVIEW_FAILED", e.localizedMessage, e)
        }
    }

    @ReactMethod
    fun openLocalFile(filePath: String, mimeType: String?, showChooser: Boolean, promise: Promise) {
        try {
            val file = resolveReadableFile(filePath)
            if (!file.exists()) {
                promise.reject("ERR_FILE_NOT_FOUND", "File does not exist: ${file.absolutePath}")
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
                if (clip != null && clip.itemCount > 0 && !ClipboardSyncState.isSensitiveClip(clip)) {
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
        ClipboardSyncState.markHash(hash)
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
                            if (ClipboardSyncState.isSensitiveClip(clip)) return@OnPrimaryClipChangedListener
                            val text = clip.getItemAt(0).coerceToText(reactApplicationContext)?.toString() ?: ""
                            if (text.isNotEmpty()) {
                                val hash = sha256(text)
                                if (hash != lastWrittenHash && ClipboardSyncState.shouldSyncOutgoing(text)) {
                                    lastWrittenHash = hash
                                    ClipboardSyncState.markHash(hash)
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
                    if (ClipboardSyncState.isSensitiveClip(clip)) {
                        promise?.resolve(true)
                        return@runOnUiThread
                    }
                    val text = clip.getItemAt(0).coerceToText(reactApplicationContext)?.toString() ?: ""
                    if (text.isNotEmpty()) {
                        val hash = sha256(text)
                        if (hash != lastWrittenHash && ClipboardSyncState.shouldSyncOutgoing(text)) {
                            lastWrittenHash = hash
                            ClipboardSyncState.markHash(hash)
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
                } catch (e: Exception) {
                    android.util.Log.d("StorageModule", "Public Downloads/LocalShare unavailable: ${e.message}")
                }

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

    companion object {
        private val IMAGE_EXTS = setOf("jpg", "jpeg", "png", "gif", "webp", "bmp", "heic", "heif")
        private val VIDEO_EXTS = setOf("mp4", "mkv", "mov", "webm", "3gp", "avi", "m4v")
        private val AUDIO_EXTS = setOf("mp3", "m4a", "wav", "ogg", "opus", "flac", "aac")
        private val TEXT_EXTS = setOf(
            "txt", "md", "log", "json", "csv", "xml", "html", "htm",
            "js", "jsx", "ts", "tsx", "py", "kt", "java", "c", "cpp", "h",
            "css", "yaml", "yml", "ini", "cfg", "sh", "bat", "sql", "gradle", "properties", "toml"
        )
        private val ARCHIVE_EXTS = setOf("zip", "jar", "xapk", "apks", "apkm", "docx", "xlsx", "pptx", "odt", "ods")
    }
}
