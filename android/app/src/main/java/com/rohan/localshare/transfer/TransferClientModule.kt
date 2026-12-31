package com.rohan.localshare.transfer

import android.net.Uri
import android.os.ParcelFileDescriptor
import android.util.Log
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.rohan.localshare.crypto.HashingModule
import com.rohan.localshare.service.NotificationHelper
import com.rohan.localshare.service.TransferForegroundService
import okhttp3.Call
import okhttp3.CipherSuite
import okhttp3.ConnectionPool
import okhttp3.ConnectionSpec
import okhttp3.MediaType
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.TlsVersion
import okio.BufferedSink
import org.json.JSONObject
import java.io.BufferedOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileNotFoundException
import java.io.IOException
import java.io.InputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketAddress
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.security.MessageDigest
import java.security.cert.X509Certificate
import java.util.concurrent.Callable
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import javax.net.SocketFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManager
import javax.net.ssl.X509TrustManager

/**
 * High-speed pinned HTTPS/HTTP client optimized for 5GHz direct P2P and LAN transfers:
 * - Explicit Network.bindSocket() via LocalNetworkBinder (prevents mobile data hijack).
 * - 2 MB SO_SNDBUF / SO_RCVBUF, TCP_NODELAY, SO_KEEPALIVE.
 * - TLS 1.3 hardware-accelerated AEAD cipher suite preference.
 * - Parallel 4-stream TCP striping (/v1/range) for files > 10 MB when receiver supports it.
 * - Automatic byte-offset resume & retry (GET /v1/resume) on transient P2P link drops.
 * - Unified WakeLock + WifiLock via TransferForegroundService.
 */
class TransferClientModule(reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    init {
        LocalNetworkBinder.init(reactContext)
    }

    override fun getName(): String = "TransferClientModule"

    private val connectionPool = ConnectionPool(8, 90, TimeUnit.SECONDS)
    // +1 thread so concurrent SHA-256 hashing never steals a slot from the 4 parallel TCP streams.
    private val parallelExecutor = Executors.newFixedThreadPool(PARALLEL_STREAMS + 1)

    /**
     * Socket wrapper that calls LocalNetworkBinder.bindSocket(this, targetHost) right before
     * connect() so OkHttp never falls back to mobile data on no-internet Wi-Fi Direct / hotspot links.
     */
    private class BoundSocket : Socket() {
        override fun connect(endpoint: SocketAddress?) {
            bindForEndpoint(endpoint)
            super.connect(endpoint)
        }

        override fun connect(endpoint: SocketAddress?, timeout: Int) {
            bindForEndpoint(endpoint)
            super.connect(endpoint, timeout)
        }

        private fun bindForEndpoint(endpoint: SocketAddress?) {
            val host = (endpoint as? InetSocketAddress)?.let { it.address?.hostAddress ?: it.hostString }
            LocalNetworkBinder.bindSocket(this, host)
        }
    }

    private class HighThroughputSocketFactory : SocketFactory() {
        private val delegate = getDefault()

        private fun tune(socket: Socket, host: String? = null): Socket {
            try {
                socket.tcpNoDelay = true
                socket.keepAlive = true
                try {
                    socket.sendBufferSize = SOCKET_BUFFER_BYTES
                    socket.receiveBufferSize = SOCKET_BUFFER_BYTES
                } catch (_: Exception) {
                    socket.sendBufferSize = FALLBACK_SOCKET_BUFFER_BYTES
                    socket.receiveBufferSize = FALLBACK_SOCKET_BUFFER_BYTES
                }
                if (host != null && !socket.isConnected) {
                    LocalNetworkBinder.bindSocket(socket, host)
                }
            } catch (e: Exception) {
                Log.w(TAG, "Socket tuning warning: ${e.message}")
            }
            return socket
        }

        override fun createSocket(): Socket = tune(BoundSocket())
        override fun createSocket(host: String, port: Int): Socket =
            tune(delegate.createSocket(host, port), host)
        override fun createSocket(host: String, port: Int, localHost: InetAddress, localPort: Int): Socket =
            tune(delegate.createSocket(host, port, localHost, localPort), host)
        override fun createSocket(host: InetAddress, port: Int): Socket =
            tune(delegate.createSocket(host, port), host.hostAddress)
        override fun createSocket(address: InetAddress, port: Int, localAddress: InetAddress, localPort: Int): Socket =
            tune(delegate.createSocket(address, port, localAddress, localPort), address.hostAddress)
    }

    private val tunedSocketFactory = HighThroughputSocketFactory()

    private val highSpeedTlsSpec: ConnectionSpec = ConnectionSpec.Builder(ConnectionSpec.MODERN_TLS)
        .tlsVersions(TlsVersion.TLS_1_3, TlsVersion.TLS_1_2)
        .cipherSuites(
            CipherSuite.TLS_AES_128_GCM_SHA256,
            CipherSuite.TLS_AES_256_GCM_SHA384,
            CipherSuite.TLS_CHACHA20_POLY1305_SHA256,
            CipherSuite.TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256,
            CipherSuite.TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256,
            CipherSuite.TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256,
            CipherSuite.TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256
        )
        .build()

    private val sharedHttpClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .socketFactory(tunedSocketFactory)
            .connectionPool(connectionPool)
            .connectionSpecs(listOf(highSpeedTlsSpec, ConnectionSpec.CLEARTEXT))
            .connectTimeout(15, TimeUnit.SECONDS)
            .writeTimeout(120, TimeUnit.SECONDS)
            .readTimeout(180, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .build()
    }

    private val pinnedClients = ConcurrentHashMap<String, OkHttpClient>()
    private val activeCancelFlags = ConcurrentHashMap<String, AtomicBoolean>()
    private val watchdogExecutor = Executors.newSingleThreadScheduledExecutor { r ->
        Thread(r, "LocalShare-StallWatchdog").apply { isDaemon = true }
    }

    private fun getClient(expectedFingerprint: String?): OkHttpClient {
        if (expectedFingerprint.isNullOrEmpty()) {
            return sharedHttpClient
        }
        return pinnedClients.computeIfAbsent(expectedFingerprint) { fp ->
            createPinnedClient(fp)
        }
    }

    private fun createPinnedClient(expectedFingerprint: String?): OkHttpClient {
        val trustManager = object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) {}

            override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
                if (expectedFingerprint.isNullOrEmpty()) {
                    throw java.security.cert.CertificateException("No certificate pin configured")
                }

                val serverCert = chain?.firstOrNull()
                    ?: throw java.security.cert.CertificateException("No server certificate presented")

                val md = MessageDigest.getInstance("SHA-256")
                val digest = md.digest(serverCert.publicKey.encoded)
                val hexString = digest.joinToString(":") { String.format("%02X", it) }
                val actualFingerprint = "SHA256:$hexString"

                if (!actualFingerprint.equals(expectedFingerprint, ignoreCase = true)) {
                    throw java.security.cert.CertificateException(
                        "Certificate pinning failure: expected $expectedFingerprint, got $actualFingerprint"
                    )
                }
            }

            override fun getAcceptedIssuers(): Array<X509Certificate> = arrayOf()
        }

        val sslContext = SSLContext.getInstance("TLS")
        sslContext.init(null, arrayOf<TrustManager>(trustManager), java.security.SecureRandom())

        return OkHttpClient.Builder()
            .socketFactory(tunedSocketFactory)
            .connectionPool(connectionPool)
            .connectionSpecs(listOf(highSpeedTlsSpec))
            .sslSocketFactory(sslContext.socketFactory, trustManager)
            .hostnameVerifier { _, _ -> true } // Pinned by cert fingerprint, not DNS name
            .connectTimeout(15, TimeUnit.SECONDS)
            .writeTimeout(120, TimeUnit.SECONDS)
            .readTimeout(180, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .build()
    }

    @ReactMethod
    fun cancelSession(sessionId: String) {
        activeCancelFlags[sessionId]?.set(true)
        globalCancelFlags[sessionId]?.set(true)
        val prefix = "$sessionId:"
        for ((key, flag) in activeCancelFlags.entries) {
            if (key.startsWith(prefix)) flag.set(true)
        }
        for ((key, flag) in globalCancelFlags.entries) {
            if (key.startsWith(prefix)) flag.set(true)
        }
        for ((key, call) in activeCalls.entries) {
            if (key == sessionId || key.startsWith(prefix)) {
                try {
                    call.cancel()
                } catch (e: Exception) {
                    Log.d(TAG, "call.cancel($key) warning: ${e.message}")
                }
            }
        }
    }

    private fun emitTelemetry(
        sessionId: String,
        fileId: String,
        realtimeBytesPerSec: Double,
        avgBytesPerSec: Double,
        retryCount: Int,
        disconnectReason: String,
        resumeOffset: Long,
        streamCount: Int
    ) {
        val wifi = LocalNetworkBinder.getWifiTelemetry(reactApplicationContext)
        val map = Arguments.createMap().apply {
            putString("sessionId", sessionId)
            putString("fileId", fileId)
            putString("transportLabel", wifi.transportLabel)
            putString("band", wifi.band)
            putInt("frequencyMhz", wifi.frequencyMhz)
            putInt("linkSpeedMbps", wifi.linkSpeedMbps)
            putString("boundInterface", wifi.boundInterface)
            putDouble("realtimeBps", realtimeBytesPerSec)
            putDouble("avgBps", avgBytesPerSec)
            putInt("retryCount", retryCount)
            putString("disconnectReason", disconnectReason)
            putDouble("resumeOffset", resumeOffset.toDouble())
            putInt("streamCount", streamCount)
            putString("notificationStatus", NotificationHelper.lastTeardownStatus)
        }
        sendEvent("TransferTelemetry", map)
        if (disconnectReason.isNotEmpty()) {
            Log.w(
                TAG,
                "session=$sessionId iface=${wifi.boundInterface} band=${wifi.band} retry=$retryCount resumeOffset=$resumeOffset notif=${NotificationHelper.lastTeardownStatus} reason=$disconnectReason"
            )
        }
    }

    private fun fetchRemoteResumeOffset(
        client: OkHttpClient,
        baseUrl: String,
        sessionId: String,
        fileId: String,
        sessionToken: String
    ): Long {
        return try {
            val req = Request.Builder()
                .url("$baseUrl/v1/resume?sessionId=${Uri.encode(sessionId)}&fileId=${Uri.encode(fileId)}")
                .get()
                .apply {
                    if (sessionToken.isNotEmpty()) addHeader("x-localshare-session-token", sessionToken)
                }
                .build()
            client.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) return -1L
                val json = JSONObject(resp.body?.string() ?: "{}")
                json.optLong("offset", -1L)
            }
        } catch (e: Exception) {
            Log.w(TAG, "GET /v1/resume failed: ${e.message}")
            -1L
        }
    }

    private fun openSeekableDescriptor(fileUri: String): ParcelFileDescriptor? {
        return try {
            if (fileUri.startsWith("content://")) {
                reactApplicationContext.contentResolver.openFileDescriptor(Uri.parse(fileUri), "r")
            } else {
                val clean = if (fileUri.startsWith("file://")) Uri.decode(fileUri.removePrefix("file://")) else fileUri
                val f = File(clean)
                if (f.exists() && f.isFile) ParcelFileDescriptor.open(f, ParcelFileDescriptor.MODE_READ_ONLY) else null
            }
        } catch (e: Exception) {
            Log.w(TAG, "Could not open seekable FD for parallel upload: ${e.message}")
            null
        }
    }

    private fun canUseParallelStriping(fileUri: String, totalBytes: Long, startOffset: Long, parallelAllowed: Boolean): Boolean {
        if (!parallelAllowed) return false
        val remaining = totalBytes - startOffset
        if (remaining < PARALLEL_MIN_BYTES) return false
        val pfd = openSeekableDescriptor(fileUri) ?: return false
        return try {
            FileInputStream(pfd.fileDescriptor).use { fis ->
                val ch = fis.channel
                ch.position(startOffset)
                ch.size() >= totalBytes
            }
        } catch (_: Exception) {
            false
        } finally {
            try {
                pfd.close()
            } catch (e: Exception) {
                Log.d(TAG, "pfd.close() warning: ${e.message}")
            }
        }
    }

    /**
     * Upload [startOffset, total) across [streamCount] parallel TCP connections to PUT /v1/range.
     * Computes SHA-256 via HashingModule on completion of all ranges (or before commit).
     */
    private fun uploadParallelRanges(
        client: OkHttpClient,
        baseUrl: String,
        sessionId: String,
        fileId: String,
        fileUri: String,
        fileName: String,
        total: Long,
        startOffset: Long,
        streamCount: Int,
        sessionToken: String,
        cancelFlag: AtomicBoolean,
        startedAtMs: Long,
        retryCount: Int
    ): String {
        val remaining = total - startOffset
        val sliceSize = (remaining + streamCount - 1L) / streamCount
        val aggregateBytes = AtomicLong(startOffset)
        val transferStartMs = System.currentTimeMillis()
        val lastEmitMs = AtomicLong(transferStartMs)
        val lastEmitBytes = AtomicLong(startOffset)

        // Compute SHA-256 concurrently with the 4 TCP upload streams instead of re-reading
        // the entire file after network transmission finishes.
        val hashFuture = parallelExecutor.submit(Callable<String> {
            openSliceStream(fileUri).use { stream ->
                HashingModule.computeSha256(stream)
            }
        })

        fun reportProgress(force: Boolean) {
            val now = System.currentTimeMillis()
            val prevTime = lastEmitMs.get()
            val elapsed = now - prevTime
            if (!force && elapsed < 120) return
            if (!force && !lastEmitMs.compareAndSet(prevTime, now)) return
            if (force) lastEmitMs.set(now)
            val current = aggregateBytes.get()
            val prevBytes = lastEmitBytes.getAndSet(current)
            val totalElapsed = maxOf(1L, now - transferStartMs)
            val sentSoFar = maxOf(0L, current - startOffset)
            // Use real elapsed average speed for UI/ETA so kernel TCP buffer bursts don't show fake spikes.
            val avgBps = if (totalElapsed >= 350L || force) {
                sentSoFar * 1000.0 / totalElapsed
            } else {
                0.0
            }
            val windowBps = if (elapsed > 0) (current - prevBytes) * 1000.0 / elapsed else avgBps
            sendEvent("SendProgress", Arguments.createMap().apply {
                putString("sessionId", sessionId)
                putString("fileId", fileId)
                putString("fileName", fileName)
                putDouble("transferredBytes", current.toDouble())
                putDouble("totalBytes", total.toDouble())
                putDouble("speed", avgBps)
                putString("direction", "send")
                putString("status", "in_progress")
            })
            emitTelemetry(sessionId, fileId, windowBps, avgBps, retryCount, "", startOffset, streamCount)
        }

        val tasks = mutableListOf<Callable<Unit>>()
        for (idx in 0 until streamCount) {
            val rangeStart = startOffset + idx * sliceSize
            if (rangeStart >= total) break
            val rangeEnd = minOf(total, rangeStart + sliceSize) // exclusive
            val rangeLen = rangeEnd - rangeStart
            tasks.add(Callable {
                val body = object : RequestBody() {
                    override fun contentType(): MediaType = "application/octet-stream".toMediaType()
                    override fun contentLength(): Long = rangeLen
                    override fun isOneShot(): Boolean = true
                    override fun writeTo(sink: BufferedSink) {
                        val pfd = openSeekableDescriptor(fileUri)
                            ?: throw IOException("Cannot open file descriptor for parallel range $idx")
                        pfd.use { fd ->
                            FileInputStream(fd.fileDescriptor).use { fis ->
                                val ch: FileChannel = fis.channel
                                val buf = ByteArray(IO_BUFFER_BYTES)
                                val bb = ByteBuffer.wrap(buf)
                                var pos = rangeStart
                                var sent = 0L
                                while (sent < rangeLen) {
                                    if (cancelFlag.get()) {
                                        throw IOException("Transfer cancelled by user")
                                    }
                                    val toRead = minOf(buf.size.toLong(), rangeLen - sent).toInt()
                                    bb.clear()
                                    bb.limit(toRead)
                                    val n = ch.read(bb, pos)
                                    if (n <= 0) {
                                        throw IOException("Unexpected EOF in range $idx at offset $pos")
                                    }
                                    sink.write(buf, 0, n)
                                    pos += n
                                    sent += n
                                    aggregateBytes.addAndGet(n.toLong())
                                    lastTransferProgressAt["$sessionId:$fileId"]?.set(System.currentTimeMillis())
                                    reportProgress(false)
                                }
                            }
                        }
                    }
                }
                val req = Request.Builder()
                    .url("$baseUrl/v1/range")
                    .put(body)
                    .addHeader("x-localshare-session-id", sessionId)
                    .addHeader("x-file-id", fileId)
                    .addHeader("x-offset", rangeStart.toString())
                    .addHeader("x-range-end", rangeEnd.toString())
                    .apply {
                        if (sessionToken.isNotEmpty()) addHeader("x-localshare-session-token", sessionToken)
                    }
                    .build()
                val call = client.newCall(req)
                val rangeKey = "$sessionId:$fileId:$idx"
                activeCalls[rangeKey] = call
                try {
                    call.execute().use { resp ->
                        if (!resp.isSuccessful) {
                            throw IOException("Parallel range $idx failed with HTTP ${resp.code}")
                        }
                    }
                } finally {
                    activeCalls.remove(rangeKey)
                }
            })
        }

        val futures = tasks.map { parallelExecutor.submit(it) }
        try {
            for (f in futures) {
                f.get()
            }
        } catch (e: Exception) {
            futures.forEach { it.cancel(true) }
            hashFuture.cancel(true)
            val cause = e.cause ?: e
            throw if (cause is Exception) cause else IOException(cause.message, cause)
        }
        reportProgress(true)

        return try {
            hashFuture.get()
        } catch (e: Exception) {
            val cause = e.cause ?: e
            throw if (cause is Exception) cause else IOException(cause.message, cause)
        }
    }

    /**
     * Send one file with automatic retry/resume, optional parallel 4-stream TCP striping
     * for large files (> 10 MB), unified WakeLock + WifiLock, and live telemetry.
     */
    @ReactMethod
    fun sendFileStream(
        baseUrl: String,
        sessionId: String,
        fileId: String,
        fileUri: String,
        fileName: String,
        totalBytes: Double,
        startOffset: Double,
        chunkSize: Int,
        useStream: Boolean,
        sessionToken: String,
        expectedFingerprint: String,
        parallelAllowed: Boolean,
        promise: Promise
    ) {
        Thread({
            val cancelKey = "$sessionId:$fileId"
            val cancelFlag = AtomicBoolean(false)
            val stalledFlag = AtomicBoolean(false)
            val lastActivityAt = AtomicLong(System.currentTimeMillis())
            activeCancelFlags[cancelKey] = cancelFlag
            globalCancelFlags[cancelKey] = cancelFlag
            lastTransferProgressAt[cancelKey] = lastActivityAt
            val watchdogFuture = watchdogExecutor.scheduleAtFixedRate({
                val idleMs = System.currentTimeMillis() - lastActivityAt.get()
                if (!cancelFlag.get() && idleMs >= STALL_WATCHDOG_TIMEOUT_MS) {
                    Log.w(TAG, "Stall watchdog fired for $cancelKey after ${idleMs}ms with 0 bytes moved")
                    stalledFlag.set(true)
                    cancelFlag.set(true)
                    activeCalls.remove(cancelKey)?.cancel()
                    TransferForegroundService.stopAndClear(reactApplicationContext, "stall_watchdog")
                    NotificationHelper.showDismissibleTerminalNotification(
                        reactApplicationContext,
                        "Transfer Timed Out",
                        "$fileName stalled for ${STALL_WATCHDOG_TIMEOUT_MS / 1000}s and was stopped."
                    )
                }
            }, 2L, 2L, TimeUnit.SECONDS)
            TransferForegroundService.acquireTransferLocks(reactApplicationContext)

            val total = totalBytes.toLong()
            val actualChunkSize = if (chunkSize > 0) chunkSize.coerceIn(256 * 1024, 16 * 1024 * 1024) else 4 * 1024 * 1024
            var resumeFrom = minOf(startOffset.toLong().coerceAtLeast(0L), total)
            var attempt = 0
            val maxRetries = 3
            val sessionStartMs = System.currentTimeMillis()
            var lastDisconnectReason = ""

            try {
                val client = getClient(expectedFingerprint)

                while (true) {
                    try {
                        val sha256Hex: String
                        val useParallel = canUseParallelStriping(fileUri, total, resumeFrom, parallelAllowed)

                        if (useParallel) {
                            Log.i(TAG, "Starting $PARALLEL_STREAMS-stream parallel upload for $fileName ($total bytes, offset=$resumeFrom)")
                            sha256Hex = uploadParallelRanges(
                                client = client,
                                baseUrl = baseUrl,
                                sessionId = sessionId,
                                fileId = fileId,
                                fileUri = fileUri,
                                fileName = fileName,
                                total = total,
                                startOffset = resumeFrom,
                                streamCount = PARALLEL_STREAMS,
                                sessionToken = sessionToken,
                                cancelFlag = cancelFlag,
                                startedAtMs = sessionStartMs,
                                retryCount = attempt
                            )
                        } else {
                            sha256Hex = uploadSequentialStreamOrChunks(
                                client = client,
                                baseUrl = baseUrl,
                                sessionId = sessionId,
                                fileId = fileId,
                                fileUri = fileUri,
                                fileName = fileName,
                                total = total,
                                resumeFrom = resumeFrom,
                                chunkSize = actualChunkSize,
                                useStream = useStream,
                                sessionToken = sessionToken,
                                cancelFlag = cancelFlag,
                                startedAtMs = sessionStartMs,
                                retryCount = attempt
                            )
                        }

                        if (cancelFlag.get()) {
                            throw java.util.concurrent.CancellationException("Transfer cancelled by user")
                        }

                        // Commit file with SHA-256 verification
                        val commitPayload = JSONObject().apply {
                            put("sessionId", sessionId)
                            put("fileId", fileId)
                            put("sha256", sha256Hex)
                            put("lastChunk", true)
                        }

                        val commitReq = Request.Builder()
                            .url("$baseUrl/v1/file/commit")
                            .post(commitPayload.toString().toRequestBody("application/json".toMediaType()))
                            .apply {
                                if (sessionToken.isNotEmpty()) addHeader("x-localshare-session-token", sessionToken)
                            }
                            .build()

                        client.newCall(commitReq).execute().use { commitResp ->
                            val respStr = commitResp.body?.string() ?: "{}"
                            if (!commitResp.isSuccessful) {
                                throw IOException("Commit failed with HTTP ${commitResp.code}: $respStr")
                            }
                            val commitJson = JSONObject(respStr)
                            val verified = commitJson.optBoolean("verified", false)
                            val totalElapsed = maxOf(1L, System.currentTimeMillis() - sessionStartMs)
                            val avgBps = (total - startOffset.toLong()) * 1000.0 / totalElapsed
                            emitTelemetry(
                                sessionId,
                                fileId,
                                avgBps,
                                avgBps,
                                attempt,
                                lastDisconnectReason,
                                resumeFrom,
                                if (useParallel) PARALLEL_STREAMS else 1
                            )

                            sendEvent("SendFinished", Arguments.createMap().apply {
                                putString("sessionId", sessionId)
                                putString("fileId", fileId)
                                putBoolean("verified", verified)
                                putString("sha256", sha256Hex)
                            })

                            promise.resolve(Arguments.createMap().apply {
                                putBoolean("verified", verified)
                                putString("sha256", sha256Hex)
                            })
                        }
                        return@Thread
                    } catch (e: IOException) {
                        if (cancelFlag.get() || attempt >= maxRetries) {
                            throw e
                        }
                        attempt += 1
                        lastDisconnectReason = "${e.javaClass.simpleName}: ${e.localizedMessage ?: "io_error"}"
                        val backoffMs = 500L * (1L shl (attempt - 1))
                        Log.w(TAG, "Transient transfer error (attempt $attempt/$maxRetries): $lastDisconnectReason — backing off ${backoffMs}ms")
                        try {
                            Thread.sleep(backoffMs)
                        } catch (_: InterruptedException) {
                            Thread.currentThread().interrupt()
                            throw e
                        }
                        val remoteOffset = fetchRemoteResumeOffset(client, baseUrl, sessionId, fileId, sessionToken)
                        if (remoteOffset in 0..total) {
                            resumeFrom = remoteOffset
                        }
                        emitTelemetry(sessionId, fileId, 0.0, 0.0, attempt, lastDisconnectReason, resumeFrom, 1)
                    }
                }
            } catch (e: Exception) {
                val reason = if (stalledFlag.get()) {
                    "STALL_WATCHDOG_TIMEOUT (${STALL_WATCHDOG_TIMEOUT_MS / 1000}s)"
                } else {
                    "${e.javaClass.simpleName}: ${e.localizedMessage ?: "Upload failed"}"
                }
                emitTelemetry(sessionId, fileId, 0.0, 0.0, attempt, reason, resumeFrom, 1)
                if (!cancelFlag.get() || stalledFlag.get()) {
                    sendEvent("SendFailed", Arguments.createMap().apply {
                        putString("sessionId", sessionId)
                        putString("fileId", fileId)
                        putString("error", reason)
                    })
                }
                promise.reject(if (stalledFlag.get()) "ERR_STALL_TIMEOUT" else "ERR_STREAM_FAILED", reason, e)
            } finally {
                watchdogFuture.cancel(true)
                activeCalls.remove(cancelKey)
                lastTransferProgressAt.remove(cancelKey)
                activeCancelFlags.remove(cancelKey)
                globalCancelFlags.remove(cancelKey)
                TransferForegroundService.releaseTransferLocks()
            }
        }, "LocalShare-Send-$fileId").start()
    }

    private fun uploadSequentialStreamOrChunks(
        client: OkHttpClient,
        baseUrl: String,
        sessionId: String,
        fileId: String,
        fileUri: String,
        fileName: String,
        total: Long,
        resumeFrom: Long,
        chunkSize: Int,
        useStream: Boolean,
        sessionToken: String,
        cancelFlag: AtomicBoolean,
        startedAtMs: Long,
        retryCount: Int
    ): String {
        val digest = MessageDigest.getInstance("SHA-256")
        openSliceStream(fileUri).use { stream ->
            var offset = 0L
            if (resumeFrom > 0) {
                val prefix = ByteArray(IO_BUFFER_BYTES)
                while (offset < resumeFrom) {
                    if (cancelFlag.get()) {
                        throw java.util.concurrent.CancellationException("Transfer cancelled by user")
                    }
                    val r = stream.read(prefix, 0, minOf(prefix.size.toLong(), resumeFrom - offset).toInt())
                    if (r == -1) break
                    digest.update(prefix, 0, r)
                    offset += r
                }
            }

            var transferred = offset
            val seqStartMs = System.currentTimeMillis()
            var lastEmittedTime = seqStartMs
            var lastEmittedBytes = transferred

            fun emitProgress(force: Boolean) {
                val now = System.currentTimeMillis()
                val elapsed = now - lastEmittedTime
                if (!force && elapsed < 120) return
                val totalElapsed = maxOf(1L, now - seqStartMs)
                val avgBps = if (totalElapsed >= 350L || force) {
                    maxOf(0L, transferred - resumeFrom) * 1000.0 / totalElapsed
                } else {
                    0.0
                }
                val windowBps = if (elapsed > 0) (transferred - lastEmittedBytes) * 1000.0 / elapsed else avgBps
                lastEmittedTime = now
                lastEmittedBytes = transferred
                sendEvent("SendProgress", Arguments.createMap().apply {
                    putString("sessionId", sessionId)
                    putString("fileId", fileId)
                    putString("fileName", fileName)
                    putDouble("transferredBytes", transferred.toDouble())
                    putDouble("totalBytes", total.toDouble())
                    putDouble("speed", avgBps)
                    putString("direction", "send")
                    putString("status", "in_progress")
                })
                emitTelemetry(sessionId, fileId, windowBps, avgBps, retryCount, "", resumeFrom, 1)
            }

            if (useStream) {
                val streamStart = offset
                val remaining = total - streamStart
                val body = object : RequestBody() {
                    override fun contentType(): MediaType = "application/octet-stream".toMediaType()
                    override fun contentLength(): Long = remaining
                    override fun isOneShot(): Boolean = true
                    override fun writeTo(sink: BufferedSink) {
                        val buf = ByteArray(IO_BUFFER_BYTES)
                        var sent = 0L
                        while (sent < remaining) {
                            if (cancelFlag.get()) {
                                throw IOException("Transfer cancelled by user")
                            }
                            val r = stream.read(buf, 0, minOf(buf.size.toLong(), remaining - sent).toInt())
                            if (r == -1) {
                                throw IOException("File ended early at ${streamStart + sent} of $total bytes")
                            }
                            digest.update(buf, 0, r)
                            sink.write(buf, 0, r)
                            sent += r
                            transferred = streamStart + sent
                            lastTransferProgressAt["$sessionId:$fileId"]?.set(System.currentTimeMillis())
                            emitProgress(false)
                        }
                    }
                }
                val req = Request.Builder()
                    .url("$baseUrl/v1/stream")
                    .put(body)
                    .addHeader("x-localshare-session-id", sessionId)
                    .addHeader("x-file-id", fileId)
                    .addHeader("x-offset", streamStart.toString())
                    .apply {
                        if (sessionToken.isNotEmpty()) addHeader("x-localshare-session-token", sessionToken)
                    }
                    .build()
                client.newCall(req).execute().use { resp ->
                    if (!resp.isSuccessful) {
                        throw IOException("Upload failed with HTTP ${resp.code}")
                    }
                }
                emitProgress(true)
            } else {
                val buffer = ByteArray(chunkSize)
                while (transferred < total) {
                    if (cancelFlag.get()) {
                        throw java.util.concurrent.CancellationException("Transfer cancelled by user")
                    }

                    val toRead = minOf(buffer.size.toLong(), total - transferred).toInt()
                    var chunkRead = 0
                    while (chunkRead < toRead) {
                        val r = stream.read(buffer, chunkRead, toRead - chunkRead)
                        if (r == -1) break
                        chunkRead += r
                    }
                    if (chunkRead <= 0) break

                    digest.update(buffer, 0, chunkRead)
                    val body = buffer.toRequestBody("application/octet-stream".toMediaType(), 0, chunkRead)
                    val req = Request.Builder()
                        .url("$baseUrl/v1/chunk")
                        .put(body)
                        .addHeader("x-localshare-session-id", sessionId)
                        .addHeader("x-file-id", fileId)
                        .addHeader("x-offset", offset.toString())
                        .apply {
                            if (sessionToken.isNotEmpty()) addHeader("x-localshare-session-token", sessionToken)
                        }
                        .build()

                    client.newCall(req).execute().use { resp ->
                        if (!resp.isSuccessful) {
                            throw IOException("Chunk upload failed with HTTP ${resp.code}")
                        }
                    }

                    offset += chunkRead
                    transferred += chunkRead
                    emitProgress(transferred >= total)
                }
            }
        }
        return digest.digest().joinToString("") { String.format("%02x", it) }
    }

    @ReactMethod
    fun sendSessionRequest(
        url: String,
        expectedFingerprint: String?,
        payloadJson: String,
        promise: Promise
    ) {
        Thread {
            try {
                val client = getClient(expectedFingerprint)
                val body = payloadJson.toRequestBody("application/json".toMediaType())
                val request = Request.Builder()
                    .url(url)
                    .post(body)
                    .build()

                client.newCall(request).execute().use { response ->
                    val responseBody = response.body?.string() ?: "{}"
                    if (response.isSuccessful) {
                        promise.resolve(responseBody)
                    } else {
                        promise.reject("ERR_HTTP_${response.code}", responseBody)
                    }
                }
            } catch (e: Exception) {
                promise.reject("ERR_CLIENT_REQUEST_FAILED", e.localizedMessage, e)
            }
        }.start()
    }

    @ReactMethod
    fun uploadChunk(
        url: String,
        headers: ReadableMap,
        chunkBase64: String,
        promise: Promise
    ) {
        Thread {
            try {
                val expectedFingerprint = if (headers.hasKey("x-expected-fingerprint")) {
                    headers.getString("x-expected-fingerprint")
                } else null

                val client = getClient(expectedFingerprint)
                val chunkBytes = android.util.Base64.decode(chunkBase64, android.util.Base64.NO_WRAP)
                val body = chunkBytes.toRequestBody("application/octet-stream".toMediaType())

                val reqBuilder = Request.Builder().url(url).put(body)

                if (headers.hasKey("x-localshare-session-id")) {
                    reqBuilder.addHeader("x-localshare-session-id", headers.getString("x-localshare-session-id")!!)
                }
                if (headers.hasKey("x-file-id")) {
                    reqBuilder.addHeader("x-file-id", headers.getString("x-file-id")!!)
                }
                if (headers.hasKey("x-offset")) {
                    reqBuilder.addHeader("x-offset", headers.getString("x-offset")!!)
                }

                client.newCall(reqBuilder.build()).execute().use { response ->
                    val responseBody = response.body?.string() ?: "{}"
                    if (response.isSuccessful) {
                        promise.resolve(responseBody)
                    } else {
                        promise.reject("ERR_CHUNK_FAILED_${response.code}", responseBody)
                    }
                }
            } catch (e: Exception) {
                promise.reject("ERR_UPLOAD_CHUNK", e.localizedMessage, e)
            }
        }.start()
    }

    @ReactMethod
    fun uploadChunkFromUri(
        url: String,
        fileUri: String,
        offset: Double,
        length: Int,
        headers: ReadableMap,
        promise: Promise
    ) {
        Thread {
            TransferForegroundService.acquireTransferLocks(reactApplicationContext)
            try {
                val expectedFingerprint = if (headers.hasKey("x-expected-fingerprint")) {
                    headers.getString("x-expected-fingerprint")
                } else null

                val client = getClient(expectedFingerprint)
                val body = StreamingSliceRequestBody(fileUri, offset.toLong(), length)
                val reqBuilder = Request.Builder().url(url).put(body)

                if (headers.hasKey("x-localshare-session-id")) {
                    headers.getString("x-localshare-session-id")?.let { reqBuilder.addHeader("x-localshare-session-id", it) }
                }
                if (headers.hasKey("x-file-id")) {
                    headers.getString("x-file-id")?.let { reqBuilder.addHeader("x-file-id", it) }
                }
                if (headers.hasKey("x-offset")) {
                    headers.getString("x-offset")?.let { reqBuilder.addHeader("x-offset", it) }
                }
                if (headers.hasKey("x-localshare-session-token")) {
                    headers.getString("x-localshare-session-token")?.let {
                        if (it.isNotEmpty()) reqBuilder.addHeader("x-localshare-session-token", it)
                    }
                }

                client.newCall(reqBuilder.build()).execute().use { response ->
                    val responseBody = response.body?.string() ?: "{}"
                    if (response.isSuccessful) {
                        promise.resolve(responseBody)
                    } else {
                        promise.reject("ERR_CHUNK_FAILED_${response.code}", responseBody)
                    }
                }
            } catch (e: Exception) {
                promise.reject("ERR_UPLOAD_CHUNK_URI", e.localizedMessage, e)
            } finally {
                TransferForegroundService.releaseTransferLocks()
            }
        }.start()
    }

    @ReactMethod
    fun uploadFilePost(url: String, fileUri: String, totalBytes: Double, promise: Promise) {
        Thread {
            TransferForegroundService.acquireTransferLocks(reactApplicationContext)
            try {
                val client = getClient(null)
                val length = totalBytes.toLong()
                val body = object : RequestBody() {
                    override fun contentType(): MediaType = "application/octet-stream".toMediaType()
                    override fun contentLength(): Long = length
                    override fun isOneShot(): Boolean = true
                    override fun writeTo(sink: BufferedSink) {
                        openSliceStream(fileUri).use { stream ->
                            val buf = ByteArray(IO_BUFFER_BYTES)
                            while (true) {
                                val r = stream.read(buf)
                                if (r == -1) break
                                sink.write(buf, 0, r)
                            }
                        }
                    }
                }
                val request = Request.Builder().url(url).post(body).build()
                client.newCall(request).execute().use { response ->
                    val responseBody = response.body?.string() ?: "{}"
                    if (response.isSuccessful) {
                        promise.resolve(responseBody)
                    } else {
                        promise.reject("ERR_UPLOAD_POST_${response.code}", responseBody)
                    }
                }
            } catch (e: Exception) {
                promise.reject("ERR_UPLOAD_POST", e.localizedMessage, e)
            } finally {
                TransferForegroundService.releaseTransferLocks()
            }
        }.start()
    }

    private fun uniqueDownloadFile(dir: File, cleanName: String): File {
        val initial = File(dir, cleanName)
        if (!initial.exists()) return initial
        val dot = cleanName.lastIndexOf('.')
        val stem = if (dot > 0) cleanName.substring(0, dot) else cleanName
        val ext = if (dot > 0) cleanName.substring(dot) else ""
        var counter = 2
        var candidate = File(dir, "$stem ($counter)$ext")
        while (candidate.exists()) {
            counter += 1
            candidate = File(dir, "$stem ($counter)$ext")
        }
        return candidate
    }

    @ReactMethod
    fun downloadUrlToFile(url: String, fileName: String, promise: Promise) {
        Thread {
            TransferForegroundService.acquireTransferLocks(reactApplicationContext)
            var partFile: File? = null
            try {
                val dir = File(
                    android.os.Environment.getExternalStoragePublicDirectory(android.os.Environment.DIRECTORY_DOWNLOADS),
                    "LocalShare"
                )
                if (!dir.exists()) dir.mkdirs()
                val baseName = File(fileName).name.trim().replace(Regex("[\\\\/:*?\"<>|\\u0000-\\u001F]"), "_")
                val safeName = if (baseName.isEmpty() || baseName == "." || baseName == "..") "received_file" else baseName
                val destFile = uniqueDownloadFile(dir, safeName)
                if (!destFile.canonicalFile.path.startsWith(dir.canonicalFile.path + File.separator)) {
                    promise.reject("ERR_INVALID_FILENAME", "Invalid destination file name")
                    return@Thread
                }
                val tempPart = File(dir, "${destFile.name}.${System.nanoTime()}.localshare.part")
                partFile = tempPart

                val client = getClient(null)
                val request = Request.Builder().url(url).get().build()

                client.newCall(request).execute().use { response ->
                    if (!response.isSuccessful) {
                        promise.reject("ERR_DOWNLOAD_HTTP_${response.code}", "HTTP ${response.code}")
                        return@use
                    }
                    val body = response.body
                        ?: run {
                            promise.reject("ERR_DOWNLOAD_EMPTY", "Empty response body")
                            return@use
                        }
                    val expectedLength = body.contentLength()
                    var downloaded = 0L
                    body.byteStream().use { input ->
                        BufferedOutputStream(tempPart.outputStream(), IO_BUFFER_BYTES).use { output ->
                            val buf = ByteArray(IO_BUFFER_BYTES)
                            while (true) {
                                val r = input.read(buf)
                                if (r == -1) break
                                output.write(buf, 0, r)
                                downloaded += r
                            }
                            output.flush()
                        }
                    }
                    if (expectedLength > 0L && downloaded != expectedLength) {
                        tempPart.delete()
                        promise.reject("ERR_DOWNLOAD_TRUNCATED", "Download truncated ($downloaded/$expectedLength bytes)")
                        return@use
                    }
                    val finalDest = uniqueDownloadFile(dir, safeName)
                    if (!tempPart.renameTo(finalDest)) {
                        tempPart.delete()
                        promise.reject("ERR_DOWNLOAD_RENAME", "Could not finalize downloaded file")
                        return@use
                    }
                    partFile = null
                    try {
                        android.media.MediaScannerConnection.scanFile(
                            reactApplicationContext,
                            arrayOf(finalDest.absolutePath),
                            null,
                            null
                        )
                    } catch (scanErr: Exception) {
                        Log.d(TAG, "MediaScanner scanFile warning: ${scanErr.message}")
                    }
                    val result = Arguments.createMap()
                    result.putString("savedPath", finalDest.absolutePath)
                    result.putDouble("size", finalDest.length().toDouble())
                    promise.resolve(result)
                }
            } catch (e: Exception) {
                partFile?.let { if (it.exists()) it.delete() }
                promise.reject("ERR_DOWNLOAD_URL", e.localizedMessage, e)
            } finally {
                TransferForegroundService.releaseTransferLocks()
            }
        }.start()
    }

    private fun openSliceStream(fileUri: String): InputStream {
        return if (fileUri.startsWith("content://")) {
            reactApplicationContext.contentResolver.openInputStream(Uri.parse(fileUri))
                ?: throw FileNotFoundException("Cannot open content URI: $fileUri")
        } else {
            val clean = if (fileUri.startsWith("file://")) fileUri.removePrefix("file://") else fileUri
            FileInputStream(File(clean))
        }
    }

    private inner class StreamingSliceRequestBody(
        private val fileUri: String,
        private val offset: Long,
        private val length: Int
    ) : RequestBody() {
        override fun contentType(): MediaType = "application/octet-stream".toMediaType()
        override fun contentLength(): Long = length.toLong()

        override fun writeTo(sink: BufferedSink) {
            openSliceStream(fileUri).use { stream ->
                if (stream is FileInputStream && offset > 0) {
                    stream.channel.position(offset)
                } else {
                    var toSkip = offset
                    val skipDiscard = ByteArray(64 * 1024)
                    while (toSkip > 0) {
                        val skipped = stream.skip(toSkip)
                        if (skipped > 0) {
                            toSkip -= skipped
                        } else {
                            val drained = stream.read(skipDiscard, 0, minOf(skipDiscard.size.toLong(), toSkip).toInt())
                            if (drained == -1) break
                            toSkip -= drained
                        }
                    }
                }

                val buffer = ByteArray(512 * 1024)
                var remaining = length
                while (remaining > 0) {
                    val read = stream.read(buffer, 0, minOf(buffer.size, remaining))
                    if (read == -1) break
                    sink.write(buffer, 0, read)
                    remaining -= read
                }
            }
        }
    }

    private fun sendEvent(eventName: String, params: Any?) {
        if (reactApplicationContext.hasActiveReactInstance()) {
            reactApplicationContext
                .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                .emit(eventName, params)
        }
    }

    override fun invalidate() {
        watchdogExecutor.shutdownNow()
        parallelExecutor.shutdownNow()
        super.invalidate()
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
        private const val TAG = "LocalShareClient"
        private const val SOCKET_BUFFER_BYTES = 2 * 1024 * 1024
        private const val FALLBACK_SOCKET_BUFFER_BYTES = 1024 * 1024
        private const val IO_BUFFER_BYTES = 1024 * 1024
        private const val PARALLEL_MIN_BYTES = 10L * 1024L * 1024L
        private const val PARALLEL_STREAMS = 4
        private const val STALL_WATCHDOG_TIMEOUT_MS = 18_000L

        private val globalCancelFlags = ConcurrentHashMap<String, AtomicBoolean>()
        private val activeCalls = ConcurrentHashMap<String, Call>()
        private val lastTransferProgressAt = ConcurrentHashMap<String, AtomicLong>()

        fun cancelAllActive() {
            for (flag in globalCancelFlags.values) {
                flag.set(true)
            }
            for ((key, call) in activeCalls.entries.toList()) {
                try {
                    call.cancel()
                } catch (e: Exception) {
                    Log.d(TAG, "cancelAllActive call.cancel($key) warning: ${e.message}")
                }
                activeCalls.remove(key)
            }
        }
    }
}
