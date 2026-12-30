package com.rohan.localshare.transfer

import java.io.File
import java.security.MessageDigest

internal object TransferSecurityHelper {
    const val MAX_CONTROL_BODY_BYTES = 4 * 1024 * 1024
    const val SESSION_TTL_MS = 10L * 60L * 1000L

    class BodyTooLargeException : RuntimeException("Request body exceeds $MAX_CONTROL_BODY_BYTES bytes")

    fun sha256Hex(raw: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(raw.toByteArray(Charsets.UTF_8))
        return digest.joinToString("") { "%02x".format(it) }
    }

    fun constantTimeEquals(a: String, b: String): Boolean {
        return MessageDigest.isEqual(a.toByteArray(Charsets.UTF_8), b.toByteArray(Charsets.UTF_8))
    }

    fun resolveConfinedPath(root: File, requested: String?): File {
        val rootCanon = root.canonicalFile
        if (requested.isNullOrEmpty()) return rootCanon
        val candidateCanon = File(requested).canonicalFile
        val rootPath = rootCanon.path
        val candPath = candidateCanon.path
        val inRoot = candPath == rootPath || candPath.startsWith(rootPath + File.separator)
        if (!inRoot) throw SecurityException("Path escapes browse root")
        return candidateCanon
    }

    fun isRootItself(root: File, target: File): Boolean = root.canonicalFile == target.canonicalFile

    fun extractToken(headers: Map<String, String>, queryToken: String?): String {
        val headerTok = headers["x-localshare-token"]?.trim().orEmpty()
        if (headerTok.isNotEmpty()) return headerTok
        val auth = headers["authorization"]?.trim().orEmpty()
        if (auth.length > 7 && auth.substring(0, 7).equals("Bearer ", ignoreCase = true)) {
            val bearer = auth.substring(7).trim()
            if (bearer.isNotEmpty()) return bearer
        }
        return queryToken?.trim().orEmpty()
    }

    fun isTokenProtectedRoute(path: String): Boolean {
        return path.startsWith("/v1/fs/") ||
            path == "/v1/telemetry" ||
            path == "/v1/clipboard" ||
            path == "/v1/live/ping" ||
            path == "/v1/live/disconnect"
    }

    fun validateChunkPlacement(
        isChunked: Boolean,
        offset: Long,
        existingBytes: Long,
        chunkLength: Long,
        declaredSize: Long
    ): Int {
        if (isChunked || offset < 0L || offset > existingBytes || chunkLength < 0L) return 409
        if (declaredSize >= 0L && offset + chunkLength > declaredSize) return 413
        return 200
    }
}
