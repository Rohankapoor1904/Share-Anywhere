package com.rohan.localshare.crypto

import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import android.net.Uri
import android.os.ParcelFileDescriptor
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.io.File
import java.io.FileInputStream
import java.io.InputStream
import java.security.MessageDigest
import java.util.concurrent.Executors

/**
 * Native streaming SHA-256 computation over local files with progress reporting.
 */
class HashingModule(reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {

    private val hashExecutor = Executors.newFixedThreadPool(2)

    override fun getName(): String = "HashingModule"

    override fun invalidate() {
        hashExecutor.shutdownNow()
        super.invalidate()
    }

    @ReactMethod
    fun computeFileHash(filePath: String, promise: Promise) {
        try {
            hashExecutor.execute {
                try {
                    val digest = MessageDigest.getInstance("SHA-256")
                    val buffer = ByteArray(512 * 1024)
                    var processedBytes = 0L
                    var lastEmitMs = 0L

                    val (totalBytes, stream) = openStreamWithLength(filePath)
                    stream.use { input ->
                        var read: Int
                        while (input.read(buffer).also { read = it } != -1) {
                            digest.update(buffer, 0, read)
                            processedBytes += read

                            val now = System.currentTimeMillis()
                            if (now - lastEmitMs >= 150L) {
                                lastEmitMs = now
                                emitProgress(filePath, totalBytes, processedBytes)
                            }
                        }
                    }
                    emitProgress(filePath, totalBytes, processedBytes)

                    val hexString = digest.digest().joinToString("") { String.format("%02x", it) }
                    val result = Arguments.createMap().apply {
                        putString("sha256", hexString)
                        putString("filePath", filePath)
                    }
                    promise.resolve(result)
                } catch (e: Exception) {
                    promise.reject("ERR_HASHING_FAILED", e.localizedMessage, e)
                }
            }
        } catch (e: Exception) {
            promise.reject("ERR_HASHING_FAILED", e.localizedMessage, e)
        }
    }

    private fun emitProgress(filePath: String, totalBytes: Long, processedBytes: Long) {
        val params = Arguments.createMap().apply {
            putString("filePath", filePath)
            putDouble("totalBytes", totalBytes.toDouble())
            putDouble("processedBytes", processedBytes.toDouble())
        }
        sendEvent("HashingProgress", params)
    }

    /**
     * Open a stream and resolve its length in a single descriptor open when possible.
     */
    private fun openStreamWithLength(pathOrUri: String): Pair<Long, InputStream> {
        return if (pathOrUri.startsWith("content://")) {
            val uri = Uri.parse(pathOrUri)
            val pfd = reactApplicationContext.contentResolver.openFileDescriptor(uri, "r")
            if (pfd != null) {
                Pair(pfd.statSize, ParcelFileDescriptor.AutoCloseInputStream(pfd))
            } else {
                val input = reactApplicationContext.contentResolver.openInputStream(uri)
                    ?: throw java.io.FileNotFoundException("Cannot open content URI: $pathOrUri")
                Pair(-1L, input)
            }
        } else {
            val file = File(normalizePath(pathOrUri))
            if (!file.exists() || !file.isFile) {
                throw java.io.FileNotFoundException("File does not exist: $pathOrUri")
            }
            Pair(file.length(), FileInputStream(file))
        }
    }

    private fun normalizePath(pathOrUri: String): String {
        return if (pathOrUri.startsWith("file://")) pathOrUri.removePrefix("file://") else pathOrUri
    }

    private fun sendEvent(eventName: String, params: Any?) {
        if (reactApplicationContext.hasActiveReactInstance()) {
            reactApplicationContext
                .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                .emit(eventName, params)
        }
    }

    companion object {
        fun computeSha256(file: File): String {
            FileInputStream(file).use { fis ->
                return computeSha256(fis)
            }
        }

        fun computeSha256(stream: InputStream): String {
            val digest = MessageDigest.getInstance("SHA-256")
            val buffer = ByteArray(1024 * 1024)
            var read: Int
            while (stream.read(buffer).also { read = it } != -1) {
                digest.update(buffer, 0, read)
            }
            return digest.digest().joinToString("") { String.format("%02x", it) }
        }
    }
}

