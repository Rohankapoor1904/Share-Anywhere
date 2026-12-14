package com.rohan.localshare.transfer

import java.io.File

/**
 * Pure classification and path-matching rules for phone media and file categories.
 * Shared by [TransferServerModule] and JVM unit tests.
 */
object MediaCategoryClassifier {

    val IMAGE_EXTS: Set<String> = setOf(
        "jpg", "jpeg", "png", "gif", "webp", "bmp", "heic", "heif", "dng", "avif"
    )
    val VIDEO_EXTS: Set<String> = setOf(
        "mp4", "mkv", "webm", "mov", "avi", "3gp", "m4v", "ts"
    )
    val AUDIO_EXTS: Set<String> = setOf(
        "mp3", "wav", "ogg", "m4a", "flac", "aac", "opus", "amr", "wma"
    )
    val DOCUMENT_EXTS: Set<String> = setOf(
        "pdf", "txt", "md", "doc", "docx", "xls", "xlsx", "ppt", "pptx",
        "csv", "json", "rtf", "odt", "ods", "odp", "epub", "xml"
    )
    val ARCHIVE_EXTS: Set<String> = setOf(
        "zip", "rar", "7z", "tar", "gz", "bz2", "xz", "iso"
    )
    val APK_EXTS: Set<String> = setOf(
        "apk", "xapk", "apkm", "apks"
    )

    fun normalizeType(type: String): String {
        return when (type.trim().lowercase()) {
            "photos", "images" -> "images"
            "docs", "documents" -> "documents"
            else -> type.trim().lowercase()
        }
    }

    fun extensionsFor(type: String): Set<String>? {
        return when (normalizeType(type)) {
            "images" -> IMAGE_EXTS
            "videos" -> VIDEO_EXTS
            "audio" -> AUDIO_EXTS
            "documents" -> DOCUMENT_EXTS
            "archives" -> ARCHIVE_EXTS
            "apks" -> APK_EXTS
            else -> null
        }
    }

    /**
     * Skip hidden dot-folders (`.thumbnails`, `.Statuses`, `.trash`) and Android app-private
     * data/obb caches, while still traversing `Android/media` (WhatsApp, Telegram, etc.).
     */
    fun shouldSkipDirectory(dirName: String, normalizedPath: String): Boolean {
        if (dirName.startsWith(".")) return true
        val lower = normalizedPath.replace('\\', '/').lowercase()
        return lower.endsWith("/android/data") ||
            lower.endsWith("/android/obb") ||
            lower.contains("/android/data/") ||
            lower.contains("/android/obb/")
    }

    fun isWhatsAppPath(filePath: String): Boolean {
        val lower = filePath.replace('\\', '/').lowercase()
        return lower.contains("/whatsapp/media/") ||
            lower.endsWith("/whatsapp/media") ||
            lower.contains("/whatsapp business/media/") ||
            lower.endsWith("/whatsapp business/media")
    }

    fun isBluetoothPath(filePath: String): Boolean {
        val lower = filePath.replace('\\', '/').lowercase()
        return lower.contains("/bluetooth/")
    }

    fun isUnderDirectory(filePath: String, directoryPath: String?): Boolean {
        if (directoryPath.isNullOrEmpty()) return false
        val normFile = filePath.replace('\\', '/').lowercase()
        val normDir = directoryPath.replace('\\', '/').trimEnd('/').lowercase()
        return normFile.startsWith("$normDir/")
    }

    fun hasNomediaMarker(dir: File): Boolean {
        return File(dir, ".nomedia").exists()
    }
}
