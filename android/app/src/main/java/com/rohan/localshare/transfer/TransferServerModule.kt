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
import com.facebook.react.modules.core.DeviceEventManagerModule
import android.os.Handler
import android.os.Looper
import com.rohan.localshare.crypto.EphemeralCertModule
import com.rohan.localshare.crypto.HashingModule
import com.rohan.localshare.discovery.UdpDiscoveryBeacon
import com.rohan.localshare.service.NotificationHelper
import com.rohan.localshare.service.TransferForegroundService
import com.rohan.localshare.storage.ClipboardSyncState
import java.nio.ByteBuffer
import java.util.concurrent.atomic.AtomicLong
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
import java.security.SecureRandom
import java.util.Collections
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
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
    private var secureServerSocket: ServerSocket? = null
    private var secureAcceptThread: Thread? = null
    @Volatile private var securePort: Int = 0
    @Volatile private var isRunning = false
    private var acceptThread: Thread? = null
    private var sessionPruneExecutor: ScheduledExecutorService? = null
    private val threadPool = Executors.newFixedThreadPool(16)
    private val receivedDir: File
    private val chunkEngine: ChunkEngine
    private val activeSessions = ConcurrentHashMap<String, JSONObject>()
    private val sessionTimestamps = ConcurrentHashMap<String, Long>()
    private val pendingApprovals = ConcurrentHashMap<String, CountDownLatch>()
    private val approvalResults = ConcurrentHashMap<String, Boolean>()
    /** Reason returned to the sender when the session is rejected (e.g. pin_required). */
    private val approvalReasons = ConcurrentHashMap<String, String>()
    private val pairedTokenHashes: MutableList<String> = Collections.synchronizedList(mutableListOf())
    private val secureRandom = SecureRandom()
    private val countsCacheLock = Any()
    private var cachedCountsJson: JSONObject? = null
    private var cachedCountsAtMs: Long = 0L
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
        var lastEmittedBytes: Long = 0L,
        val remainingFileIds: MutableSet<String> = ConcurrentHashMap.newKeySet<String>()
    )

    private val sessionMetricsMap = ConcurrentHashMap<String, SessionMetrics>()
    /** Sessions the user approved; only these may write file data. */
    private val acceptedSessions: MutableSet<String> = ConcurrentHashMap.newKeySet<String>()
    /** Per-session random secret required on /v1/stream, /v1/chunk, /v1/file/commit, /v1/cancel. */
    private val sessionTokens = ConcurrentHashMap<String, String>()
    /** "sessionId:fileId" -> (sha256 hex, byte count) computed while a file streamed in. */
    private val streamDigests = ConcurrentHashMap<String, Pair<String, Long>>()
    /** "sessionId:fileId" -> aggregate bytes received across parallel /v1/range streams. */
    private val parallelRangeBytes = ConcurrentHashMap<String, AtomicLong>()
    /** "sessionId:fileId" -> completed [start, end) ranges for contiguous resume calculation. */
    private val parallelCompletedRanges = ConcurrentHashMap<String, MutableList<Pair<Long, Long>>>()
    private val parallelRangeGuard = Any()
    private val safeIdPattern = Regex("^[A-Za-z0-9._-]{1,128}$")
    @Volatile private var lastClipboardHash: String = ""
    private val activeSockets: MutableSet<Socket> = ConcurrentHashMap.newKeySet<Socket>()
    private var connectedPeer: JSONObject? = null
    private val thumbnailCache = object : LruCache<String, ByteArray>(10 * 1024 * 1024) {
        override fun sizeOf(key: String, value: ByteArray): Int = value.size
    }
    private val inFlightSessions = ConcurrentHashMap<String, AtomicInteger>()
    private val connectionKeepAlive = ThreadLocal.withInitial { false }
    private val activeTransferLockCount = AtomicInteger(0)
    private val wifiLockSync = Any()

    private fun acquireWifiLock() {
        var started = false
        synchronized(wifiLockSync) {
            if (activeTransferLockCount.incrementAndGet() == 1) {
                started = true
            }
        }
        TransferForegroundService.acquireTransferLocks(reactApplicationContext)
        if (started) {
            sendEvent("TransferActivityChanged", Arguments.createMap().apply {
                putBoolean("active", true)
                putString("direction", "receive")
            })
        }
    }

    private fun releaseWifiLock() {
        var stopped = false
        synchronized(wifiLockSync) {
            if (activeTransferLockCount.decrementAndGet() <= 0) {
                activeTransferLockCount.set(0)
                stopped = true
            }
        }
        TransferForegroundService.releaseTransferLocks()
        if (stopped) {
            sendEvent("TransferActivityChanged", Arguments.createMap().apply {
                putBoolean("active", false)
                putString("direction", "receive")
            })
        }
    }

    private fun recordCompletedRange(key: String, start: Long, end: Long) {
        synchronized(parallelRangeGuard) {
            val list = parallelCompletedRanges.getOrPut(key) { mutableListOf() }
            list.add(Pair(start, end))
        }
    }

    private fun computeContiguousResumeOffset(key: String, partFile: File): Long {
        synchronized(parallelRangeGuard) {
            val ranges = parallelCompletedRanges[key]
            if (ranges.isNullOrEmpty()) {
                return if (partFile.isFile) partFile.length() else 0L
            }
            val sorted = ranges.sortedBy { it.first }
            var contiguous = 0L
            for ((s, e) in sorted) {
                if (s <= contiguous) {
                    if (e > contiguous) contiguous = e
                } else {
                    break
                }
            }
            return contiguous
        }
    }

    private fun enterSessionWork(sessionId: String) {
        inFlightSessions.computeIfAbsent(sessionId) { AtomicInteger(0) }.incrementAndGet()
        sessionTimestamps[sessionId] = System.currentTimeMillis()
    }

    private fun leaveSessionWork(sessionId: String) {
        sessionTimestamps[sessionId] = System.currentTimeMillis()
        inFlightSessions[sessionId]?.let { count ->
            if (count.decrementAndGet() <= 0) {
                inFlightSessions.remove(sessionId, count)
            }
        }
    }

    private fun connHeader(keepAlive: Boolean = connectionKeepAlive.get() == true): String {
        return if (keepAlive) "keep-alive" else "close"
    }

    init {
        LocalNetworkBinder.init(reactContext)
        receivedDir = resolveReceivedDir(reactContext)
        chunkEngine = ChunkEngine(receivedDir)
        loadPersistedTokens()
    }

    private fun tokenPrefs() = reactApplicationContext.getSharedPreferences("localshare_paired_tokens", Context.MODE_PRIVATE)

    private fun loadPersistedTokens() {
        try {
            val raw = tokenPrefs().getString("hashes_json", null) ?: return
            val arr = JSONArray(raw)
            synchronized(pairedTokenHashes) {
                pairedTokenHashes.clear()
                for (i in 0 until arr.length()) {
                    val h = arr.optString(i)
                    if (h.length == 64) pairedTokenHashes.add(h)
                }
            }
        } catch (e: Exception) {
            Log.w("TransferServerModule", "Failed loading persisted paired tokens: ${e.message}")
        }
    }

    private fun persistTokens() {
        try {
            val arr = JSONArray()
            synchronized(pairedTokenHashes) { pairedTokenHashes.forEach { arr.put(it) } }
            tokenPrefs().edit().putString("hashes_json", arr.toString()).apply()
        } catch (e: Exception) {
            Log.w("TransferServerModule", "Failed persisting paired tokens: ${e.message}")
        }
    }

    private fun issueAccessToken(): String {
        val raw = ByteArray(24)
        secureRandom.nextBytes(raw)
        val token = raw.joinToString("") { "%02x".format(it) }
        val hash = TransferSecurityHelper.sha256Hex(token)
        synchronized(pairedTokenHashes) {
            pairedTokenHashes.remove(hash)
            pairedTokenHashes.add(0, hash)
            while (pairedTokenHashes.size > 20) pairedTokenHashes.removeAt(pairedTokenHashes.size - 1)
        }
        persistTokens()
        return token
    }

    private fun hasValidAccessToken(headers: Map<String, String>, queryToken: String?): Boolean {
        val token = TransferSecurityHelper.extractToken(headers, queryToken)
        if (token.isEmpty()) return false
        val incomingHash = TransferSecurityHelper.sha256Hex(token)
        synchronized(pairedTokenHashes) {
            return pairedTokenHashes.any { stored -> TransferSecurityHelper.constantTimeEquals(stored, incomingHash) }
        }
    }

    private fun invalidateCategoryCountsCache() {
        synchronized(countsCacheLock) {
            cachedCountsJson = null
            cachedCountsAtMs = 0L
        }
    }

    private fun issueSessionToken(sessionId: String): String {
        val raw = ByteArray(24)
        secureRandom.nextBytes(raw)
        val token = raw.joinToString("") { "%02x".format(it) }
        sessionTokens[sessionId] = token
        return token
    }

    private fun hasValidSessionToken(sessionId: String, headers: Map<String, String>): Boolean {
        val expected = sessionTokens[sessionId] ?: return false
        val provided = headers["x-localshare-session-token"].orEmpty()
        return provided.isNotEmpty() && TransferSecurityHelper.constantTimeEquals(expected, provided)
    }

    private fun cleanupSessionResources(sessionId: String, removeParts: Boolean) {
        val sessionJson = activeSessions.remove(sessionId)
        acceptedSessions.remove(sessionId)
        sessionTokens.remove(sessionId)
        sessionMetricsMap.remove(sessionId)
        sessionTimestamps.remove(sessionId)
        approvalResults.remove(sessionId)
        pendingApprovals.remove(sessionId)?.countDown()
        NotificationHelper.cancelRequestNotification(reactApplicationContext, sessionId)
        if (removeParts && sessionJson != null) {
            val filesArr = sessionJson.optJSONArray("files")
            if (filesArr != null) {
                for (i in 0 until filesArr.length()) {
                    val fid = filesArr.optJSONObject(i)?.optString("fileId").orEmpty()
                    if (safeIdPattern.matches(fid)) {
                        val key = "$sessionId:$fid"
                        streamDigests.remove(key)
                        parallelRangeBytes.remove(key)
                        synchronized(parallelRangeGuard) { parallelCompletedRanges.remove(key) }
                        val part = File(receivedDir, "$fid.localshare.part")
                        if (part.exists()) part.delete()
                    }
                }
            }
        }
    }

    private fun pruneExpiredSessions() {
        val cutoff = System.currentTimeMillis() - TransferSecurityHelper.SESSION_TTL_MS
        val expired = sessionTimestamps.entries
            .filter { it.value < cutoff && (inFlightSessions[it.key]?.get() ?: 0) <= 0 }
            .map { it.key }
        expired.forEach { cleanupSessionResources(it, removeParts = true) }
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
        ClipboardSyncState.saveSelfMetadata(reactApplicationContext, selfDeviceId, selfDisplayName, selfPlatform)
    }

    @ReactMethod
    fun startServer(port: Int, promise: Promise? = null) {
        val existing = serverSocket
        if (isRunning && existing != null && !existing.isClosed && existing.isBound) {
            promise?.resolve(existing.localPort)
            return
        }
        isRunning = false
        try {
            existing?.close()
        } catch (e: Exception) {
            Log.d("TransferServerModule", "Previous server socket close warning: ${e.message}")
        }

        try {
            // Configure SO_RCVBUF (2 MB, fallback 1 MB) before bind() so kernel advertises a large TCP window.
            val sock = ServerSocket()
            sock.reuseAddress = true
            try {
                sock.receiveBufferSize = 2 * 1024 * 1024
            } catch (bufErr: Exception) {
                Log.d("TransferServerModule", "HTTP SO_RCVBUF 2MB failed, trying 1MB: ${bufErr.message}")
                try {
                    sock.receiveBufferSize = 1024 * 1024
                } catch (fallbackErr: Exception) {
                    Log.w("TransferServerModule", "HTTP SO_RCVBUF 1MB fallback failed: ${fallbackErr.message}")
                }
            }
            sock.bind(InetSocketAddress("0.0.0.0", port))
            serverSocket = sock
            val boundPort = sock.localPort
            isRunning = true

            acceptThread = Thread({
                try {
                    while (isRunning) {
                        try {
                            val clientSocket = serverSocket?.accept() ?: break
                            activeSockets.add(clientSocket)
                            threadPool.execute {
                                try {
                                    handleClient(clientSocket)
                                } finally {
                                    activeSockets.remove(clientSocket)
                                }
                            }
                        } catch (e: Exception) {
                            if (!isRunning || serverSocket?.isClosed != false) break
                        }
                    }
                } finally {
                    if (serverSocket === sock) {
                        isRunning = false
                    }
                }
            }, "LocalShare-Accept").apply {
                isDaemon = true
                start()
            }
            // Best-effort TLS listener on the secure port; plain HTTP stays available.
            var boundSecurePort = 0
            try {
                val tlsSocket = certModule.createServerSocket(SECURE_PORT)
                if (tlsSocket != null) {
                    secureServerSocket = tlsSocket
                    boundSecurePort = tlsSocket.localPort
                    secureAcceptThread = Thread({
                        try {
                            while (isRunning) {
                                try {
                                    val clientSocket = secureServerSocket?.accept() ?: break
                                    activeSockets.add(clientSocket)
                                    threadPool.execute {
                                        try {
                                            handleClient(clientSocket)
                                        } finally {
                                            activeSockets.remove(clientSocket)
                                        }
                                    }
                                } catch (_: Exception) {
                                    if (!isRunning || secureServerSocket?.isClosed != false) break
                                }
                            }
                        } finally {
                            if (secureServerSocket === tlsSocket) {
                                securePort = 0
                            }
                        }
                    }, "LocalShare-TlsAccept").apply {
                        isDaemon = true
                        start()
                    }
                }
            } catch (_: Exception) {
                // TLS is optional; plain HTTP continues to work.
            }
            securePort = boundSecurePort

            sessionPruneExecutor?.shutdownNow()
            sessionPruneExecutor = Executors.newSingleThreadScheduledExecutor().also { exec ->
                exec.scheduleAtFixedRate({ pruneExpiredSessions() }, 60, 60, TimeUnit.SECONDS)
            }

            if (promise != null) {
                val result = Arguments.createMap()
                result.putInt("port", boundPort)
                result.putInt("securePort", boundSecurePort)
                promise.resolve(result)
            }
        } catch (e: Exception) {
            isRunning = false
            promise?.reject("ERR_SERVER_START_FAILED", e.localizedMessage ?: e.toString(), e)
        }
    }

    @ReactMethod
    fun stopServer(promise: Promise? = null) {
        isRunning = false
        sessionPruneExecutor?.shutdownNow()
        sessionPruneExecutor = null
        try {
            serverSocket?.close()
            serverSocket = null
            secureServerSocket?.close()
            secureServerSocket = null
            secureAcceptThread = null
            securePort = 0
            for (sock in activeSockets.toList()) {
                try {
                    sock.close()
                } catch (e: Exception) {
                    Log.d("TransferServerModule", "Active socket close warning: ${e.message}")
                }
            }
            activeSockets.clear()
            streamDigests.clear()
            parallelRangeBytes.clear()
            synchronized(parallelRangeGuard) { parallelCompletedRanges.clear() }
            acceptThread = null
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
    fun respondToSession(sessionId: String, accepted: Boolean, reason: String, promise: Promise? = null) {
        NotificationHelper.cancelRequestNotification(reactApplicationContext, sessionId)
        approvalResults[sessionId] = accepted
        if (!accepted && reason.isNotEmpty()) {
            approvalReasons[sessionId] = reason
        }
        pendingApprovals[sessionId]?.countDown()
        promise?.resolve(true)
    }

    /**
     * Mint a local access token handed to a peer during outbound /v1/live/connect
     * so both devices can authenticate callbacks (ping, clipboard, telemetry, files).
     */
    @ReactMethod
    fun issueLocalAccessToken(promise: Promise) {
        try {
            promise.resolve(issueAccessToken())
        } catch (e: Exception) {
            promise.reject("ERR_ISSUE_TOKEN", e.localizedMessage, e)
        }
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
        return TransferSecurityHelper.resolveConfinedPath(browseRoot(), requested)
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
                destination.outputStream().use { output -> input.copyTo(output, bufferSize = 256 * 1024) }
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
        val root = browseRoot()
        val rawSource = body.optString("sourcePath")
        if (rawSource.isEmpty()) throw IllegalArgumentException("Source path required")
        val source = TransferSecurityHelper.resolveConfinedPath(root, rawSource)
        if (!source.exists()) throw IllegalArgumentException("Source does not exist")
        val requestedDest = body.optString("destinationPath", "")
        val destination = if (requestedDest.isEmpty() || File(requestedDest).canonicalPath == source.canonicalPath) {
            val dot = source.name.lastIndexOf('.')
            val base = if (dot > 0) source.name.substring(0, dot) else source.name
            val ext = if (dot > 0) source.name.substring(dot) else ""
            uniqueFile(File(source.parentFile, "$base (Copy)$ext"))
        } else {
            uniqueFile(TransferSecurityHelper.resolveConfinedPath(root, requestedDest))
        }
        copyRecursive(source, destination)
        invalidateCategoryCountsCache()
        return destination.absolutePath
    }

    private fun deleteFsEntry(body: JSONObject): String {
        val root = browseRoot()
        val rawPath = body.optString("path")
        if (rawPath.isEmpty()) throw IllegalArgumentException("Path required")
        val target = TransferSecurityHelper.resolveConfinedPath(root, rawPath)
        if (TransferSecurityHelper.isRootItself(root, target)) throw SecurityException("Cannot delete browse root")
        if (!target.exists()) throw IllegalArgumentException("Path does not exist")
        val deleted = target.absolutePath
        if (!target.deleteRecursively()) throw IllegalStateException("Failed to delete $deleted")
        invalidateCategoryCountsCache()
        return deleted
    }

    /**
     * Stream a file to the client with HTTP Range (206) support.
     */
    private fun streamFsFile(output: OutputStream, target: File, rangeHeader: String?) {
        val total = target.length()
        val mime = mimeTypeFor(target)

        if (rangeHeader != null && rangeHeader.trim().startsWith("bytes=", ignoreCase = true)) {
            val spec = rangeHeader.trim().substring(6).substringBefore(',').trim()
            val dash = spec.indexOf('-')
            val startPart = if (dash >= 0) spec.substring(0, dash).trim() else spec
            val endPart = if (dash >= 0) spec.substring(dash + 1).trim() else ""
            var start: Long
            var end: Long
            if (startPart.isEmpty() && endPart.isNotEmpty()) {
                // RFC 9110 suffix-byte-range: last N bytes.
                val suffix = endPart.toLongOrNull() ?: 0L
                start = maxOf(0L, total - suffix)
                end = total - 1
            } else {
                start = startPart.toLongOrNull() ?: 0L
                end = endPart.toLongOrNull() ?: (total - 1)
            }
            if (start < 0) start = 0
            if (end >= total) end = total - 1
            if (start > end) {
                output.write("HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */$total\r\nContent-Length: 0\r\nConnection: ${connHeader()}\r\n\r\n".toByteArray())
                output.flush()
                return
            }
            val length = end - start + 1
            val header = "HTTP/1.1 206 Partial Content\r\n" +
                    "Content-Type: $mime\r\n" +
                    "Content-Length: $length\r\n" +
                    "Content-Range: bytes $start-$end/$total\r\n" +
                    "Accept-Ranges: bytes\r\n" +
                    "Connection: ${connHeader()}\r\n\r\n"
            output.write(header.toByteArray(Charsets.UTF_8))
            acquireWifiLock()
            try {
                val transferBufSize = 1024 * 1024
                FileInputStream(target).use { fis ->
                    fis.channel.position(start)
                    val buffer = ByteArray(transferBufSize)
                    var remaining = length
                    while (remaining > 0) {
                        val read = fis.read(buffer, 0, minOf(buffer.size.toLong(), remaining).toInt())
                        if (read == -1) break
                        output.write(buffer, 0, read)
                        remaining -= read
                    }
                }
                output.flush()
            } finally {
                releaseWifiLock()
            }
            return
        }

        val header = "HTTP/1.1 200 OK\r\n" +
                "Content-Type: $mime\r\n" +
                "Content-Length: $total\r\n" +
                "Accept-Ranges: bytes\r\n" +
                "Connection: ${connHeader()}\r\n\r\n"
        output.write(header.toByteArray(Charsets.UTF_8))
        acquireWifiLock()
        try {
            BufferedInputStream(FileInputStream(target), 1024 * 1024).use { input ->
                val buf = ByteArray(1024 * 1024)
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

    private fun serveThumbnail(output: OutputStream, requestedPath: String) {
        try {
            val target = try {
                TransferSecurityHelper.resolveConfinedPath(browseRoot(), requestedPath)
            } catch (_: SecurityException) {
                sendJsonResponse(output, 403, JSONObject().put("error", "Access denied"))
                return
            }
            val filePath = target.absolutePath
            val cacheKey = "$filePath:${target.lastModified()}"
            val cached = thumbnailCache.get(cacheKey)
            if (cached != null) {
                val header = "HTTP/1.1 200 OK\r\n" +
                        "Content-Type: image/jpeg\r\n" +
                        "Content-Length: ${cached.size}\r\n" +
                        "Cache-Control: public, max-age=300\r\n" +
                        "Connection: ${connHeader()}\r\n\r\n"
                output.write(header.toByteArray(Charsets.UTF_8))
                output.write(cached)
                output.flush()
                return
            }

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
                thumbnailCache.put(cacheKey, bytes)
                val header = "HTTP/1.1 200 OK\r\n" +
                        "Content-Type: image/jpeg\r\n" +
                        "Content-Length: ${bytes.size}\r\n" +
                        "Cache-Control: public, max-age=300\r\n" +
                        "Connection: ${connHeader()}\r\n\r\n"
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
                val sizeCol = cursor.getColumnIndex(MediaStore.MediaColumns.SIZE)
                val modCol = cursor.getColumnIndex(MediaStore.MediaColumns.DATE_MODIFIED)
                val mimeCol = cursor.getColumnIndex(MediaStore.MediaColumns.MIME_TYPE)
                if (dataCol < 0) return
                var count = 0
                while (cursor.moveToNext() && count < maxRows) {
                    val filePath = cursor.getString(dataCol) ?: continue
                    if (filePath.isEmpty()) continue
                    if (pathPredicate != null && !pathPredicate(filePath)) continue
                    val slashIdx = filePath.lastIndexOf('/')
                    val fileName = if (slashIdx >= 0) filePath.substring(slashIdx + 1) else filePath
                    if (fileName.isEmpty() || fileName.startsWith(".")) continue
                    val dotIdx = fileName.lastIndexOf('.')
                    val ext = if (dotIdx >= 0 && dotIdx + 1 < fileName.length) fileName.substring(dotIdx + 1).lowercase() else ""
                    if (extFilter != null && !extFilter.contains(ext)) continue
                    val cursorSize = if (sizeCol >= 0) cursor.getLong(sizeCol) else 0L
                    val modSec = if (modCol >= 0) cursor.getLong(modCol) else 0L
                    val resolvedSize: Long
                    val lastMod: Long
                    if (cursorSize > 0L && modSec > 0L) {
                        resolvedSize = cursorSize
                        lastMod = modSec * 1000L
                    } else {
                        val file = File(filePath)
                        if (!file.exists() || !file.isFile || !file.canRead()) continue
                        resolvedSize = file.length()
                        lastMod = if (modSec > 0L) maxOf(modSec * 1000L, file.lastModified()) else file.lastModified()
                    }
                    if (!target.containsKey(filePath)) {
                        val mime = if (mimeCol >= 0) cursor.getString(mimeCol) else null
                        val finalMime = if (!mime.isNullOrEmpty()) mime else (MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: "application/octet-stream")
                        target[filePath] = IndexedMediaEntry(
                            name = fileName,
                            path = filePath,
                            size = resolvedSize,
                            lastModified = lastMod,
                            mimeType = finalMime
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
            if (!visitedDirs.add(dir.canonicalPath)) return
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
        val now = System.currentTimeMillis()
        synchronized(countsCacheLock) {
            val cached = cachedCountsJson
            if (cached != null && now - cachedCountsAtMs < 30_000L) return JSONObject(cached.toString())
        }
        val fresh = computeCategoryCounts()
        synchronized(countsCacheLock) {
            cachedCountsJson = JSONObject(fresh.toString())
            cachedCountsAtMs = System.currentTimeMillis()
        }
        return fresh
    }

    private fun computeCategoryCounts(): JSONObject {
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
            if (!visitedDirs.add(dir.canonicalPath)) return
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
            if (!visitedDirs.add(dir.canonicalPath)) return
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
     * Read the system clipboard text on the main Looper using applicationContext
     * (never depends on an active React Native Activity). Blocks sensitive clips on API 33+.
     */
    private fun readClipboardText(): String {
        val appCtx = reactApplicationContext.applicationContext
        var result = ""
        val latch = CountDownLatch(1)
        Handler(Looper.getMainLooper()).post {
            try {
                val manager = appCtx.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                val clip = manager?.primaryClip
                if (clip != null && clip.itemCount > 0 && !ClipboardSyncState.isSensitiveClip(clip)) {
                    result = clip.getItemAt(0).coerceToText(appCtx)?.toString() ?: ""
                }
            } catch (e: Exception) {
                Log.w("TransferServerModule", "readClipboardText failed: ${e.message}")
            } finally {
                latch.countDown()
            }
        }
        latch.await(2, TimeUnit.SECONDS)
        return result
    }

    /**
     * Write text to the system clipboard on the main Looper using applicationContext.
     */
    private fun writeClipboardText(text: String) {
        val appCtx = reactApplicationContext.applicationContext
        val latch = CountDownLatch(1)
        Handler(Looper.getMainLooper()).post {
            try {
                val manager = appCtx.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                manager?.setPrimaryClip(ClipData.newPlainText("LocalShare", text))
            } catch (e: Exception) {
                Log.w("TransferServerModule", "writeClipboardText failed: ${e.message}")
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
            if (curr == '\n'.code) {
                return sb.toString()
            }
            if (sb.length >= 8192) {
                throw TransferSecurityHelper.BodyTooLargeException()
            }
            sb.append(curr.toChar())
            prev = curr
        }
    }

    private fun handleClient(clientSocket: Socket) {
        try {
            clientSocket.tcpNoDelay = true
            clientSocket.keepAlive = true
            clientSocket.soTimeout = 120_000
            try {
                clientSocket.receiveBufferSize = 2 * 1024 * 1024
                clientSocket.sendBufferSize = 2 * 1024 * 1024
            } catch (bufErr: Exception) {
                Log.d("TransferServerModule", "Client socket 2MB buffer failed, trying 1MB: ${bufErr.message}")
                try {
                    clientSocket.receiveBufferSize = 1024 * 1024
                    clientSocket.sendBufferSize = 1024 * 1024
                } catch (fallbackErr: Exception) {
                    Log.w("TransferServerModule", "Client socket 1MB buffer fallback failed: ${fallbackErr.message}")
                }
            }
            clientSocket.use { s ->
                val input = BufferedInputStream(s.getInputStream(), 512 * 1024)
                val output = BufferedOutputStream(s.getOutputStream(), 128 * 1024)
                while (isRunning) {
                    connectionKeepAlive.set(false)
                    val requestLine = readHeaderLine(input) ?: return
                    val parts = requestLine.split(" ")
                    if (parts.size < 2) return

                    val method = parts[0].uppercase()
                    val requestTarget = parts[1]
                    val httpVersion = if (parts.size >= 3) parts[2].uppercase() else "HTTP/1.0"
                    // Strip any query string so route matching is exact; queries are read via urlQueryParam.
                    val path = requestTarget.substringBefore('?')

                    val headers = mutableMapOf<String, String>()
                    var headerCount = 0
                    while (true) {
                        val line = readHeaderLine(input) ?: break
                        if (line.isEmpty()) break
                        headerCount += 1
                        if (headerCount > 100) {
                            sendJsonResponse(output, 431, JSONObject().put("error", "Too many headers"))
                            return
                        }
                        val colonIdx = line.indexOf(":")
                        if (colonIdx > 0) {
                            val key = line.substring(0, colonIdx).trim().lowercase()
                            val value = line.substring(colonIdx + 1).trim()
                            headers[key] = value
                        }
                    }

                    val connHdr = headers["connection"]?.lowercase().orEmpty()
                    val clientWantsKeepAlive = if (httpVersion == "HTTP/1.1") {
                        !connHdr.contains("close")
                    } else {
                        connHdr.contains("keep-alive")
                    }

                    if (method == "OPTIONS") {
                        connectionKeepAlive.set(clientWantsKeepAlive)
                        sendCorsPreflight(output)
                        if (!clientWantsKeepAlive) return
                        continue
                    }

                    val contentLength = headers["content-length"]?.toIntOrNull() ?: 0
                    // Long form for streamed uploads, which can exceed 2 GB.
                    val contentLengthLong = headers["content-length"]?.toLongOrNull() ?: 0L
                    val isChunked = headers["transfer-encoding"]?.contains("chunked", ignoreCase = true) == true
                    val hasBody = isChunked || contentLengthLong > 0L
                    // Default to keep-alive only when there is no unread request body on the wire.
                    connectionKeepAlive.set(clientWantsKeepAlive && !hasBody)

                // Read exactly contentLength bytes of the request body from the raw stream.
                fun readFixedBody(): ByteArray {
                    if (contentLength <= 0) return ByteArray(0)
                    if (contentLength > TransferSecurityHelper.MAX_CONTROL_BODY_BYTES) throw TransferSecurityHelper.BodyTooLargeException()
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
                        if (size < 0 || size > TransferSecurityHelper.MAX_CONTROL_BODY_BYTES - out.size()) throw TransferSecurityHelper.BodyTooLargeException()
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

                if (TransferSecurityHelper.isTokenProtectedRoute(path) && !hasValidAccessToken(headers, urlQueryParam(requestTarget, "token"))) {
                    sendJsonResponse(output, 401, JSONObject().put("error", "Unauthorized"))
                    return
                }

                try {
                when {
                    path == "/v1/info" && method == "GET" -> {
                        val wifi = LocalNetworkBinder.getWifiTelemetry(reactApplicationContext)
                        val json = JSONObject().apply {
                            put("deviceId", selfDeviceId)
                            put("displayName", selfDisplayName)
                            put("fingerprint", certModule.getFingerprint())
                            put("port", s.localPort)
                            put("securePort", securePort)
                            put("platform", selfPlatform)
                            put("useTls", securePort > 0)
                            put("udpDiscoveryPort", UdpDiscoveryBeacon.DISCOVERY_PORT)
                            put("parallelStreams", true)
                            put("maxStreams", 4)
                            put("transportBand", wifi.band)
                            put("linkSpeedMbps", wifi.linkSpeedMbps)
                        }
                        sendJsonResponse(output, 200, json)
                    }

                    path == "/v1/peer/announce" && method == "POST" -> {
                        val body = JSONObject(String(readBody(), Charsets.UTF_8))
                        val peerId = body.optString("deviceId", "")
                        if (!safeIdPattern.matches(peerId) || peerId == selfDeviceId) {
                            sendJsonResponse(output, 200, JSONObject().put("ignored", true))
                        } else {
                            val socketRemote = s.inetAddress?.hostAddress?.removePrefix("/")?.substringBefore('%') ?: ""
                            var peerAddress = body.optString("address", "").trim()
                            if (socketRemote.isNotEmpty() && socketRemote != "127.0.0.1" && socketRemote != "::1" && socketRemote != "0.0.0.0") {
                                peerAddress = socketRemote
                            }
                            if (peerAddress.isNotEmpty() && peerAddress != "127.0.0.1") {
                                val params = Arguments.createMap().apply {
                                    putString("deviceId", peerId)
                                    putString("displayName", body.optString("displayName", "Device ($peerAddress)"))
                                    putString("address", peerAddress)
                                    putInt("port", body.optInt("port", 53318))
                                    putInt("securePort", body.optInt("securePort", 0))
                                    putString("fingerprint", body.optString("fingerprint", ""))
                                    putString("platform", body.optString("platform", "android"))
                                    putString("discoveryChannel", "echo")
                                }
                                sendEvent("PeerFound", params)
                            }
                            sendJsonResponse(output, 200, JSONObject().apply {
                                put("ok", true)
                                put("deviceId", selfDeviceId)
                                put("displayName", selfDisplayName)
                                put("port", s.localPort)
                                put("securePort", securePort)
                                put("fingerprint", certModule.getFingerprint())
                                put("platform", selfPlatform)
                            })
                        }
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
                        if (acceptedSessions.contains(sessionId)) {
                            sendJsonResponse(output, 409, JSONObject().put("error", "session_already_active"))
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
                            val fObj = filesArray.optJSONObject(i)
                            val fid = fObj?.optString("fileId").orEmpty()
                            if (!safeIdPattern.matches(fid) || fid.all { it == '.' }) {
                                sendJsonResponse(output, 400, JSONObject().put("error", "invalid_file_id"))
                                return
                            }
                            val conflictsActive = activeSessions.entries.any { (otherSid, otherJson) ->
                                if (otherSid == sessionId) return@any false
                                val arr = otherJson.optJSONArray("files") ?: return@any false
                                (0 until arr.length()).any { arr.optJSONObject(it)?.optString("fileId") == fid }
                            }
                            if (conflictsActive) {
                                sendJsonResponse(output, 409, JSONObject().put("error", "file_id_in_use"))
                                return
                            }
                            totalBytes += fObj?.optLong("fileSize") ?: 0L
                        }

                        pruneExpiredSessions()
                        activeSessions[sessionId] = sessionJson
                        sessionTimestamps[sessionId] = System.currentTimeMillis()
                        val remainingIds: MutableSet<String> = ConcurrentHashMap.newKeySet<String>()
                        for (i in 0 until filesArray.length()) {
                            filesArray.optJSONObject(i)?.optString("fileId")?.takeIf { it.isNotEmpty() }?.let { remainingIds.add(it) }
                        }
                        sessionMetricsMap[sessionId] = SessionMetrics(
                            sessionId = sessionId,
                            fileName = if (filesArray.length() == 1) firstFileName else "${filesArray.length()} files",
                            totalBytes = totalBytes,
                            startTime = System.currentTimeMillis(),
                            remainingFileIds = remainingIds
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
                        val answered = latch.await(30, TimeUnit.SECONDS)
                        val accepted = approvalResults.remove(sessionId) ?: false
                        pendingApprovals.remove(sessionId)
                        NotificationHelper.cancelRequestNotification(reactApplicationContext, sessionId)

                        if (!accepted) {
                            if (!answered) {
                                sendEvent("IncomingSessionTimeout", Arguments.createMap().apply {
                                    putString("sessionId", sessionId)
                                })
                            }
                            activeSessions.remove(sessionId)
                            sessionTimestamps.remove(sessionId)
                            sessionMetricsMap.remove(sessionId)
                            val rejectReason = approvalReasons.remove(sessionId) ?: "rejected_by_user"
                            val rejectResp = JSONObject().apply {
                                put("sessionId", sessionId)
                                put("accepted", false)
                                put("reason", rejectReason)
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
                            approvalReasons.remove(sessionId)
                            val sessionToken = issueSessionToken(sessionId)
                            val resp = JSONObject().apply {
                                put("sessionId", sessionId)
                                put("accepted", true)
                                put("sessionToken", sessionToken)
                                put("resume", resumeObj)
                                // Senders may upload each file as one request to /v1/stream or striped across /v1/range.
                                put("stream", true)
                                put("parallelStreams", true)
                                put("maxStreams", 4)
                            }
                            sendJsonResponse(output, 200, resp)
                        }
                    }

                    path == "/v1/resume" && method == "GET" -> {
                        val sessionId = urlQueryParam(requestTarget, "sessionId").orEmpty()
                        val fileId = urlQueryParam(requestTarget, "fileId").orEmpty()
                        val validId = safeIdPattern.matches(fileId) && !fileId.all { it == '.' }
                        if (!acceptedSessions.contains(sessionId) || !hasValidSessionToken(sessionId, headers) || !validId) {
                            sendJsonResponse(output, 403, JSONObject().put("error", "Unknown or unapproved session/file"))
                        } else {
                            val partFile = File(receivedDir, "$fileId.localshare.part")
                            val digestKey = "$sessionId:$fileId"
                            val safeOffset = computeContiguousResumeOffset(digestKey, partFile)
                            // Reset parallel progress accumulator on resume so retries never exceed 100%.
                            parallelRangeBytes[digestKey]?.set(safeOffset)
                            val receivedBytes = safeOffset
                            sendJsonResponse(output, 200, JSONObject().apply {
                                put("sessionId", sessionId)
                                put("fileId", fileId)
                                put("offset", safeOffset)
                                put("receivedBytes", receivedBytes)
                            })
                        }
                    }

                    path == "/v1/range" && method == "PUT" -> {
                        val sessionId = headers["x-localshare-session-id"] ?: ""
                        val fileId = headers["x-file-id"] ?: ""
                        val offset = headers["x-offset"]?.toLongOrNull() ?: -1L
                        val fileObj = activeSessions[sessionId]?.optJSONArray("files")?.let { arr ->
                            (0 until arr.length())
                                .mapNotNull { arr.optJSONObject(it) }
                                .firstOrNull { it.optString("fileId") == fileId }
                        }
                        val declaredSize = fileObj?.optLong("fileSize", 0L) ?: 0L
                        val validId = safeIdPattern.matches(fileId) && !fileId.all { it == '.' }
                        val partFile = File(receivedDir, "$fileId.localshare.part")

                        if (!acceptedSessions.contains(sessionId) || !hasValidSessionToken(sessionId, headers) || fileObj == null || !validId) {
                            sendJsonResponse(output, 403, JSONObject().put("error", "Unknown or unapproved session/file"))
                        } else if (isChunked || offset < 0L || contentLengthLong < 0L || offset + contentLengthLong > declaredSize) {
                            sendJsonResponse(output, 409, JSONObject().put("error", "Invalid parallel range bounds"))
                        } else {
                            enterSessionWork(sessionId)
                            val digestKey = "$sessionId:$fileId"
                            streamDigests.remove(digestKey)
                            val aggregate = parallelRangeBytes.computeIfAbsent(digestKey) { AtomicLong(0L) }
                            val rawBuf = ByteArray(1024 * 1024)
                            val directBuf = ByteBuffer.allocateDirect(1024 * 1024)
                            var received = 0L
                            acquireWifiLock()
                            try {
                                java.io.RandomAccessFile(partFile, "rw").use { raf ->
                                    val channel = raf.channel
                                    var writePos = offset
                                    while (received < contentLengthLong) {
                                        val toRead = minOf(rawBuf.size.toLong(), contentLengthLong - received).toInt()
                                        val r = input.read(rawBuf, 0, toRead)
                                        if (r == -1) break
                                        directBuf.clear()
                                        directBuf.put(rawBuf, 0, r)
                                        directBuf.flip()
                                        while (directBuf.hasRemaining()) {
                                            writePos += channel.write(directBuf, writePos)
                                        }
                                        received += r
                                        val totalSoFar = minOf(declaredSize, aggregate.addAndGet(r.toLong()))
                                        emitReceiveProgress(sessionId, fileId, totalSoFar, false)
                                    }
                                }
                            } finally {
                                releaseWifiLock()
                                leaveSessionWork(sessionId)
                            }
                            if (received < contentLengthLong) return
                            recordCompletedRange(digestKey, offset, offset + received)
                            connectionKeepAlive.set(clientWantsKeepAlive)
                            emitReceiveProgress(sessionId, fileId, minOf(declaredSize, aggregate.get()), true)
                            sendJsonResponse(output, 200, JSONObject().apply {
                                put("sessionId", sessionId)
                                put("fileId", fileId)
                                put("offset", offset)
                                put("received", received)
                            })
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

                        if (!acceptedSessions.contains(sessionId) || !hasValidSessionToken(sessionId, headers) || fileObj == null || !validId) {
                            sendJsonResponse(output, 403, JSONObject().put("error", "Unknown or unapproved session/file"))
                        } else if (isChunked || offset < 0 || offset > existingBytes) {
                            sendJsonResponse(
                                output,
                                409,
                                JSONObject().put("error", "Bad offset or body encoding").put("expectedOffset", existingBytes)
                            )
                        } else if (contentLengthLong < 0L || contentLengthLong > declaredSize - offset) {
                            sendJsonResponse(output, 413, JSONObject().put("error", "Upload exceeds the declared file size"))
                        } else {
                            enterSessionWork(sessionId)
                            val digestKey = "$sessionId:$fileId"
                            streamDigests.remove(digestKey)
                            val digest = if (offset == 0L) java.security.MessageDigest.getInstance("SHA-256") else null
                            val buffer = ByteArray(1024 * 1024)
                            var received = 0L
                            acquireWifiLock()
                            try {
                                if (offset == 0L) {
                                    BufferedOutputStream(FileOutputStream(partFile, false), 1024 * 1024).use { bos ->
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
                                leaveSessionWork(sessionId)
                            }
                            // Sender disconnected: keep the partial file so the next session resumes from it.
                            if (received < contentLengthLong) return
                            connectionKeepAlive.set(clientWantsKeepAlive)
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
                        val offset = headers["x-offset"]?.toLongOrNull() ?: -1L
                        val fileObj = activeSessions[sessionId]?.optJSONArray("files")?.let { arr ->
                            (0 until arr.length()).mapNotNull { arr.optJSONObject(it) }.firstOrNull { it.optString("fileId") == fileId }
                        }
                        val declaredSize = fileObj?.optLong("fileSize", 0L) ?: 0L
                        val validId = safeIdPattern.matches(fileId) && !fileId.all { it == '.' }
                        val existingBytes = if (validId) chunkEngine.getResumeOffset(fileId) else 0L

                        if (!acceptedSessions.contains(sessionId) || !hasValidSessionToken(sessionId, headers) || fileObj == null || !validId) {
                            sendJsonResponse(output, 403, JSONObject().put("error", "Unknown or unapproved session/file"))
                        } else {
                            val incomingLen = if (!isChunked && contentLengthLong > 0L) contentLengthLong else 0L
                            val placementStatus = TransferSecurityHelper.validateChunkPlacement(isChunked, offset, existingBytes, incomingLen, declaredSize)
                            if (placementStatus == 409) {
                                sendJsonResponse(output, 409, JSONObject().put("error", "Bad offset or chunked encoding").put("expectedOffset", existingBytes))
                            } else if (placementStatus == 413 || (!isChunked && contentLengthLong > TransferSecurityHelper.MAX_CONTROL_BODY_BYTES.toLong())) {
                                sendJsonResponse(output, 413, JSONObject().put("error", "Chunk exceeds declared file size or max chunk limit"))
                            } else {
                                enterSessionWork(sessionId)
                                streamDigests.remove("$sessionId:$fileId")
                                val writtenLength: Long
                                try {
                                    if (contentLengthLong > 0L && !isChunked) {
                                        chunkEngine.writeChunkFromStream(fileId, offset, input, contentLengthLong)
                                        writtenLength = contentLengthLong
                                    } else {
                                        val chunkBytes = readBody()
                                        if (declaredSize >= 0L && offset + chunkBytes.size.toLong() > declaredSize) {
                                            sendJsonResponse(output, 413, JSONObject().put("error", "Chunk exceeds declared file size"))
                                            return
                                        }
                                        chunkEngine.writeChunk(fileId, offset, chunkBytes)
                                        writtenLength = chunkBytes.size.toLong()
                                    }
                                } finally {
                                    leaveSessionWork(sessionId)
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
                        }
                    }

                    path == "/v1/file/commit" && method == "POST" -> {
                        val commitJson = JSONObject(String(readBody(), Charsets.UTF_8))
                        val sessionId = commitJson.optString("sessionId")
                        val fileId = commitJson.optString("fileId")
                        val expectedSha256 = commitJson.optString("sha256")
                        val sessionJson = activeSessions[sessionId]
                        val fileObj = sessionJson?.optJSONArray("files")?.let { filesArr ->
                            (0 until filesArr.length()).mapNotNull { filesArr.optJSONObject(it) }.firstOrNull { it.optString("fileId") == fileId }
                        }
                        val validId = safeIdPattern.matches(fileId) && !fileId.all { it == '.' }
                        if (!acceptedSessions.contains(sessionId) || !hasValidSessionToken(sessionId, headers) || fileObj == null || !validId) {
                            sendJsonResponse(output, 403, JSONObject().put("error", "Unknown or unapproved session/file"))
                            return
                        }
                        sessionTimestamps[sessionId] = System.currentTimeMillis()

                        val partFile = File(receivedDir, "$fileId.localshare.part")
                        if (!partFile.exists()) {
                            sendJsonResponse(output, 404, JSONObject().put("error", "Partial file not found"))
                            return
                        }
                        // Reuse the hash computed while the file streamed in when it covers the
                        // whole file; otherwise (chunked or resumed upload) read the file back.
                        val cachedDigest = streamDigests.remove("$sessionId:$fileId")
                        parallelRangeBytes.remove("$sessionId:$fileId")
                        synchronized(parallelRangeGuard) { parallelCompletedRanges.remove("$sessionId:$fileId") }
                        val actualSha = if (cachedDigest != null && cachedDigest.second == partFile.length()) {
                            cachedDigest.first
                        } else {
                            HashingModule.computeSha256(partFile)
                        }

                        val advertisedName = fileObj.optString("fileName")
                        val originalName = advertisedName
                            ?.let { File(it).name }
                            ?.takeIf { it.isNotEmpty() && it != "." && it != ".." }
                            ?: fileId

                        val verified = expectedSha256.length == 64 && actualSha.equals(expectedSha256, ignoreCase = true)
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
                            } catch (scanErr: Exception) {
                                Log.d("TransferServerModule", "MediaScanner scanFile warning: ${scanErr.message}")
                            }

                            invalidateCategoryCountsCache()
                            val metrics = sessionMetricsMap[sessionId]
                            val totalSessionBytes = metrics?.totalBytes ?: finalFile.length()
                            if (metrics != null) {
                                metrics.remainingFileIds.remove(fileId)
                                if (metrics.remainingFileIds.isEmpty()) {
                                    cleanupSessionResources(sessionId, removeParts = false)
                                }
                            } else {
                                cleanupSessionResources(sessionId, removeParts = false)
                            }
                            val eventParams = Arguments.createMap().apply {
                                putString("sessionId", sessionId)
                                putString("fileId", fileId)
                                putString("fileName", finalFile.name)
                                putString("savedPath", finalFile.absolutePath)
                                putDouble("fileSize", finalFile.length().toDouble())
                                putDouble("totalBytes", totalSessionBytes.toDouble())
                                putInt("remainingFiles", metrics?.remainingFileIds?.size ?: 0)
                            }
                            sendEvent("FileReceived", eventParams)
                        } else {
                            if (partFile.exists()) partFile.delete()
                            val metrics = sessionMetricsMap[sessionId]
                            if (metrics != null) {
                                metrics.remainingFileIds.remove(fileId)
                                if (metrics.remainingFileIds.isEmpty()) {
                                    cleanupSessionResources(sessionId, removeParts = false)
                                }
                            }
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
                        } catch (_: SecurityException) {
                            sendJsonResponse(output, 403, JSONObject().put("error", "Access denied"))
                        } catch (e: Exception) {
                            sendJsonResponse(output, 404, JSONObject().put("error", e.message ?: "List failed"))
                        }
                    }

                    path == "/v1/cancel" && method == "POST" -> {
                        val querySid = urlQueryParam(requestTarget, "sessionId").orEmpty()
                        val bodySid = try {
                            val b = readBody()
                            if (b.isNotEmpty()) JSONObject(String(b, Charsets.UTF_8)).optString("sessionId") else ""
                        } catch (_: Exception) { "" }
                        val sid = querySid.ifEmpty { bodySid }
                        if (!safeIdPattern.matches(sid)) {
                            sendJsonResponse(output, 400, JSONObject().put("error", "invalid_session_id"))
                        } else if (!hasValidSessionToken(sid, headers)) {
                            sendJsonResponse(output, 403, JSONObject().put("error", "invalid_session_token"))
                        } else {
                            cleanupSessionResources(sid, removeParts = true)
                            sendJsonResponse(output, 200, JSONObject().apply { put("cancelled", true); put("sessionId", sid) })
                        }
                    }

                    path == "/v1/fs/download" && method == "GET" -> {
                        val requested = urlQueryParam(requestTarget, "path")
                        val target = if (requested.isNullOrEmpty()) null else try {
                            TransferSecurityHelper.resolveConfinedPath(browseRoot(), requested)
                        } catch (_: SecurityException) {
                            sendJsonResponse(output, 403, JSONObject().put("error", "Access denied"))
                            return
                        }
                        if (target == null || !target.exists() || !target.isFile) {
                            sendJsonResponse(output, 404, JSONObject().put("error", "File not found"))
                        } else {
                            val safeDownloadName = target.name.replace(Regex("[\\r\\n\"\\\\]"), "_")
                            val header = "HTTP/1.1 200 OK\r\n" +
                                    "Content-Type: application/octet-stream\r\n" +
                                    "Content-Length: ${target.length()}\r\n" +
                                    "Content-Disposition: attachment; filename=\"$safeDownloadName\"\r\n" +
                                    "Connection: ${connHeader()}\r\n\r\n"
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
                        val target = if (requested.isNullOrEmpty()) null else try {
                            TransferSecurityHelper.resolveConfinedPath(browseRoot(), requested)
                        } catch (_: SecurityException) {
                            sendJsonResponse(output, 403, JSONObject().put("error", "Access denied"))
                            return
                        }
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
                        } catch (_: SecurityException) {
                            sendJsonResponse(output, 403, JSONObject().put("error", "Access denied"))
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
                        } catch (_: SecurityException) {
                            sendJsonResponse(output, 403, JSONObject().put("error", "Access denied"))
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
                        val alreadyPaired = hasValidAccessToken(headers, urlQueryParam(requestTarget, "token"))
                        if (!alreadyPaired) {
                            val approvalId = "live-conn-${UUID.randomUUID()}"
                            val latch = CountDownLatch(1)
                            pendingApprovals[approvalId] = latch
                            val senderName = body.optString("displayName").ifEmpty { resolvedAddress.ifEmpty { "Nearby Device" } }
                            val senderDeviceId = body.optString("deviceId").ifEmpty { "live-${resolvedAddress.ifEmpty { "peer" }}" }
                            val syntheticSession = JSONObject().apply {
                                put("sessionId", approvalId)
                                put("sender", JSONObject().apply {
                                    put("deviceId", senderDeviceId)
                                    put("displayName", senderName)
                                    put("fingerprint", body.optString("fingerprint", ""))
                                })
                                put("files", JSONArray().put(JSONObject().apply {
                                    put("fileId", "live-link")
                                    put("fileName", "Live connection & file access")
                                    put("fileSize", 0L)
                                }))
                            }
                            val params = Arguments.createMap().apply {
                                putString("sessionId", approvalId)
                                putString("rawJson", syntheticSession.toString())
                                putString("senderName", senderName)
                                putInt("fileCount", 1)
                                putDouble("totalBytes", 0.0)
                            }
                            sendEvent("IncomingSession", params)
                            latch.await(30, TimeUnit.SECONDS)
                            val accepted = approvalResults.remove(approvalId) ?: false
                            pendingApprovals.remove(approvalId)
                            if (!accepted) {
                                sendJsonResponse(output, 403, JSONObject().put("error", "Live connection rejected"))
                                return
                            }
                        }
                        val issuedToken = if (alreadyPaired) {
                            TransferSecurityHelper.extractToken(headers, urlQueryParam(requestTarget, "token"))
                        } else {
                            issueAccessToken()
                        }
                        connectedPeer = body
                        val peerCallbackToken = body.optString("accessToken", "")
                        ClipboardSyncState.saveActivePeer(
                            reactApplicationContext,
                            ClipboardSyncState.BgPeer(
                                deviceId = body.optString("deviceId").ifEmpty { resolvedAddress },
                                displayName = body.optString("displayName").ifEmpty { resolvedAddress },
                                address = resolvedAddress,
                                port = body.optInt("port", 53318),
                                accessToken = peerCallbackToken,
                                clipboardSyncEnabled = body.optBoolean("clipboardSync", true)
                            )
                        )
                        val resp = JSONObject().apply {
                            put("connected", true)
                            put("accessToken", issuedToken)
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

                    path == "/v1/upgrade/release" && method == "POST" -> {
                        val body = try {
                            val raw = readBody()
                            if (raw.isNotEmpty()) JSONObject(String(raw, Charsets.UTF_8)) else JSONObject()
                        } catch (e: Exception) {
                            Log.d("TransferServerModule", "Invalid /v1/upgrade/release body: ${e.message}")
                            JSONObject()
                        }
                        val token = headers["x-localshare-upgrade-token"]
                            ?: body.optString("upgradeToken", "")
                        val action = body.optString("action", "idle_keepalive")
                        sendEvent("DirectWifiReleaseRequested", Arguments.createMap().apply {
                            putString("upgradeToken", token)
                            putString("action", action)
                        })
                        sendJsonResponse(output, 200, JSONObject().put("ok", true).put("action", action))
                    }

                    path == "/v1/live/disconnect" && method == "POST" -> {
                        val oldPeerId = connectedPeer?.optString("deviceId")
                        connectedPeer = null
                        if (!oldPeerId.isNullOrEmpty()) {
                            ClipboardSyncState.removeActivePeer(reactApplicationContext, oldPeerId)
                        }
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
                        val senderId = body.optString("senderDeviceId", "")

                        // Always compute SHA-256 server-side so peers cannot poison clipboard dedup.
                        val md = java.security.MessageDigest.getInstance("SHA-256")
                        val incomingHash = md.digest(text.toByteArray(Charsets.UTF_8)).joinToString("") { String.format("%02x", it) }

                        if (incomingHash.isNotEmpty() && (incomingHash == lastClipboardHash || !ClipboardSyncState.shouldApplyIncoming(text))) {
                            sendJsonResponse(output, 200, JSONObject().apply {
                                put("success", true)
                                put("ignored", true)
                            })
                        } else {
                            if (incomingHash.isNotEmpty()) {
                                lastClipboardHash = incomingHash
                                ClipboardSyncState.markHash(incomingHash)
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
                } catch (_: TransferSecurityHelper.BodyTooLargeException) {
                    connectionKeepAlive.set(false)
                    sendJsonResponse(output, 413, JSONObject().put("error", "Payload too large"))
                }
                if (connectionKeepAlive.get() != true) return
                }
            }
        } catch (e: Exception) {
            // Socket disconnects or malformed requests must never crash the app.
            e.printStackTrace()
        } finally {
            connectionKeepAlive.remove()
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
        if (!NotificationHelper.canPostNotifications(reactApplicationContext)) return
        try {
            NotificationHelper.ensureChannels(reactApplicationContext)
            val notifId = NotificationHelper.REQUEST_NOTIFICATION_BASE_ID + (sessionId.hashCode() and 0xFFFF)
            val launchIntent = reactApplicationContext.packageManager
                .getLaunchIntentForPackage(reactApplicationContext.packageName)
                ?.apply { flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP }
            val contentIntent = launchIntent?.let {
                android.app.PendingIntent.getActivity(
                    reactApplicationContext,
                    notifId,
                    it,
                    android.app.PendingIntent.FLAG_UPDATE_CURRENT or android.app.PendingIntent.FLAG_IMMUTABLE
                )
            }

            val notification = NotificationCompat.Builder(reactApplicationContext, NotificationHelper.REQUEST_CHANNEL_ID)
                .setContentTitle("Incoming file transfer")
                .setContentText("Incoming file transfer from $senderName ($fileCount file(s))")
                .setSmallIcon(android.R.drawable.stat_sys_download)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setOngoing(false)
                .setAutoCancel(true)
                .apply { if (contentIntent != null) setContentIntent(contentIntent) }
                .build()

            NotificationHelper.trackRequestNotification(sessionId, notifId)
            NotificationManagerCompat.from(reactApplicationContext).notify(notifId, notification)
        } catch (e: Exception) {
            Log.w("TransferServerModule", "showIncomingRequestNotification failed: ${e.message}")
        }
    }

    private fun sendCorsPreflight(output: OutputStream) {
        val header = "HTTP/1.1 204 No Content\r\n" +
                "Connection: ${connHeader()}\r\n\r\n"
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
        if (!force && elapsed < 120) return
        sessionTimestamps[sessionId] = now
        val totalElapsed = maxOf(1L, now - metrics.startTime)
        val speed = if (totalElapsed >= 350L || force) {
            (transferred * 1000.0) / totalElapsed
        } else {
            0.0
        }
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

    private fun httpReasonPhrase(statusCode: Int): String = when (statusCode) {
        200 -> "OK"
        201 -> "Created"
        204 -> "No Content"
        206 -> "Partial Content"
        400 -> "Bad Request"
        401 -> "Unauthorized"
        403 -> "Forbidden"
        404 -> "Not Found"
        409 -> "Conflict"
        413 -> "Payload Too Large"
        416 -> "Range Not Satisfiable"
        429 -> "Too Many Requests"
        431 -> "Request Header Fields Too Large"
        500 -> "Internal Server Error"
        else -> "Error"
    }

    private fun sendJsonResponse(output: OutputStream, statusCode: Int, json: JSONObject) {
        val bytes = json.toString().toByteArray(Charsets.UTF_8)
        val statusText = httpReasonPhrase(statusCode)
        val header = "HTTP/1.1 $statusCode $statusText\r\n" +
                "Content-Type: application/json; charset=utf-8\r\n" +
                "Content-Length: ${bytes.size}\r\n" +
                "X-Content-Type-Options: nosniff\r\n" +
                "Connection: ${connHeader()}\r\n\r\n"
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
        const val SECURE_PORT = 53329
    }
}
