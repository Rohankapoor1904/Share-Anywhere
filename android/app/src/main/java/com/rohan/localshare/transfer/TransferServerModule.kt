package com.rohan.localshare.transfer

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Environment
import android.webkit.MimeTypeMap
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.UiThreadUtil
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.rohan.localshare.crypto.EphemeralCertModule
import com.rohan.localshare.crypto.HashingModule
import com.rohan.localshare.storage.ClipboardSyncState
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URLDecoder
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import android.content.Intent
import android.content.IntentFilter
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.ThumbnailUtils
import android.net.Uri
import android.os.BatteryManager
import android.os.StatFs
import android.provider.MediaStore
import android.util.Log
import android.util.LruCache

/**
 * Native Android Transfer Server Module handling HTTP requests for the wire protocol.
 * Emits real events: IncomingSession, ReceiveProgress, FileReceived.
 * Requires explicit user approval (native notification + JS prompt) before accepting a session.
 */
class TransferServerModule(
    reactContext: ReactApplicationContext,
    private val certModule: EphemeralCertModule
) : ReactContextBaseJavaModule(reactContext) {

    private var serverSocket: ServerSocket? = null
    private var isRunning = false
    private val threadPool = Executors.newFixedThreadPool(8)
    private val receivedDir: File
    private val chunkEngine: ChunkEngine
    private val activeSessions = ConcurrentHashMap<String, JSONObject>()
    private val pendingApprovals = ConcurrentHashMap<String, CountDownLatch>()
    private val approvalResults = ConcurrentHashMap<String, Boolean>()
    private var selfDeviceId: String = "android-device"
    private var selfDisplayName: String = "Android Phone"
    private var selfPlatform: String = "android"

    data class SessionMetrics(
        val sessionId: String,
        val fileName: String,
        val totalBytes: Long,
        val startTime: Long,
        var transferredBytes: Long = 0L,
        var lastEmittedTime: Long = 0L,
        var lastEmittedBytes: Long = 0L
    )

    private val sessionMetricsMap = ConcurrentHashMap<String, SessionMetrics>()
    /** Sessions the user approved; only these may write file data. */
    private val acceptedSessions: MutableSet<String> = ConcurrentHashMap.newKeySet<String>()
    /** "sessionId:fileId" -> (sha256 hex, byte count) computed while a file streamed in. */
    private val streamDigests = ConcurrentHashMap<String, Pair<String, Long>>()
    private val safeIdPattern = Regex("^[A-Za-z0-9._-]{1,128}$")
    private var lastClipboardHash: String = ""
    private var connectedPeer: JSONObject? = null
    private val thumbnailCache = LruCache<String, ByteArray>(10 * 1024 * 1024)
    private val activeTransferLockCount = AtomicInteger(0)
    private val wifiLock: WifiManager.WifiLock? by lazy {
        try {
            val wm = reactApplicationContext.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
            val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                WifiManager.WIFI_MODE_FULL_LOW_LATENCY
            } else {
                @Suppress("DEPRECATION")
                WifiManager.WIFI_MODE_FULL_HIGH_PERF
            }
            wm?.createWifiLock(mode, "LocalShare:ServerTransferLock")?.apply {
                setReferenceCounted(false)
            }
        } catch (_: Exception) {
            null
        }
    }

    private fun acquireWifiLock() {
        if (activeTransferLockCount.incrementAndGet() == 1) {
            try {
                wifiLock?.let { if (!it.isHeld) it.acquire() }
            } catch (_: Exception) {}
        }
    }

    private fun releaseWifiLock() {
        if (activeTransferLockCount.decrementAndGet() <= 0) {
            activeTransferLockCount.set(0)
            try {
                wifiLock?.let { if (it.isHeld) it.release() }
            } catch (_: Exception) {}
        }
    }

    init {
        receivedDir = resolveReceivedDir(reactContext)
        chunkEngine = ChunkEngine(receivedDir)
    }

    override fun getName(): String = "TransferServerModule"

    /**
     * Pick a writable directory for received files. Public Downloads/LocalShare is used on
     * pre-scoped-storage devices; on Android 10+ (scoped storage) we use the app-private
     * received dir, which is always writable without MANAGE_EXTERNAL_STORAGE.
     */
    private fun resolveReceivedDir(context: ReactApplicationContext): File {
        val fallback = File(context.filesDir, "received")
        if (!fallback.exists()) fallback.mkdirs()
        return try {
            val downloads = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
            val dir = File(downloads, "LocalShare")
            if (!dir.exists()) dir.mkdirs()
            if (dir.isDirectory && dir.canWrite()) dir else fallback
        } catch (e: Exception) {
            fallback
        }
    }

    @ReactMethod
    fun updateDeviceInfo(info: ReadableMap) {
        if (info.hasKey("deviceId")) selfDeviceId = info.getString("deviceId") ?: selfDeviceId
        if (info.hasKey("displayName")) selfDisplayName = info.getString("displayName") ?: selfDisplayName
        if (info.hasKey("platform")) selfPlatform = info.getString("platform") ?: selfPlatform
    }

    @ReactMethod
    fun startServer(port: Int, promise: Promise? = null) {
        if (isRunning) {
            promise?.resolve(port)
            return
        }

        try {
            // Configure SO_RCVBUF before bind() so the kernel advertises a large RFC 1323 TCP window.
            serverSocket = ServerSocket().apply {
                reuseAddress = true
                receiveBufferSize = 1024 * 1024
                bind(InetSocketAddress(port))
            }
            isRunning = true

            threadPool.execute {
                while (isRunning) {
                    try {
                        val clientSocket = serverSocket?.accept() ?: break
                        threadPool.execute {
                            handleClient(clientSocket)
                        }
                    } catch (e: Exception) {
                        if (!isRunning) break
                    }
                }
            }

            promise?.resolve(port)
        } catch (e: Exception) {
            promise?.reject("ERR_SERVER_START_FAILED", e.localizedMessage, e)
        }
    }

    @ReactMethod
    fun stopServer(promise: Promise? = null) {
        isRunning = false
        try {
            serverSocket?.close()
            serverSocket = null
            promise?.resolve(true)
        } catch (e: Exception) {
            promise?.reject("ERR_SERVER_STOP_FAILED", e.localizedMessage, e)
        }
    }

    /**
     * Called from JS when the user accepts or declines an incoming session request.
     * Releases the waiting HTTP handler thread.
     */
    @ReactMethod
    fun respondToSession(sessionId: String, accepted: Boolean, promise: Promise? = null) {
        approvalResults[sessionId] = accepted
        pendingApprovals[sessionId]?.countDown()
        promise?.resolve(true)
    }

    /**
     * The default root directory exposed to a remote explorer.
     * Prefers the shared external storage root when readable, else Downloads, else app files.
     */
    private fun browseRoot(): File {
        val storage = Environment.getExternalStorageDirectory()
        if (storage != null && storage.canRead()) return storage
        val downloads = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
        if (downloads != null && downloads.canRead()) return downloads
        return reactApplicationContext.filesDir
    }

    /**
     * Resolve a client path against the browse root, defaulting to the root.
     */
    private fun resolveFsPath(requested: String?): File {
        val root = browseRoot()
        return if (requested.isNullOrEmpty()) root else File(requested)
    }

    private fun mimeTypeFor(file: File): String {
        val ext = file.extension.lowercase()
        return MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: "application/octet-stream"
    }

    private fun copyRecursive(source: File, destination: File) {
        if (source.isDirectory) {
            if (!destination.exists()) destination.mkdirs()
            source.listFiles()?.forEach { child ->
                copyRecursive(child, File(destination, child.name))
            }
        } else {
            destination.parentFile?.mkdirs()
            FileInputStream(source).use { input ->
                destination.outputStream().use { output -> input.copyTo(output) }
            }
        }
    }

    private fun uniqueFile(candidate: File): File {
        if (!candidate.exists()) return candidate
        val dir = candidate.parentFile ?: File("/")
        val name = candidate.name
        val dot = name.lastIndexOf('.')
        val base = if (dot > 0) name.substring(0, dot) else name
        val ext = if (dot > 0) name.substring(dot) else ""
        var counter = 2
        var next = File(dir, "$base ($counter)$ext")
        while (next.exists()) {
            counter += 1
            next = File(dir, "$base ($counter)$ext")
        }
        return next
    }

    private fun buildFsListing(requested: String?): JSONObject {
        val root = browseRoot()
        val current = resolveFsPath(requested)
        if (!current.exists() || !current.isDirectory) {
            throw IllegalArgumentException("Requested path is not a directory")
        }
        val children = current.listFiles() ?: emptyArray()
        val dirs = children.filter { it.isDirectory }.sortedBy { it.name.lowercase() }
        val files = children.filter { it.isFile }.sortedBy { it.name.lowercase() }

        val entries = JSONArray()
        (dirs + files).forEach { child ->
            entries.put(JSONObject().apply {
                put("name", child.name)
                put("path", child.absolutePath)
                put("isDirectory", child.isDirectory)
                put("size", if (child.isFile) child.length() else 0L)
                put("lastModified", child.lastModified())
                put("mimeType", if (child.isDirectory) "inode/directory" else mimeTypeFor(child))
            })
        }

        val isAtRoot = current.absolutePath == root.absolutePath
        return JSONObject().apply {
            put("currentPath", current.absolutePath)
            put("parentPath", if (isAtRoot) JSONObject.NULL else current.parentFile?.absolutePath)
            put("entries", entries)
        }
    }

    private fun copyFsEntry(body: JSONObject): String {
        val source = File(body.optString("sourcePath"))
        if (!source.exists()) throw IllegalArgumentException("Source does not exist")
        val requestedDest = body.optString("destinationPath", "")
        val destination = if (requestedDest.isEmpty() || File(requestedDest).absolutePath == source.absolutePath) {
            val dot = source.name.lastIndexOf('.')
            val base = if (dot > 0) source.name.substring(0, dot) else source.name
            val ext = if (dot > 0) source.name.substring(dot) else ""
            uniqueFile(File(source.parentFile, "$base (Copy)$ext"))
        } else {
            uniqueFile(File(requestedDest))
        }
        copyRecursive(source, destination)
        return destination.absolutePath
    }

    private fun deleteFsEntry(body: JSONObject): String {
        val target = File(body.optString("path"))
        if (!target.exists()) throw IllegalArgumentException("Path does not exist")
        val deleted = target.absolutePath
        if (!target.deleteRecursively()) {
            throw IllegalStateException("Failed to delete $deleted")
        }
        return deleted
    }

    /**
     * Stream a file to the client with HTTP Range (206) support.
     */
    private fun streamFsFile(output: OutputStream, target: File, rangeHeader: String?) {
        val total = target.length()
        val mime = mimeTypeFor(target)

        if (rangeHeader != null && rangeHeader.startsWith("bytes=")) {
            val spec = rangeHeader.removePrefix("bytes=")
            val dash = spec.indexOf('-')
            val startPart = if (dash >= 0) spec.substring(0, dash) else spec
            val endPart = if (dash >= 0) spec.substring(dash + 1) else ""
            var start = startPart.toLongOrNull() ?: 0L
            var end = endPart.toLongOrNull() ?: (total - 1)
            if (start < 0) start = 0
            if (end >= total) end = total - 1
            if (start > end) {
                output.write("HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */$total\r\nConnection: close\r\n\r\n".toByteArray())
                output.flush()
                return
            }
            val length = end - start + 1
            val header = "HTTP/1.1 206 Partial Content\r\n" +
                    "Content-Type: $mime\r\n" +
                    "Content-Length: $length\r\n" +
                    "Content-Range: bytes $start-$end/$total\r\n" +
                    "Accept-Ranges: bytes\r\n" +
                    "Access-Control-Allow-Origin: *\r\n" +
                    "Access-Control-Allow-Methods: GET, POST, PUT, OPTIONS\r\n" +
                    "Access-Control-Allow-Headers: Content-Type, Range, x-localshare-session-id, x-file-id, x-offset\r\n" +
                    "Connection: close\r\n\r\n"
            output.write(header.toByteArray(Charsets.UTF_8))
            FileInputStream(target).use { fis ->
                fis.channel.position(start)
                val buffer = ByteArray(64 * 1024)
                var remaining = length
                while (remaining > 0) {
                    val read = fis.read(buffer, 0, minOf(buffer.size.toLong(), remaining).toInt())
                    if (read == -1) break
                    output.write(buffer, 0, read)
                    remaining -= read
                }
            }
            output.flush()
            return
        }

        val header = "HTTP/1.1 200 OK\r\n" +
                "Content-Type: $mime\r\n" +
                "Content-Length: $total\r\n" +
                "Accept-Ranges: bytes\r\n" +
                "Access-Control-Allow-Origin: *\r\n" +
                "Access-Control-Allow-Methods: GET, POST, PUT, OPTIONS\r\n" +
                "Access-Control-Allow-Headers: Content-Type, Range, x-localshare-session-id, x-file-id, x-offset\r\n" +
                "Connection: close\r\n\r\n"
        output.write(header.toByteArray(Charsets.UTF_8))
        acquireWifiLock()
        try {
            BufferedInputStream(FileInputStream(target), 256 * 1024).use { input ->
                val buf = ByteArray(256 * 1024)
                while (true) {
                    val r = input.read(buf)
                    if (r == -1) break
                    output.write(buf, 0, r)
                }
            }
            output.flush()
        } finally {
            releaseWifiLock()
        }
    }

    private fun serveThumbnail(output: OutputStream, filePath: String) {
        try {
            val cached = thumbnailCache.get(filePath)
            if (cached != null) {
                val header = "HTTP/1.1 200 OK\r\n" +
                        "Content-Type: image/jpeg\r\n" +
                        "Content-Length: ${cached.size}\r\n" +
                        "Cache-Control: public, max-age=300\r\n" +
                        "Access-Control-Allow-Origin: *\r\n" +
                        "Connection: close\r\n\r\n"
                output.write(header.toByteArray(Charsets.UTF_8))
                output.write(cached)
                output.flush()
                return
            }

            val target = File(filePath)
            if (!target.exists() || !target.isFile) {
                sendJsonResponse(output, 404, JSONObject().put("error", "File not found"))
                return
            }

            val ext = target.extension.lowercase()
            val isVideo = ext in listOf("mp4", "mkv", "webm", "mov", "avi", "3gp")

            val bytes: ByteArray? = if (isVideo) {
                val thumb = ThumbnailUtils.createVideoThumbnail(target.absolutePath, MediaStore.Images.Thumbnails.MINI_KIND)
                if (thumb != null) {
                    val baos = ByteArrayOutputStream()
                    thumb.compress(Bitmap.CompressFormat.JPEG, 80, baos)
                    thumb.recycle()
                    baos.toByteArray()
                } else null
            } else {
                val opts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                BitmapFactory.decodeFile(target.absolutePath, opts)
                var sampleSize = 1
                val reqSize = 240
                while (opts.outWidth / (sampleSize * 2) >= reqSize && opts.outHeight / (sampleSize * 2) >= reqSize) {
                    sampleSize *= 2
                }
                opts.inJustDecodeBounds = false
                opts.inSampleSize = sampleSize
                val bmp = BitmapFactory.decodeFile(target.absolutePath, opts)
                if (bmp != null) {
                    val baos = ByteArrayOutputStream()
                    bmp.compress(Bitmap.CompressFormat.JPEG, 80, baos)
                    bmp.recycle()
                    baos.toByteArray()
                } else null
            }

            if (bytes != null) {
                thumbnailCache.put(filePath, bytes)
                val header = "HTTP/1.1 200 OK\r\n" +
                        "Content-Type: image/jpeg\r\n" +
                        "Content-Length: ${bytes.size}\r\n" +
                        "Cache-Control: public, max-age=300\r\n" +
                        "Access-Control-Allow-Origin: *\r\n" +
                        "Connection: close\r\n\r\n"
                output.write(header.toByteArray(Charsets.UTF_8))
                output.write(bytes)
                output.flush()
            } else {
                sendJsonResponse(output, 404, JSONObject().put("error", "Thumbnail generation failed"))
            }
        } catch (e: Exception) {
            sendJsonResponse(output, 500, JSONObject().put("error", e.message ?: "Thumbnail error"))
        }
    }

    private data class IndexedMediaEntry(
        val name: String,
        val path: String,
        val size: Long,
        val lastModified: Long,
        val mimeType: String
    )

    private fun hasAllFilesAccess(): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            Environment.isExternalStorageManager()
        } else {
            true
        }
    }

    private fun whatsappDirectories(storageRoot: File?): List<File> {
        if (storageRoot == null) return emptyList()
        return listOf(
            File(storageRoot, "Android/media/com.whatsapp/WhatsApp/Media"),
            File(storageRoot, "WhatsApp/Media"),
            File(storageRoot, "Android/media/com.whatsapp.w4b/WhatsApp Business/Media"),
            File(storageRoot, "WhatsApp Business/Media")
        )
    }

    private fun bluetoothDirectories(storageRoot: File?, downloadsDir: File?): List<File> {
        val list = mutableListOf<File>()
        if (storageRoot != null) list.add(File(storageRoot, "Bluetooth"))
        if (downloadsDir != null) list.add(File(downloadsDir, "Bluetooth"))
        return list
    }

    private fun queryMediaStoreEntries(
        uri: Uri,
        target: MutableMap<String, IndexedMediaEntry>,
        extFilter: Set<String>? = null,
        pathPredicate: ((String) -> Boolean)? = null,
        maxRows: Int = 10000
    ) {
        val projection = arrayOf(
            MediaStore.MediaColumns.DATA,
            MediaStore.MediaColumns.DISPLAY_NAME,
            MediaStore.MediaColumns.SIZE,
            MediaStore.MediaColumns.DATE_MODIFIED,
            MediaStore.MediaColumns.MIME_TYPE
        )
        val selection = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            "${MediaStore.MediaColumns.IS_PENDING} = 0"
        } else {
            null
        }
        try {
            reactApplicationContext.contentResolver.query(
                uri,
                projection,
                selection,
                null,
                "${MediaStore.MediaColumns.DATE_MODIFIED} DESC"
            )?.use { cursor ->
                val dataCol = cursor.getColumnIndex(MediaStore.MediaColumns.DATA)
                val modCol = cursor.getColumnIndex(MediaStore.MediaColumns.DATE_MODIFIED)
                val mimeCol = cursor.getColumnIndex(MediaStore.MediaColumns.MIME_TYPE)
                if (dataCol < 0) return
                var count = 0
                while (cursor.moveToNext() && count < maxRows) {
                    val filePath = cursor.getString(dataCol) ?: continue
                    if (filePath.isEmpty()) continue
                    if (pathPredicate != null && !pathPredicate(filePath)) continue
                    val file = File(filePath)
                    if (!file.exists() || !file.isFile || !file.canRead() || file.name.startsWith(".")) continue
                    val ext = file.extension.lowercase()
                    if (extFilter != null && !extFilter.contains(ext)) continue
                    val absPath = file.absolutePath
                    if (!target.containsKey(absPath)) {
                        val modSec = if (modCol >= 0) cursor.getLong(modCol) else 0L
                        val lastMod = if (modSec > 0L) maxOf(modSec * 1000L, file.lastModified()) else file.lastModified()
                        val mime = if (mimeCol >= 0) cursor.getString(mimeCol) else null
                        target[absPath] = IndexedMediaEntry(
                            name = file.name,
                            path = absPath,
                            size = file.length(),
                            lastModified = lastMod,
                            mimeType = if (!mime.isNullOrEmpty()) mime else mimeTypeFor(file)
                        )
                    }
                    count++
                }
            }
        } catch (e: SecurityException) {
            Log.w("TransferServerModule", "MediaStore permission missing for $uri: ${e.message}")
        } catch (e: Exception) {
            Log.w("TransferServerModule", "MediaStore query failed for $uri: ${e.message}")
        }
    }

    private fun walkDirectoryTree(
        rootDir: File?,
        maxDepth: Int,
        respectNomedia: Boolean,
        maxCollect: Int,
        target: MutableMap<String, IndexedMediaEntry>,
        visitedDirs: MutableSet<String>,
        extFilter: Set<String>? = null
    ) {
        if (rootDir == null || !rootDir.exists() || !rootDir.isDirectory) return

        fun walk(dir: File, depth: Int) {
            if (depth > maxDepth || target.size >= maxCollect) return
            val dirPath = dir.absolutePath
            if (!visitedDirs.add(dirPath)) return
            if (respectNomedia && MediaCategoryClassifier.hasNomediaMarker(dir)) return
            val files = dir.listFiles() ?: return
            for (f in files) {
                if (target.size >= maxCollect) break
                if (f.name.startsWith(".")) continue
                if (f.isDirectory) {
                    if (!MediaCategoryClassifier.shouldSkipDirectory(f.name, f.absolutePath)) {
                        walk(f, depth + 1)
                    }
                } else if (f.isFile && f.canRead()) {
                    val ext = f.extension.lowercase()
                    if (extFilter == null || extFilter.contains(ext)) {
                        val absPath = f.absolutePath
                        if (!target.containsKey(absPath)) {
                            target[absPath] = IndexedMediaEntry(
                                name = f.name,
                                path = absPath,
                                size = f.length(),
                                lastModified = f.lastModified(),
                                mimeType = mimeTypeFor(f)
                            )
                        }
                    }
                }
            }
        }

        walk(rootDir, 0)
    }

    private fun queryMediaCategories(rawType: String, limit: Int, offset: Int): JSONObject {
        val type = MediaCategoryClassifier.normalizeType(rawType)
        val clampedLimit = limit.coerceIn(1, 1000)
        val clampedOffset = offset.coerceAtLeast(0)
        val collected = LinkedHashMap<String, IndexedMediaEntry>()
        val visitedDirs = HashSet<String>()
        val allFilesAccess = hasAllFilesAccess()

        val storageRoot = Environment.getExternalStorageDirectory()
        val dcimDir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DCIM)
        val picturesDir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_PICTURES)
        val moviesDir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_MOVIES)
        val musicDir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_MUSIC)
        val downloadsDir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
        val documentsDir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOCUMENTS)
        val whatsappDirs = whatsappDirectories(storageRoot)
        val bluetoothDirs = bluetoothDirectories(storageRoot, downloadsDir)

        when (type) {
            "images" -> {
                queryMediaStoreEntries(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, collected, maxRows = 15000)
                val dirs = listOfNotNull(dcimDir, picturesDir, downloadsDir)
                for (d in dirs) {
                    walkDirectoryTree(d, 6, true, 15000, collected, visitedDirs, MediaCategoryClassifier.IMAGE_EXTS)
                }
            }
            "videos" -> {
                queryMediaStoreEntries(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, collected, maxRows = 10000)
                val dirs = listOfNotNull(dcimDir, moviesDir, picturesDir, downloadsDir)
                for (d in dirs) {
                    walkDirectoryTree(d, 6, true, 10000, collected, visitedDirs, MediaCategoryClassifier.VIDEO_EXTS)
                }
            }
            "audio" -> {
                queryMediaStoreEntries(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, collected, maxRows = 10000)
                val dirs = listOfNotNull(
                    musicDir,
                    downloadsDir,
                    storageRoot?.let { File(it, "Recordings") },
                    storageRoot?.let { File(it, "Audiobooks") },
                    storageRoot?.let { File(it, "Podcasts") },
                    storageRoot?.let { File(it, "Ringtones") }
                )
                for (d in dirs) {
                    walkDirectoryTree(d, 6, true, 10000, collected, visitedDirs, MediaCategoryClassifier.AUDIO_EXTS)
                }
            }
            "documents", "archives", "apks" -> {
                val exts = MediaCategoryClassifier.extensionsFor(type)
                if (allFilesAccess && storageRoot != null) {
                    walkDirectoryTree(storageRoot, 8, false, 10000, collected, visitedDirs, exts)
                } else {
                    val dirs = listOfNotNull(downloadsDir, documentsDir) + whatsappDirs + bluetoothDirs
                    for (d in dirs) {
                        walkDirectoryTree(d, 6, false, 10000, collected, visitedDirs, exts)
                    }
                    queryMediaStoreEntries(
                        MediaStore.Files.getContentUri("external"),
                        collected,
                        extFilter = exts,
                        maxRows = 10000
                    )
                }
            }
            "whatsapp" -> {
                for (d in whatsappDirs) {
                    walkDirectoryTree(d, 6, false, 10000, collected, visitedDirs, null)
                }
                queryMediaStoreEntries(
                    MediaStore.Files.getContentUri("external"),
                    collected,
                    pathPredicate = { MediaCategoryClassifier.isWhatsAppPath(it) },
                    maxRows = 10000
                )
            }
            "bluetooth" -> {
                for (d in bluetoothDirs) {
                    walkDirectoryTree(d, 6, false, 10000, collected, visitedDirs, null)
                }
            }
            "downloads" -> {
                walkDirectoryTree(downloadsDir, 6, false, 10000, collected, visitedDirs, null)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    queryMediaStoreEntries(MediaStore.Downloads.EXTERNAL_CONTENT_URI, collected, maxRows = 10000)
                }
            }
            "recent" -> {
                queryMediaStoreEntries(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, collected, maxRows = 300)
                queryMediaStoreEntries(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, collected, maxRows = 150)
                queryMediaStoreEntries(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, collected, maxRows = 150)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    queryMediaStoreEntries(MediaStore.Downloads.EXTERNAL_CONTENT_URI, collected, maxRows = 150)
                }
                val dirs = listOfNotNull(downloadsDir, documentsDir, dcimDir, picturesDir) + whatsappDirs + bluetoothDirs
                for (d in dirs) {
                    walkDirectoryTree(d, 5, false, collected.size + 300, collected, visitedDirs, null)
                }
            }
            else -> {
                if (storageRoot != null) {
                    walkDirectoryTree(storageRoot, 6, false, 5000, collected, visitedDirs, null)
                }
            }
        }

        val sorted = collected.values.sortedByDescending { it.lastModified }
        val total = sorted.size
        val paged = sorted.drop(clampedOffset).take(clampedLimit)

        val entriesArr = JSONArray()
        for (item in paged) {
            entriesArr.put(JSONObject().apply {
                put("name", item.name)
                put("path", item.path)
                put("isDirectory", false)
                put("size", item.size)
                put("lastModified", item.lastModified)
                put("mimeType", item.mimeType)
            })
        }

        return JSONObject().apply {
            put("type", rawType)
            put("total", total)
            put("offset", clampedOffset)
            put("limit", clampedLimit)
            put("hasAllFilesAccess", allFilesAccess)
            put("entries", entriesArr)
        }
    }

    private fun queryCategoryCounts(): JSONObject {
        val allFilesAccess = hasAllFilesAccess()
        val storageRoot = Environment.getExternalStorageDirectory()
        val dcimDir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DCIM)
        val picturesDir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_PICTURES)
        val moviesDir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_MOVIES)
        val musicDir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_MUSIC)
        val downloadsDir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
        val documentsDir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOCUMENTS)
        val whatsappDirs = whatsappDirectories(storageRoot)
        val bluetoothDirs = bluetoothDirectories(storageRoot, downloadsDir)

        val imagePaths = HashSet<String>()
        val videoPaths = HashSet<String>()
        val audioPaths = HashSet<String>()
        val documentPaths = HashSet<String>()
        val archivePaths = HashSet<String>()
        val apkPaths = HashSet<String>()
        val whatsappPaths = HashSet<String>()
        val downloadPaths = HashSet<String>()
        val bluetoothPaths = HashSet<String>()

        fun collectMediaStorePaths(uri: Uri, dest: MutableSet<String>, extFilter: Set<String>? = null) {
            val tmp = LinkedHashMap<String, IndexedMediaEntry>()
            queryMediaStoreEntries(uri, tmp, extFilter = extFilter, maxRows = 25000)
            dest.addAll(tmp.keys)
        }

        collectMediaStorePaths(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, imagePaths)
        collectMediaStorePaths(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, videoPaths)
        collectMediaStorePaths(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, audioPaths)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            collectMediaStorePaths(MediaStore.Downloads.EXTERNAL_CONTENT_URI, downloadPaths)
        }

        val downloadsPathStr = downloadsDir?.absolutePath
        val mediaDirsSet = listOfNotNull(dcimDir, picturesDir, moviesDir, musicDir, downloadsDir)
            .map { it.absolutePath.replace('\\', '/').lowercase() }

        fun classifyFile(file: File, inNomedia: Boolean) {
            val absPath = file.absolutePath
            val ext = file.extension.lowercase()
            if (!inNomedia) {
                val normLower = absPath.replace('\\', '/').lowercase()
                val inMediaDir = mediaDirsSet.any { normLower.startsWith("$it/") }
                if (inMediaDir) {
                    if (MediaCategoryClassifier.IMAGE_EXTS.contains(ext)) imagePaths.add(absPath)
                    else if (MediaCategoryClassifier.VIDEO_EXTS.contains(ext)) videoPaths.add(absPath)
                    else if (MediaCategoryClassifier.AUDIO_EXTS.contains(ext)) audioPaths.add(absPath)
                }
            }
            if (MediaCategoryClassifier.DOCUMENT_EXTS.contains(ext)) documentPaths.add(absPath)
            else if (MediaCategoryClassifier.ARCHIVE_EXTS.contains(ext)) archivePaths.add(absPath)
            else if (MediaCategoryClassifier.APK_EXTS.contains(ext)) apkPaths.add(absPath)

            if (MediaCategoryClassifier.isWhatsAppPath(absPath)) whatsappPaths.add(absPath)
            if (MediaCategoryClassifier.isUnderDirectory(absPath, downloadsPathStr)) downloadPaths.add(absPath)
            if (MediaCategoryClassifier.isBluetoothPath(absPath)) bluetoothPaths.add(absPath)
        }

        val visitedDirs = HashSet<String>()
        var walkedCount = 0
        val maxWalkCount = 25000

        fun singlePassWalk(dir: File?, depth: Int, maxDepth: Int, inNomedia: Boolean) {
            if (dir == null || depth > maxDepth || walkedCount >= maxWalkCount) return
            if (!dir.exists() || !dir.isDirectory) return
            if (!visitedDirs.add(dir.absolutePath)) return
            val dirNomedia = inNomedia || MediaCategoryClassifier.hasNomediaMarker(dir)
            val files = dir.listFiles() ?: return
            for (f in files) {
                if (walkedCount >= maxWalkCount) break
                if (f.name.startsWith(".")) continue
                if (f.isDirectory) {
                    if (!MediaCategoryClassifier.shouldSkipDirectory(f.name, f.absolutePath)) {
                        singlePassWalk(f, depth + 1, maxDepth, dirNomedia)
                    }
                } else if (f.isFile && f.canRead()) {
                    walkedCount++
                    classifyFile(f, dirNomedia)
                }
            }
        }

        if (allFilesAccess && storageRoot != null) {
            singlePassWalk(storageRoot, 0, 8, false)
        } else {
            val dirsToScan = listOfNotNull(
                dcimDir,
                picturesDir,
                moviesDir,
                musicDir,
                downloadsDir,
                documentsDir,
                storageRoot?.let { File(it, "Recordings") }
            ) + whatsappDirs + bluetoothDirs
            for (d in dirsToScan) {
                singlePassWalk(d, 0, 6, false)
            }
            val mediaFilesMap = LinkedHashMap<String, IndexedMediaEntry>()
            queryMediaStoreEntries(MediaStore.Files.getContentUri("external"), mediaFilesMap, maxRows = 15000)
            for (entry in mediaFilesMap.values) {
                val f = File(entry.path)
                val ext = f.extension.lowercase()
                if (MediaCategoryClassifier.DOCUMENT_EXTS.contains(ext)) documentPaths.add(entry.path)
                else if (MediaCategoryClassifier.ARCHIVE_EXTS.contains(ext)) archivePaths.add(entry.path)
                else if (MediaCategoryClassifier.APK_EXTS.contains(ext)) apkPaths.add(entry.path)
                if (MediaCategoryClassifier.isWhatsAppPath(entry.path)) whatsappPaths.add(entry.path)
            }
        }

        return JSONObject().apply {
            put("images", imagePaths.size)
            put("videos", videoPaths.size)
            put("audio", audioPaths.size)
            put("documents", documentPaths.size)
            put("archives", archivePaths.size)
            put("apks", apkPaths.size)
            put("whatsapp", whatsappPaths.size)
            put("downloads", downloadPaths.size)
            put("bluetooth", bluetoothPaths.size)
            put("hasAllFilesAccess", allFilesAccess)
        }
    }

    private fun searchFsFiles(query: String): JSONObject {
        val collected = LinkedHashMap<String, IndexedMediaEntry>()
        if (query.trim().isEmpty()) {
            return JSONObject().apply {
                put("query", query)
                put("count", 0)
                put("entries", JSONArray())
            }
        }
        val q = query.lowercase().trim()
        val storageRoot = Environment.getExternalStorageDirectory()
        val downloadsDir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
        val documentsDir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOCUMENTS)
        val dcimDir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DCIM)
        val picturesDir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_PICTURES)
        val moviesDir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_MOVIES)
        val musicDir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_MUSIC)

        val visitedDirs = HashSet<String>()
        val maxResults = 200

        fun walk(dir: File?, depth: Int, maxDepth: Int) {
            if (dir == null || depth > maxDepth || collected.size >= maxResults) return
            if (!dir.exists() || !dir.isDirectory) return
            if (!visitedDirs.add(dir.absolutePath)) return
            val files = dir.listFiles() ?: return
            for (f in files) {
                if (collected.size >= maxResults) break
                if (f.name.startsWith(".")) continue
                if (f.isDirectory) {
                    if (!MediaCategoryClassifier.shouldSkipDirectory(f.name, f.absolutePath)) {
                        walk(f, depth + 1, maxDepth)
                    }
                } else if (f.isFile && f.canRead() && f.name.lowercase().contains(q)) {
                    val absPath = f.absolutePath
                    if (!collected.containsKey(absPath)) {
                        collected[absPath] = IndexedMediaEntry(
                            name = f.name,
                            path = absPath,
                            size = f.length(),
                            lastModified = f.lastModified(),
                            mimeType = mimeTypeFor(f)
                        )
                    }
                }
            }
        }

        if (hasAllFilesAccess() && storageRoot != null) {
            walk(storageRoot, 0, 7)
        } else {
            val searchDirs = listOfNotNull(
                downloadsDir, documentsDir, dcimDir, picturesDir, moviesDir, musicDir
            ) + whatsappDirectories(storageRoot) + bluetoothDirectories(storageRoot, downloadsDir)
            for (d in searchDirs) {
                walk(d, 0, 6)
            }
            queryMediaStoreEntries(
                MediaStore.Files.getContentUri("external"),
                collected,
                pathPredicate = { File(it).name.lowercase().contains(q) },
                maxRows = maxResults
            )
        }

        val sorted = collected.values.sortedByDescending { it.lastModified }.take(maxResults)
        val entriesArr = JSONArray()
        for (item in sorted) {
            entriesArr.put(JSONObject().apply {
                put("name", item.name)
                put("path", item.path)
                put("isDirectory", false)
                put("size", item.size)
                put("lastModified", item.lastModified)
                put("mimeType", item.mimeType)
            })
        }

        return JSONObject().apply {
            put("query", query)
            put("count", sorted.size)
            put("entries", entriesArr)
        }
    }

    /**
     * Read the system clipboard text on the main UI thread.
     */
    private fun readClipboardText(): String {
        var result = ""
        val latch = CountDownLatch(1)
        UiThreadUtil.runOnUiThread {
            try {
                val manager = reactApplicationContext.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                val clip = manager.primaryClip
                if (clip != null && clip.itemCount > 0) {
                    result = clip.getItemAt(0).coerceToText(reactApplicationContext)?.toString() ?: ""
                }
            } finally {
                latch.countDown()
            }
        }
        latch.await(2, TimeUnit.SECONDS)
        return result
    }

    /**
     * Write text to the system clipboard on the main UI thread.
     */
    private fun writeClipboardText(text: String) {
        val latch = CountDownLatch(1)
        UiThreadUtil.runOnUiThread {
            try {
                val manager = reactApplicationContext.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                manager.setPrimaryClip(ClipData.newPlainText("LocalShare", text))
            } finally {
                latch.countDown()
            }
        }
        latch.await(2, TimeUnit.SECONDS)
    }

    /**
     * Extract and URL-decode a query parameter from a raw request target (e.g. "/x?path=%2Fa").
     */
    private fun urlQueryParam(requestTarget: String, key: String): String? {
        val qIndex = requestTarget.indexOf('?')
        if (qIndex < 0) return null
        val query = requestTarget.substring(qIndex + 1)
        for (pair in query.split("&")) {
            if (pair.isEmpty()) continue
            val eq = pair.indexOf('=')
            val rawKey = if (eq >= 0) pair.substring(0, eq) else pair
            if (rawKey != key) continue
            val rawValue = if (eq >= 0) pair.substring(eq + 1) else ""
            return try {
                URLDecoder.decode(rawValue, "UTF-8")
            } catch (e: Exception) {
                rawValue
            }
        }
        return null
    }

    /**
     * Read a single HTTP header line (terminated by CRLF) directly from the raw stream,
     * one byte at a time. Returns null at EOF. Never buffers binary body bytes.
     */
    private fun readHeaderLine(input: InputStream): String? {
        val sb = java.lang.StringBuilder()
        var prev = -1
        while (true) {
            val curr = input.read()
            if (curr == -1) {
                return if (sb.isEmpty()) null else sb.toString()
            }
            if (prev == '\r'.code && curr == '\n'.code) {
                sb.setLength(sb.length - 1)
                return sb.toString()
            }
            sb.append(curr.toChar())
            prev = curr
        }
    }

    private fun handleClient(clientSocket: Socket) {
        try {
            clientSocket.tcpNoDelay = true
            clientSocket.soTimeout = 120_000
            clientSocket.receiveBufferSize = 1024 * 1024
            clientSocket.sendBufferSize = 1024 * 1024
            clientSocket.use { s ->
                val input = BufferedInputStream(s.getInputStream(), 256 * 1024)
                val output = s.getOutputStream()

                val requestLine = readHeaderLine(input) ?: return
                val parts = requestLine.split(" ")
                if (parts.size < 2) return

                val method = parts[0].uppercase()
                val requestTarget = parts[1]
                // Strip any query string so route matching is exact; queries are read via urlQueryParam.
                val path = requestTarget.substringBefore('?')

                val headers = mutableMapOf<String, String>()
                while (true) {
                    val line = readHeaderLine(input) ?: break
                    if (line.isEmpty()) break
                    val colonIdx = line.indexOf(":")
                    if (colonIdx > 0) {
                        val key = line.substring(0, colonIdx).trim().lowercase()
                        val value = line.substring(colonIdx + 1).trim()
                        headers[key] = value
                    }
                }

                if (method == "OPTIONS") {
                    sendCorsPreflight(output)
                    return
                }

                val contentLength = headers["content-length"]?.toIntOrNull() ?: 0
                // Long form for streamed uploads, which can exceed 2 GB.
                val contentLengthLong = headers["content-length"]?.toLongOrNull() ?: 0L
                val isChunked = headers["transfer-encoding"]?.contains("chunked", ignoreCase = true) == true

                // Read exactly contentLength bytes of the request body from the raw stream.
                fun readFixedBody(): ByteArray {
                    if (contentLength <= 0) return ByteArray(0)
                    val body = ByteArray(contentLength)
                    var read = 0
                    while (read < contentLength) {
                        val r = input.read(body, read, contentLength - read)
                        if (r == -1) break
                        read += r
                    }
                    return if (read == contentLength) body else body.copyOf(read)
                }

                /**
                 * Decode an RFC 7230 chunked body. Node's http client (used by the PC
                 * gateway) omits Content-Length and streams chunked, so reading a fixed
                 * length silently produced an empty body and broke every PC handshake.
                 */
                fun readChunkedBody(): ByteArray {
                    val out = java.io.ByteArrayOutputStream()
                    while (true) {
                        val sizeLine = readHeaderLine(input) ?: break
                        if (sizeLine.isEmpty()) continue
                        val sizeHex = sizeLine.substringBefore(';').trim()
                        val size = sizeHex.toIntOrNull(16) ?: break
                        if (size == 0) {
                            // Consume optional trailers up to the terminating blank line.
                            while (true) {
                                val trailer = readHeaderLine(input) ?: break
                                if (trailer.isEmpty()) break
                            }
                            break
                        }
                        val chunk = ByteArray(size)
                        var read = 0
                        while (read < size) {
                            val r = input.read(chunk, read, size - read)
                            if (r == -1) break
                            read += r
                        }
                        out.write(chunk, 0, read)
                        // Each chunk is followed by CRLF.
                        readHeaderLine(input)
                    }
                    return out.toByteArray()
                }

                fun readBody(): ByteArray = if (isChunked) readChunkedBody() else readFixedBody()

                when {
                    path == "/v1/info" && method == "GET" -> {
                        val json = JSONObject().apply {
                            put("deviceId", selfDeviceId)
                            put("displayName", selfDisplayName)
                            put("fingerprint", certModule.getFingerprint())
                            put("port", s.localPort)
                            put("platform", selfPlatform)
                            put("useTls", false)
                        }
                        sendJsonResponse(output, 200, json)
                    }

                    (path == "/api/localsend/v2/info" || path == "/v2/info") && method == "GET" -> {
                        val json = JSONObject().apply {
                            put("alias", selfDisplayName)
                            put("version", "2.2")
                            put("deviceModel", "Android")
                            put("deviceType", "mobile")
                            put("fingerprint", certModule.getFingerprint())
                            put("port", s.localPort)
                            put("protocol", "http")
                            put("download", true)
                        }
                        sendJsonResponse(output, 200, json)
                    }

                    path == "/v1/session" && method == "POST" -> {
                        val bodyStr = String(readBody(), Charsets.UTF_8)
                        val sessionJson = JSONObject(bodyStr)
                        val sessionId = sessionJson.optString("sessionId")
                        if (!safeIdPattern.matches(sessionId)) {
                            sendJsonResponse(output, 400, JSONObject().put("error", "invalid_session_id"))
                            return
                        }
                        if (activeSessions.size >= 64 && !activeSessions.containsKey(sessionId)) {
                            sendJsonResponse(output, 429, JSONObject().put("error", "too_many_sessions"))
                            return
                        }
                        val senderName = sessionJson.optJSONObject("sender")
                            ?.optString("displayName")
                            ?.takeIf { it.isNotEmpty() }
                            ?: "Nearby Device"
                        val filesArray = sessionJson.optJSONArray("files") ?: JSONArray()
                        var totalBytes = 0L
                        val firstFileName = if (filesArray.length() > 0) {
                            filesArray.optJSONObject(0)?.optString("fileName") ?: "file"
                        } else "file"
                        for (i in 0 until filesArray.length()) {
                            totalBytes += filesArray.optJSONObject(i)?.optLong("fileSize") ?: 0L
                        }

                        activeSessions[sessionId] = sessionJson
                        sessionMetricsMap[sessionId] = SessionMetrics(
                            sessionId = sessionId,
                            fileName = if (filesArray.length() == 1) firstFileName else "${filesArray.length()} files",
                            totalBytes = totalBytes,
                            startTime = System.currentTimeMillis()
                        )

                        // Register the latch BEFORE emitting to JS.
                        val latch = CountDownLatch(1)
                        pendingApprovals[sessionId] = latch

                        // Notify JS (prompt + metadata) and raise a high-priority OS notification.
                        val params = Arguments.createMap().apply {
                            putString("sessionId", sessionId)
                            putString("rawJson", bodyStr)
                            putString("senderName", senderName)
                            putInt("fileCount", filesArray.length())
                            putDouble("totalBytes", totalBytes.toDouble())
                        }
                        sendEvent("IncomingSession", params)
                        showIncomingRequestNotification(sessionId, senderName, filesArray.length())

                        // Wait for explicit user approval (max 30 seconds).
                        latch.await(30, TimeUnit.SECONDS)
                        val accepted = approvalResults.remove(sessionId) ?: false
                        pendingApprovals.remove(sessionId)

                        if (!accepted) {
                            sessionMetricsMap.remove(sessionId)
                            val rejectResp = JSONObject().apply {
                                put("sessionId", sessionId)
                                put("accepted", false)
                                put("reason", "rejected_by_user")
                            }
                            sendJsonResponse(output, 200, rejectResp)
                        } else {
                            // Compute resume map
                            val resumeObj = JSONObject()
                            for (i in 0 until filesArray.length()) {
                                val fileObj = filesArray.optJSONObject(i) ?: continue
                                val fileId = fileObj.getString("fileId")
                                val offset = chunkEngine.getResumeOffset(fileId)
                                resumeObj.put(fileId, offset)
                            }

                            acceptedSessions.add(sessionId)
                            val resp = JSONObject().apply {
                                put("sessionId", sessionId)
                                put("accepted", true)
                                put("resume", resumeObj)
                                // Senders may upload each file as one request to /v1/stream.
                                put("stream", true)
                            }
                            sendJsonResponse(output, 200, resp)
                        }
                    }

                    path == "/v1/stream" && method == "PUT" -> {
                        // The rest of one file in a single request, written and hashed as it arrives.
                        val sessionId = headers["x-localshare-session-id"] ?: ""
                        val fileId = headers["x-file-id"] ?: ""
                        val offset = headers["x-offset"]?.toLongOrNull() ?: -1L
                        val fileObj = activeSessions[sessionId]?.optJSONArray("files")?.let { arr ->
                            (0 until arr.length())
                                .mapNotNull { arr.optJSONObject(it) }
                                .firstOrNull { it.optString("fileId") == fileId }
                        }
                        val declaredSize = fileObj?.optLong("fileSize", 0L) ?: 0L
                        val partFile = File(receivedDir, "$fileId.localshare.part")
                        val existingBytes = if (partFile.isFile) partFile.length() else 0L
                        val validId = safeIdPattern.matches(fileId) && !fileId.all { it == '.' }

                        if (!acceptedSessions.contains(sessionId) || fileObj == null || !validId) {
                            sendJsonResponse(output, 403, JSONObject().put("error", "Unknown or unapproved session/file"))
                        } else if (isChunked || offset < 0 || offset > existingBytes) {
                            sendJsonResponse(
                                output,
                                409,
                                JSONObject().put("error", "Bad offset or body encoding").put("expectedOffset", existingBytes)
                            )
                        } else if (offset + contentLengthLong > declaredSize) {
                            sendJsonResponse(output, 413, JSONObject().put("error", "Upload exceeds the declared file size"))
                        } else {
                            val digestKey = "$sessionId:$fileId"
                            streamDigests.remove(digestKey)
                            val digest = if (offset == 0L) java.security.MessageDigest.getInstance("SHA-256") else null
                            val buffer = ByteArray(512 * 1024)
                            var received = 0L
                            acquireWifiLock()
                            try {
                                if (offset == 0L) {
                                    BufferedOutputStream(FileOutputStream(partFile, false), 512 * 1024).use { bos ->
                                        while (received < contentLengthLong) {
                                            val toRead = minOf(buffer.size.toLong(), contentLengthLong - received).toInt()
                                            val r = input.read(buffer, 0, toRead)
                                            if (r == -1) break
                                            bos.write(buffer, 0, r)
                                            digest?.update(buffer, 0, r)
                                            received += r
                                            emitReceiveProgress(sessionId, fileId, received, false)
                                        }
                                        bos.flush()
                                    }
                                } else {
                                    val stageBuf = ByteArray(512 * 1024)
                                    var stagePos = 0
                                    java.io.RandomAccessFile(partFile, "rw").use { raf ->
                                        raf.setLength(offset)
                                        raf.seek(offset)
                                        while (received < contentLengthLong) {
                                            val toRead = minOf(buffer.size.toLong(), contentLengthLong - received).toInt()
                                            val r = input.read(buffer, 0, toRead)
                                            if (r == -1) break
                                            digest?.update(buffer, 0, r)
                                            if (stagePos + r > stageBuf.size) {
                                                if (stagePos > 0) {
                                                    raf.write(stageBuf, 0, stagePos)
                                                    stagePos = 0
                                                }
                                            }
                                            if (r >= stageBuf.size) {
                                                raf.write(buffer, 0, r)
                                            } else {
                                                System.arraycopy(buffer, 0, stageBuf, stagePos, r)
                                                stagePos += r
                                            }
                                            received += r
                                            emitReceiveProgress(sessionId, fileId, offset + received, false)
                                        }
                                        if (stagePos > 0) {
                                            raf.write(stageBuf, 0, stagePos)
                                        }
                                    }
                                }
                            } finally {
                                releaseWifiLock()
                            }
                            // Sender disconnected: keep the partial file so the next session resumes from it.
                            if (received < contentLengthLong) return
                            if (digest != null) {
                                val hex = digest.digest().joinToString("") { String.format("%02x", it) }
                                streamDigests[digestKey] = Pair(hex, offset + received)
                            }
                            emitReceiveProgress(sessionId, fileId, offset + received, true)
                            val ack = JSONObject().apply {
                                put("sessionId", sessionId)
                                put("fileId", fileId)
                                put("offset", offset)
                                put("received", received)
                            }
                            sendJsonResponse(output, 200, ack)
                        }
                    }

                    path == "/v1/chunk" && method == "PUT" -> {
                        val sessionId = headers["x-localshare-session-id"] ?: ""
                        val fileId = headers["x-file-id"] ?: ""
                        val offset = headers["x-offset"]?.toLongOrNull() ?: 0L
                        streamDigests.remove("$sessionId:$fileId")

                        val writtenLength: Long
                        if (contentLength > 0 && !isChunked) {
                            chunkEngine.writeChunkFromStream(fileId, offset, input, contentLength.toLong())
                            writtenLength = contentLength.toLong()
                        } else {
                            val chunkBytes = readBody()
                            chunkEngine.writeChunk(fileId, offset, chunkBytes)
                            writtenLength = chunkBytes.size.toLong()
                        }

                        val metrics = sessionMetricsMap[sessionId]
                        val now = System.currentTimeMillis()
                        val transferred = offset + writtenLength
                        if (metrics != null) {
                            metrics.transferredBytes = transferred
                            val elapsed = now - metrics.lastEmittedTime
                            if (elapsed >= 150 || (metrics.totalBytes > 0 && transferred >= metrics.totalBytes)) {
                                val speed = if (elapsed > 0) {
                                    ((transferred - metrics.lastEmittedBytes) * 1000.0) / elapsed
                                } else {
                                    0.0
                                }
                                metrics.lastEmittedTime = now
                                metrics.lastEmittedBytes = transferred

                                val progressParams = Arguments.createMap().apply {
                                    putString("sessionId", sessionId)
                                    putString("fileId", fileId)
                                    putString("fileName", metrics.fileName)
                                    putDouble("transferredBytes", transferred.toDouble())
                                    putDouble("totalBytes", metrics.totalBytes.toDouble())
                                    putDouble("speed", speed)
                                    putString("direction", "receive")
                                    putString("status", "in_progress")
                                }
                                sendEvent("ReceiveProgress", progressParams)
                            }
                        } else {
                            val progressParams = Arguments.createMap().apply {
                                putString("sessionId", sessionId)
                                putString("fileId", fileId)
                                putString("fileName", fileId)
                                putDouble("transferredBytes", transferred.toDouble())
                                putDouble("totalBytes", transferred.toDouble())
                                putDouble("speed", 0.0)
                                putString("direction", "receive")
                                putString("status", "in_progress")
                            }
                            sendEvent("ReceiveProgress", progressParams)
                        }

                        val ack = JSONObject().apply {
                            put("sessionId", sessionId)
                            put("fileId", fileId)
                            put("offset", offset)
                            put("received", writtenLength)
                        }
                        sendJsonResponse(output, 200, ack)
                    }

                    path == "/v1/file/commit" && method == "POST" -> {
                        val commitJson = JSONObject(String(readBody(), Charsets.UTF_8))
                        val sessionId = commitJson.optString("sessionId")
                        val fileId = commitJson.optString("fileId")
                        val expectedSha256 = commitJson.optString("sha256")

                        val partFile = File(receivedDir, "$fileId.localshare.part")
                        // Reuse the hash computed while the file streamed in when it covers the
                        // whole file; otherwise (chunked or resumed upload) read the file back.
                        val cachedDigest = streamDigests.remove("$sessionId:$fileId")
                        val actualSha = when {
                            !partFile.exists() -> ""
                            cachedDigest != null && cachedDigest.second == partFile.length() -> cachedDigest.first
                            else -> HashingModule.computeSha256(partFile)
                        }

                        val sessionJson = activeSessions[sessionId]
                        val advertisedName = sessionJson?.optJSONArray("files")?.let { filesArr ->
                            (0 until filesArr.length())
                                .mapNotNull { filesArr.optJSONObject(it) }
                                .firstOrNull { it.optString("fileId") == fileId }
                                ?.optString("fileName")
                        }
                        val originalName = advertisedName
                            ?.let { File(it).name }
                            ?.takeIf { it.isNotEmpty() && it != "." && it != ".." }
                            ?: fileId

                        val verified = actualSha.equals(expectedSha256, ignoreCase = true)
                        val resp = JSONObject().apply {
                            put("sessionId", sessionId)
                            put("fileId", fileId)
                            put("verified", verified)
                        }

                        if (verified) {
                            val finalFile = chunkEngine.commitFile(fileId, originalName)
                            resp.put("savedPath", finalFile.absolutePath)

                            try {
                                android.media.MediaScannerConnection.scanFile(
                                    reactApplicationContext,
                                    arrayOf(finalFile.absolutePath),
                                    null,
                                    null
                                )
                            } catch (_: Exception) {}

                            val metrics = sessionMetricsMap.remove(sessionId)
                            val eventParams = Arguments.createMap().apply {
                                putString("sessionId", sessionId)
                                putString("fileId", fileId)
                                putString("fileName", finalFile.name)
                                putString("savedPath", finalFile.absolutePath)
                                putDouble("fileSize", finalFile.length().toDouble())
                                putDouble("totalBytes", (metrics?.totalBytes ?: finalFile.length()).toDouble())
                            }
                            sendEvent("FileReceived", eventParams)
                        }

                        sendJsonResponse(output, if (verified) 200 else 400, resp)
                    }

                    path == "/v1/fs/list" && method == "GET" -> {
                        val requested = urlQueryParam(requestTarget, "path")
                        try {
                            val listing = buildFsListing(requested)
                            listing.put(
                                "hasAllFilesAccess",
                                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) Environment.isExternalStorageManager() else true
                            )
                            sendJsonResponse(output, 200, listing)
                        } catch (e: Exception) {
                            sendJsonResponse(output, 404, JSONObject().put("error", e.message ?: "List failed"))
                        }
                    }

                    path == "/v1/fs/download" && method == "GET" -> {
                        val requested = urlQueryParam(requestTarget, "path")
                        val target = if (requested.isNullOrEmpty()) null else File(requested)
                        if (target == null || !target.exists() || !target.isFile) {
                            sendJsonResponse(output, 404, JSONObject().put("error", "File not found"))
                        } else {
                            val header = "HTTP/1.1 200 OK\r\n" +
                                    "Content-Type: application/octet-stream\r\n" +
                                    "Content-Length: ${target.length()}\r\n" +
                                    "Content-Disposition: attachment; filename=\"${target.name}\"\r\n" +
                                    "Access-Control-Allow-Origin: *\r\n" +
                                    "Access-Control-Allow-Methods: GET, POST, PUT, OPTIONS\r\n" +
                                    "Access-Control-Allow-Headers: Content-Type, Range, x-localshare-session-id, x-file-id, x-offset\r\n" +
                                    "Connection: close\r\n\r\n"
                            output.write(header.toByteArray(Charsets.UTF_8))
                            acquireWifiLock()
                            try {
                                BufferedInputStream(FileInputStream(target), 256 * 1024).use { fileIn ->
                                    val buf = ByteArray(256 * 1024)
                                    while (true) {
                                        val r = fileIn.read(buf)
                                        if (r == -1) break
                                        output.write(buf, 0, r)
                                    }
                                }
                                output.flush()
                            } finally {
                                releaseWifiLock()
                            }
                        }
                    }

                    path == "/v1/fs/stream" && method == "GET" -> {
                        val requested = urlQueryParam(requestTarget, "path")
                        val target = if (requested.isNullOrEmpty()) null else File(requested)
                        if (target == null || !target.exists() || !target.isFile) {
                            sendJsonResponse(output, 404, JSONObject().put("error", "File not found"))
                        } else {
                            streamFsFile(output, target, headers["range"])
                        }
                    }

                    path == "/v1/fs/copy" && method == "POST" -> {
                        try {
                            val newPath = copyFsEntry(JSONObject(String(readBody(), Charsets.UTF_8)))
                            sendJsonResponse(output, 200, JSONObject().apply {
                                put("success", true)
                                put("newPath", newPath)
                            })
                        } catch (e: Exception) {
                            sendJsonResponse(output, 400, JSONObject().put("error", e.message ?: "Copy failed"))
                        }
                    }

                    path == "/v1/fs/delete" && method == "POST" -> {
                        try {
                            val deletedPath = deleteFsEntry(JSONObject(String(readBody(), Charsets.UTF_8)))
                            sendJsonResponse(output, 200, JSONObject().apply {
                                put("success", true)
                                put("deletedPath", deletedPath)
                            })
                        } catch (e: Exception) {
                            sendJsonResponse(output, 400, JSONObject().put("error", e.message ?: "Delete failed"))
                        }
                    }

                    path == "/v1/telemetry" && method == "GET" -> {
                        val iFilter = IntentFilter(Intent.ACTION_BATTERY_CHANGED)
                        val bStatus = reactApplicationContext.registerReceiver(null, iFilter)
                        val level = bStatus?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
                        val scale = bStatus?.getIntExtra(BatteryManager.EXTRA_SCALE, -1) ?: -1
                        val batteryPct = if (level >= 0 && scale > 0) (level * 100 / scale) else 100
                        val status = bStatus?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
                        val isCharging = status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL

                        val stat = StatFs(Environment.getExternalStorageDirectory().path)
                        val blockSize = stat.blockSizeLong
                        val totalStorage = stat.blockCountLong * blockSize
                        val freeStorage = stat.availableBlocksLong * blockSize

                        val telemetry = JSONObject().apply {
                            put("platform", "android")
                            put("deviceModel", "${Build.MANUFACTURER} ${Build.MODEL}")
                            put("battery", JSONObject().apply {
                                put("level", batteryPct)
                                put("charging", isCharging)
                                put("hasBattery", true)
                            })
                            put("storage", JSONObject().apply {
                                put("freeBytes", freeStorage)
                                put("totalBytes", totalStorage)
                            })
                            put("memory", JSONObject().apply {
                                val runtime = Runtime.getRuntime()
                                put("freeBytes", runtime.freeMemory())
                                put("totalBytes", runtime.totalMemory())
                            })
                        }
                        sendJsonResponse(output, 200, telemetry)
                    }

                    path == "/v1/fs/category-counts" && method == "GET" -> {
                        val countsJson = queryCategoryCounts()
                        sendJsonResponse(output, 200, countsJson)
                    }

                    path == "/v1/fs/categories" && method == "GET" -> {
                        val type = urlQueryParam(requestTarget, "type") ?: "photos"
                        val limit = urlQueryParam(requestTarget, "limit")?.toIntOrNull() ?: 60
                        val offset = urlQueryParam(requestTarget, "offset")?.toIntOrNull() ?: 0
                        val categoriesJson = queryMediaCategories(type, limit, offset)
                        sendJsonResponse(output, 200, categoriesJson)
                    }

                    path == "/v1/fs/search" && method == "GET" -> {
                        val q = urlQueryParam(requestTarget, "q") ?: ""
                        val searchJson = searchFsFiles(q)
                        sendJsonResponse(output, 200, searchJson)
                    }

                    path == "/v1/fs/thumbnail" && method == "GET" -> {
                        val requested = urlQueryParam(requestTarget, "path")
                        if (requested.isNullOrEmpty()) {
                            sendJsonResponse(output, 400, JSONObject().put("error", "Missing path"))
                        } else {
                            serveThumbnail(output, requested)
                        }
                    }

                    path == "/v1/live/connect" && method == "POST" -> {
                        val bodyStr = String(readBody(), Charsets.UTF_8)
                        val body = JSONObject(bodyStr)
                        var resolvedAddress = body.optString("address", "")
                        val socketRemote = s.inetAddress?.hostAddress?.removePrefix("/")?.substringBefore('%') ?: ""
                        if (socketRemote.isNotEmpty() && socketRemote != "127.0.0.1" && socketRemote != "::1" && socketRemote != "0.0.0.0") {
                            resolvedAddress = socketRemote
                            body.put("address", resolvedAddress)
                        } else if (resolvedAddress.isEmpty() || resolvedAddress == "127.0.0.1" || resolvedAddress == "0.0.0.0") {
                            resolvedAddress = if (socketRemote.isNotEmpty()) socketRemote else "127.0.0.1"
                            body.put("address", resolvedAddress)
                        }
                        connectedPeer = body
                        val resp = JSONObject().apply {
                            put("connected", true)
                            put("device", JSONObject().apply {
                                put("deviceId", selfDeviceId)
                                put("displayName", selfDisplayName)
                                put("platform", selfPlatform)
                                put("port", s.localPort)
                            })
                            put("currentClipboard", readClipboardText())
                        }
                        val eventParams = Arguments.createMap().apply {
                            putString("deviceId", body.optString("deviceId"))
                            putString("displayName", body.optString("displayName"))
                            putString("address", resolvedAddress)
                            putInt("port", body.optInt("port", 53318))
                            putString("platform", body.optString("platform"))
                            // Token the connecting PC issued so this phone can call it back.
                            putString("accessToken", body.optString("accessToken", ""))
                        }
                        sendEvent("LivePeerConnected", eventParams)
                        sendJsonResponse(output, 200, resp)
                    }

                    path == "/v1/live/disconnect" && method == "POST" -> {
                        connectedPeer = null
                        sendEvent("LivePeerDisconnected", null)
                        sendJsonResponse(output, 200, JSONObject().put("disconnected", true))
                    }

                    path == "/v1/live/ping" && (method == "GET" || method == "POST") -> {
                        sendJsonResponse(output, 200, JSONObject().apply {
                            put("status", "ok")
                            put("pong", true)
                            put("timestamp", System.currentTimeMillis())
                        })
                    }

                    path == "/v1/clipboard" && method == "GET" -> {
                        sendJsonResponse(output, 200, JSONObject().apply {
                            put("text", readClipboardText())
                            put("hash", lastClipboardHash)
                            put("timestamp", System.currentTimeMillis())
                        })
                    }

                    path == "/v1/clipboard" && method == "POST" -> {
                        val body = JSONObject(String(readBody(), Charsets.UTF_8))
                        val text = body.optString("text", "")
                        val hash = body.optString("hash", "")
                        val senderId = body.optString("senderDeviceId", "")

                        val incomingHash = if (hash.isNotEmpty()) hash else {
                            val md = java.security.MessageDigest.getInstance("SHA-256")
                            md.digest(text.toByteArray(Charsets.UTF_8)).joinToString("") { String.format("%02x", it) }
                        }

                        if (incomingHash.isNotEmpty() && (incomingHash == lastClipboardHash || incomingHash == ClipboardSyncState.lastHash)) {
                            sendJsonResponse(output, 200, JSONObject().apply {
                                put("success", true)
                                put("ignored", true)
                            })
                        } else {
                            if (incomingHash.isNotEmpty()) {
                                lastClipboardHash = incomingHash
                                ClipboardSyncState.lastHash = incomingHash
                            }
                            writeClipboardText(text)
                            val eventParams = Arguments.createMap().apply {
                                putString("text", text)
                                putString("hash", incomingHash)
                                putString("senderDeviceId", senderId)
                                putDouble("timestamp", System.currentTimeMillis().toDouble())
                            }
                            sendEvent("ClipboardSynced", eventParams)
                            sendJsonResponse(output, 200, JSONObject().put("success", true))
                        }
                    }

                    else -> {
                        sendJsonResponse(output, 404, JSONObject().put("error", "Not found"))
                    }
                }
            }
        } catch (e: Exception) {
            // Socket disconnects or malformed requests must never crash the app.
            e.printStackTrace()
        }
    }

    /**
     * True when this app is allowed to post notifications on the running OS version.
     */
    private fun canPostNotifications(): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            reactApplicationContext.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) ==
                android.content.pm.PackageManager.PERMISSION_GRANTED
        } else {
            NotificationManagerCompat.from(reactApplicationContext).areNotificationsEnabled()
        }
    }

    private fun showIncomingRequestNotification(sessionId: String, senderName: String, fileCount: Int) {
        // Posting without POST_NOTIFICATIONS throws SecurityException on Android 13+.
        if (!canPostNotifications()) return
        try {
            val manager = reactApplicationContext.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val channel = NotificationChannel(
                    REQUEST_CHANNEL_ID,
                    "Incoming Transfer Requests",
                    NotificationManager.IMPORTANCE_HIGH
                ).apply {
                    description = "Alerts when a nearby device wants to send files"
                }
                manager.createNotificationChannel(channel)
            }

            val notification = NotificationCompat.Builder(reactApplicationContext, REQUEST_CHANNEL_ID)
                .setContentTitle("Incoming file transfer")
                .setContentText("Incoming file transfer from $senderName ($fileCount file(s))")
                .setSmallIcon(android.R.drawable.stat_sys_download)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setAutoCancel(true)
                .build()

            manager.notify(REQUEST_NOTIFICATION_ID + (sessionId.hashCode() and 0xFFFF), notification)
        } catch (e: Exception) {
            e.printStackTrace()
        }
    }

    private fun sendCorsPreflight(output: OutputStream) {
        val header = "HTTP/1.1 204 No Content\r\n" +
                "Access-Control-Allow-Origin: *\r\n" +
                "Access-Control-Allow-Methods: GET, POST, PUT, OPTIONS\r\n" +
                "Access-Control-Allow-Headers: Content-Type, Range, x-localshare-session-id, x-file-id, x-offset\r\n" +
                "Access-Control-Max-Age: 86400\r\n" +
                "Connection: close\r\n\r\n"
        output.write(header.toByteArray(Charsets.UTF_8))
        output.flush()
    }

    /**
     * Emit ReceiveProgress for a file at most every 150 ms (always when [force]).
     */
    private fun emitReceiveProgress(sessionId: String, fileId: String, transferred: Long, force: Boolean) {
        val metrics = sessionMetricsMap[sessionId] ?: return
        metrics.transferredBytes = transferred
        val now = System.currentTimeMillis()
        val elapsed = now - metrics.lastEmittedTime
        if (!force && elapsed < 150) return
        val speed = if (elapsed > 0) ((transferred - metrics.lastEmittedBytes) * 1000.0) / elapsed else 0.0
        metrics.lastEmittedTime = now
        metrics.lastEmittedBytes = transferred
        val params = Arguments.createMap().apply {
            putString("sessionId", sessionId)
            putString("fileId", fileId)
            putString("fileName", metrics.fileName)
            putDouble("transferredBytes", transferred.toDouble())
            putDouble("totalBytes", metrics.totalBytes.toDouble())
            putDouble("speed", speed)
            putString("direction", "receive")
            putString("status", "in_progress")
        }
        sendEvent("ReceiveProgress", params)
    }

    private fun sendJsonResponse(output: OutputStream, statusCode: Int, json: JSONObject) {
        val bytes = json.toString().toByteArray(Charsets.UTF_8)
        val statusText = if (statusCode == 200) "OK" else if (statusCode == 404) "Not Found" else "Error"
        val header = "HTTP/1.1 $statusCode $statusText\r\n" +
                "Content-Type: application/json; charset=utf-8\r\n" +
                "Content-Length: ${bytes.size}\r\n" +
                "Access-Control-Allow-Origin: *\r\n" +
                "Access-Control-Allow-Methods: GET, POST, PUT, OPTIONS\r\n" +
                "Access-Control-Allow-Headers: Content-Type, Range, x-localshare-session-id, x-file-id, x-offset\r\n" +
                "Connection: close\r\n\r\n"
        output.write(header.toByteArray(Charsets.UTF_8))
        output.write(bytes)
        output.flush()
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

    companion object {
        const val REQUEST_CHANNEL_ID = "localshare_incoming_requests"
        const val REQUEST_NOTIFICATION_ID = 53400
    }
}
