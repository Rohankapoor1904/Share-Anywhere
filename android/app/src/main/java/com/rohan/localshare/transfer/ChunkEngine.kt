package com.rohan.localshare.transfer

import java.io.File
import java.io.RandomAccessFile
import java.util.concurrent.ConcurrentHashMap

/**
 * Handles chunked read and write operations for file streaming and resuming.
 * Complies with §11 & §12.3: chunk boundaries, last partial chunk, offset math.
 */
class ChunkEngine(private val baseDirectory: File) {

    private val fileLocks = ConcurrentHashMap<String, Any>()

    private fun lockFor(name: String): Any = fileLocks.computeIfAbsent(name) { Any() }

    init {
        if (!baseDirectory.exists()) {
            baseDirectory.mkdirs()
        }
    }

    /**
     * Compute the number of chunks for a given file size and chunk size.
     */
    fun computeChunkCount(totalBytes: Long, chunkSize: Int): Int {
        if (totalBytes <= 0 || chunkSize <= 0) return 0
        val count = (totalBytes - 1L) / chunkSize.toLong() + 1L
        return count.coerceAtMost(Int.MAX_VALUE.toLong()).toInt()
    }

    /**
     * Calculate offset for a given chunk index.
     */
    fun getChunkOffset(chunkIndex: Int, chunkSize: Int): Long {
        require(chunkIndex >= 0) { "chunkIndex must be non-negative" }
        require(chunkSize > 0) { "chunkSize must be positive" }
        return chunkIndex.toLong() * chunkSize.toLong()
    }

    /**
     * Calculate byte length of a chunk given file size and index.
     */
    fun getChunkLength(totalBytes: Long, chunkSize: Int, chunkIndex: Int): Int {
        val offset = getChunkOffset(chunkIndex, chunkSize)
        if (offset >= totalBytes) return 0
        val remaining = totalBytes - offset
        return if (remaining < chunkSize) remaining.toInt() else chunkSize
    }

    /**
     * Write chunk data to a target partial file at a specific offset.
     */
    fun writeChunk(fileName: String, offset: Long, data: ByteArray): Long {
        synchronized(lockFor(fileName)) {
            val targetFile = File(baseDirectory, "$fileName.localshare.part")
            RandomAccessFile(targetFile, "rw").use { raf ->
                raf.seek(offset)
                raf.write(data)
            }
            return targetFile.length()
        }
    }

    /**
     * Stream chunk data directly from an InputStream into the target partial file.
     * Prevents buffering huge byte arrays in memory.
     */
    fun writeChunkFromStream(fileName: String, offset: Long, input: java.io.InputStream, length: Long): Long {
        synchronized(lockFor(fileName)) {
            val targetFile = File(baseDirectory, "$fileName.localshare.part")
            RandomAccessFile(targetFile, "rw").use { raf ->
                raf.seek(offset)
                val buffer = ByteArray(256 * 1024)
                var remaining = length
                while (remaining > 0) {
                    val toRead = minOf(buffer.size.toLong(), remaining).toInt()
                    val read = input.read(buffer, 0, toRead)
                    if (read == -1) {
                        throw java.io.EOFException("Unexpected end of stream: $remaining bytes remaining")
                    }
                    raf.write(buffer, 0, read)
                    remaining -= read
                }
            }
            return targetFile.length()
        }
    }

    /**
     * Read a chunk from a local file.
     */
    fun readChunk(file: File, offset: Long, length: Int): ByteArray {
        require(file.exists() && file.isFile) { "File does not exist: ${file.absolutePath}" }
        val buffer = ByteArray(length)
        RandomAccessFile(file, "r").use { raf ->
            raf.seek(offset)
            var totalRead = 0
            while (totalRead < length) {
                val r = raf.read(buffer, totalRead, length - totalRead)
                if (r == -1) break
                totalRead += r
            }
            if (totalRead < length) {
                return buffer.copyOf(totalRead)
            }
        }
        return buffer
    }

    /**
     * Get the existing size of a partial file for resume operations.
     */
    fun getResumeOffset(fileName: String): Long {
        val partFile = File(baseDirectory, "$fileName.localshare.part")
        return if (partFile.exists() && partFile.isFile) partFile.length() else 0L
    }

    /**
     * Finalize partial file by renaming it to the target file name.
     * @param partName Name under which chunks were streamed (usually the fileId).
     * @param targetName Final on-disk file name (defaults to partName when omitted).
     */
    private fun sanitizeFileName(rawName: String): String {
        val base = File(rawName).name.trim().replace(Regex("[\\\\/:*?\"<>|\\u0000-\\u001F]"), "_")
        if (base.isEmpty() || base == "." || base == "..") return "received_file"
        return base
    }

    private fun uniqueTargetFile(cleanName: String): File {
        val initial = File(baseDirectory, cleanName)
        if (!initial.exists()) return initial
        val dot = cleanName.lastIndexOf('.')
        val stem = if (dot > 0) cleanName.substring(0, dot) else cleanName
        val ext = if (dot > 0) cleanName.substring(dot) else ""
        var counter = 2
        var candidate = File(baseDirectory, "$stem ($counter)$ext")
        while (candidate.exists()) {
            counter += 1
            candidate = File(baseDirectory, "$stem ($counter)$ext")
        }
        return candidate
    }

    fun commitFile(partName: String, targetName: String = partName): File {
        synchronized(lockFor(partName)) {
            val partFile = File(baseDirectory, "$partName.localshare.part")
            if (!partFile.exists()) {
                throw IllegalStateException("Cannot commit: partial file not found")
            }
            val cleanName = sanitizeFileName(targetName)
            val finalFile = uniqueTargetFile(cleanName)
            if (!partFile.renameTo(finalFile)) {
                throw IllegalStateException("Failed renaming partial file to ${finalFile.absolutePath}")
            }
            fileLocks.remove(partName)
            return finalFile
        }
    }
}

