package com.rohan.localshare.transfer

import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import android.content.Context
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.Build
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import okhttp3.MediaType
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okio.BufferedSink
import java.io.BufferedOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.InputStream
import java.net.InetAddress
import java.net.Socket
import java.security.MessageDigest
import java.security.cert.X509Certificate
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import javax.net.SocketFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManager
import javax.net.ssl.X509TrustManager

/**
 * Pinned HTTPS Client Module executing chunk uploads and session handshakes
 * with custom certificate fingerprint verification.
 * Complies with §7: rejects peers if certificate fingerprint does not match pinned trust store.
 */
class TransferClientModule(reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    override fun getName(): String = "TransferClientModule"

    private val connectionPool = okhttp3.ConnectionPool(5, 60, TimeUnit.SECONDS)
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
            wm?.createWifiLock(mode, "LocalShare:ClientTransferLock")?.apply {
                setReferenceCounted(false)
            }
        } catch (_: Exception) {
            null
        }
    }

    private val wifiLockSync = Any()
    private fun acquireWifiLock() {
        synchronized(wifiLockSync) {
            if (activeTransferLockCount.incrementAndGet() == 1) {
                try {
                    wifiLock?.let { if (!it.isHeld) it.acquire() }
                } catch (_: Exception) {}
            }
        }
    }

    private fun releaseWifiLock() {
        synchronized(wifiLockSync) {
            if (activeTransferLockCount.decrementAndGet() <= 0) {
                activeTransferLockCount.set(0)
                try {
                    wifiLock?.let { if (it.isHeld) it.release() }
                } catch (_: Exception) {}
            }
        }
    }

    private class HighThroughputSocketFactory : SocketFactory() {
        private val delegate = getDefault()

        private fun tune(socket: Socket): Socket {
            try {
                socket.tcpNoDelay = true
                socket.sendBufferSize = 512 * 1024
                socket.receiveBufferSize = 512 * 1024
            } catch (_: Exception) {}
            return socket
        }

        override fun createSocket(): Socket = tune(delegate.createSocket())
        override fun createSocket(host: String, port: Int): Socket = tune(delegate.createSocket(host, port))
        override fun createSocket(host: String, port: Int, localHost: InetAddress, localPort: Int): Socket =
            tune(delegate.createSocket(host, port, localHost, localPort))
        override fun createSocket(host: InetAddress, port: Int): Socket = tune(delegate.createSocket(host, port))
        override fun createSocket(address: InetAddress, port: Int, localAddress: InetAddress, localPort: Int): Socket =
            tune(delegate.createSocket(address, port, localAddress, localPort))
    }

    private val tunedSocketFactory = HighThroughputSocketFactory()

    private val sharedHttpClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .socketFactory(tunedSocketFactory)
            .connectionPool(connectionPool)
            .connectTimeout(15, TimeUnit.SECONDS)
            .writeTimeout(120, TimeUnit.SECONDS)
            .readTimeout(180, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .build()
    }

    private val pinnedClients = java.util.concurrent.ConcurrentHashMap<String, OkHttpClient>()
    private val activeCancelFlags = java.util.concurrent.ConcurrentHashMap<String, java.util.concurrent.atomic.AtomicBoolean>()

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
        val prefix = "$sessionId:"
        for ((key, flag) in activeCancelFlags.entries) {
            if (key.startsWith(prefix)) flag.set(true)
        }
    }

    /**
     * Send one file. With [useStream] the whole remainder goes in a single PUT to
     * /v1/stream (no per-chunk round trips); otherwise sequential PUTs to /v1/chunk.
     * The SHA-256 is computed while reading and sent with the commit, so the file is
     * read exactly once.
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
        promise: Promise
    ) {
        Thread {
            val cancelKey = "$sessionId:$fileId"
            val cancelFlag = java.util.concurrent.atomic.AtomicBoolean(false)
            activeCancelFlags[cancelKey] = cancelFlag
            acquireWifiLock()

            try {
                val client = getClient(expectedFingerprint)
                val total = totalBytes.toLong()
                val actualChunkSize = if (chunkSize > 0) chunkSize.coerceIn(64 * 1024, 16 * 1024 * 1024) else 4 * 1024 * 1024
                val digest = MessageDigest.getInstance("SHA-256")

                openSliceStream(fileUri).use { stream ->
                    var offset = 0L
                    val resumeFrom = minOf(startOffset.toLong(), total)
                    // The commit hash covers the whole file, so hash the part the receiver
                    // already has instead of skipping it (skipping broke resumed uploads).
                    if (resumeFrom > 0) {
                        val prefix = ByteArray(1024 * 1024)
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
                    var lastEmittedTime = System.currentTimeMillis()
                    var lastEmittedBytes = transferred

                    fun emitProgress(force: Boolean) {
                        val now = System.currentTimeMillis()
                        val elapsed = now - lastEmittedTime
                        if (!force && elapsed < 150) return
                        val bytesPerSec = if (elapsed > 0) (transferred - lastEmittedBytes) * 1000.0 / elapsed else 0.0
                        lastEmittedTime = now
                        lastEmittedBytes = transferred
                        val progressMap = Arguments.createMap().apply {
                            putString("sessionId", sessionId)
                            putString("fileId", fileId)
                            putString("fileName", fileName)
                            putDouble("transferredBytes", transferred.toDouble())
                            putDouble("totalBytes", totalBytes)
                            putDouble("speed", bytesPerSec)
                            putString("direction", "send")
                            putString("status", "in_progress")
                        }
                        sendEvent("SendProgress", progressMap)
                    }

                    if (useStream) {
                        val streamStart = offset
                        val remaining = total - streamStart
                        val body = object : RequestBody() {
                            override fun contentType(): MediaType = "application/octet-stream".toMediaType()
                            override fun contentLength(): Long = remaining
                            // The file stream can only be read once, so OkHttp must never replay this body.
                            override fun isOneShot(): Boolean = true
                            override fun writeTo(sink: BufferedSink) {
                                val buf = ByteArray(1024 * 1024)
                                var sent = 0L
                                while (sent < remaining) {
                                    if (cancelFlag.get()) {
                                        throw java.io.IOException("Transfer cancelled by user")
                                    }
                                    val r = stream.read(buf, 0, minOf(buf.size.toLong(), remaining - sent).toInt())
                                    if (r == -1) {
                                        throw java.io.IOException("File ended early at ${streamStart + sent} of $total bytes")
                                    }
                                    digest.update(buf, 0, r)
                                    sink.write(buf, 0, r)
                                    sent += r
                                    transferred = streamStart + sent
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
                                throw java.io.IOException("Upload failed with HTTP ${resp.code}")
                            }
                        }
                        emitProgress(true)
                    } else {
                        val buffer = ByteArray(actualChunkSize)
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
                                    throw java.io.IOException("Chunk upload failed with HTTP ${resp.code}")
                                }
                            }

                            offset += chunkRead
                            transferred += chunkRead
                            emitProgress(transferred >= total)
                        }
                    }

                    if (cancelFlag.get()) {
                        throw java.util.concurrent.CancellationException("Transfer cancelled by user")
                    }

                    // Automatic /v1/file/commit
                    val sha256Hex = digest.digest().joinToString("") { String.format("%02x", it) }
                    val commitPayload = org.json.JSONObject().apply {
                        put("sessionId", sessionId)
                        put("fileId", fileId)
                        put("sha256", sha256Hex)
                        put("lastChunk", true)
                    }

                    val commitBody = commitPayload.toString().toRequestBody("application/json".toMediaType())
                    val commitReq = Request.Builder()
                        .url("$baseUrl/v1/file/commit")
                        .post(commitBody)
                        .apply {
                            if (sessionToken.isNotEmpty()) addHeader("x-localshare-session-token", sessionToken)
                        }
                        .build()

                    client.newCall(commitReq).execute().use { commitResp ->
                        val respStr = commitResp.body?.string() ?: "{}"
                        if (!commitResp.isSuccessful) {
                            throw java.io.IOException("Commit failed with HTTP ${commitResp.code}: $respStr")
                        }
                        val commitJson = org.json.JSONObject(respStr)
                        val verified = commitJson.optBoolean("verified", false)

                        val finishedMap = Arguments.createMap().apply {
                            putString("sessionId", sessionId)
                            putString("fileId", fileId)
                            putBoolean("verified", verified)
                            putString("sha256", sha256Hex)
                        }
                        sendEvent("SendFinished", finishedMap)

                        val result = Arguments.createMap().apply {
                            putBoolean("verified", verified)
                            putString("sha256", sha256Hex)
                        }
                        promise.resolve(result)
                    }
                }
            } catch (e: Exception) {
                if (!cancelFlag.get()) {
                    val failMap = Arguments.createMap().apply {
                        putString("sessionId", sessionId)
                        putString("fileId", fileId)
                        putString("error", e.localizedMessage ?: "Upload failed")
                    }
                    sendEvent("SendFailed", failMap)
                }
                promise.reject("ERR_STREAM_FAILED", e.localizedMessage, e)
            } finally {
                activeCancelFlags.remove(cancelKey)
                releaseWifiLock()
            }
        }.start()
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

    /**
     * Stream a real file slice (content:// URI or file path) directly to the remote
     * server as a PUT body. Binary bytes never cross the React Native bridge.
     */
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
            acquireWifiLock()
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
                releaseWifiLock()
            }
        }.start()
    }

    /**
     * Stream a full local file or content:// URI as an HTTP POST body (used by LocalSend v2).
     */
    @ReactMethod
    fun uploadFilePost(url: String, fileUri: String, totalBytes: Double, promise: Promise) {
        Thread {
            acquireWifiLock()
            try {
                val client = getClient(null)
                val length = totalBytes.toLong()
                val body = object : RequestBody() {
                    override fun contentType(): MediaType = "application/octet-stream".toMediaType()
                    override fun contentLength(): Long = length
                    override fun isOneShot(): Boolean = true
                    override fun writeTo(sink: BufferedSink) {
                        openSliceStream(fileUri).use { stream ->
                            val buf = ByteArray(512 * 1024)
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
                releaseWifiLock()
            }
        }.start()
    }

    /**
     * Stream a remote /v1/fs/download file directly into Downloads/LocalShare/<fileName>.
     * Real bytes are written to disk; nothing is buffered in the JS layer.
     */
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
            acquireWifiLock()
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
                        BufferedOutputStream(tempPart.outputStream(), 512 * 1024).use { output ->
                            val buf = ByteArray(256 * 1024)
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
                    } catch (_: Exception) {}
                    val result = Arguments.createMap()
                    result.putString("savedPath", finalDest.absolutePath)
                    result.putDouble("size", finalDest.length().toDouble())
                    promise.resolve(result)
                }
            } catch (e: Exception) {
                partFile?.let { if (it.exists()) it.delete() }
                promise.reject("ERR_DOWNLOAD_URL", e.localizedMessage, e)
            } finally {
                releaseWifiLock()
            }
        }.start()
    }

    private fun openSliceStream(fileUri: String): InputStream {
        return if (fileUri.startsWith("content://")) {
            reactApplicationContext.contentResolver.openInputStream(Uri.parse(fileUri))
                ?: throw java.io.FileNotFoundException("Cannot open content URI: $fileUri")
        } else {
            val clean = if (fileUri.startsWith("file://")) fileUri.removePrefix("file://") else fileUri
            FileInputStream(File(clean))
        }
    }

    /**
     * OkHttp RequestBody that streams [length] bytes starting at [offset] from a file
     * without loading the whole slice into memory.
     */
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
                    val skipDiscard = ByteArray(16 * 1024)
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

                val buffer = ByteArray(256 * 1024)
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

    @ReactMethod
    fun addListener(eventName: String) {
        // Required for React Native NativeEventEmitter
    }

    @ReactMethod
    fun removeListeners(count: Int) {
        // Required for React Native NativeEventEmitter
    }
}

