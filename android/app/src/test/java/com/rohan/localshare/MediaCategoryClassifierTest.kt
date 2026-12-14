package com.rohan.localshare

import com.rohan.localshare.transfer.MediaCategoryClassifier
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MediaCategoryClassifierTest {

    @Test
    fun testNormalizeTypeAliases() {
        assertEquals("images", MediaCategoryClassifier.normalizeType("photos"))
        assertEquals("images", MediaCategoryClassifier.normalizeType("IMAGES"))
        assertEquals("documents", MediaCategoryClassifier.normalizeType("docs"))
        assertEquals("whatsapp", MediaCategoryClassifier.normalizeType(" whatsapp "))
    }

    @Test
    fun testDistinctExtensionsPerCategory() {
        val images = MediaCategoryClassifier.extensionsFor("images")
        val videos = MediaCategoryClassifier.extensionsFor("videos")
        val docs = MediaCategoryClassifier.extensionsFor("documents")
        val archives = MediaCategoryClassifier.extensionsFor("archives")
        val apks = MediaCategoryClassifier.extensionsFor("apks")

        assertNotNull(images)
        assertNotNull(videos)
        assertNotNull(docs)
        assertNotNull(archives)
        assertNotNull(apks)

        assertTrue(images!!.contains("jpg"))
        assertFalse(images.contains("mp4"))
        assertTrue(videos!!.contains("mp4"))
        assertTrue(docs!!.contains("pdf"))
        assertTrue(archives!!.contains("zip"))
        assertTrue(apks!!.contains("apk"))
        assertNull(MediaCategoryClassifier.extensionsFor("whatsapp"))
    }

    @Test
    fun testShouldSkipDirectoryPreservesAndroidMedia() {
        assertTrue(MediaCategoryClassifier.shouldSkipDirectory(".thumbnails", "/storage/emulated/0/DCIM/.thumbnails"))
        assertTrue(MediaCategoryClassifier.shouldSkipDirectory("data", "/storage/emulated/0/Android/data"))
        assertTrue(MediaCategoryClassifier.shouldSkipDirectory("obb", "/storage/emulated/0/Android/obb"))
        assertFalse(MediaCategoryClassifier.shouldSkipDirectory("media", "/storage/emulated/0/Android/media"))
        assertFalse(MediaCategoryClassifier.shouldSkipDirectory("WhatsApp", "/storage/emulated/0/Android/media/com.whatsapp/WhatsApp"))
    }

    @Test
    fun testWhatsAppAndBluetoothPathMatching() {
        assertTrue(MediaCategoryClassifier.isWhatsAppPath("/storage/emulated/0/Android/media/com.whatsapp/WhatsApp/Media/WhatsApp Images/IMG-1.jpg"))
        assertTrue(MediaCategoryClassifier.isWhatsAppPath("/storage/emulated/0/WhatsApp Business/Media/WhatsApp Documents/doc.pdf"))
        assertFalse(MediaCategoryClassifier.isWhatsAppPath("/storage/emulated/0/DCIM/Camera/IMG_1.jpg"))

        assertTrue(MediaCategoryClassifier.isBluetoothPath("/storage/emulated/0/Download/Bluetooth/file.apk"))
        assertTrue(MediaCategoryClassifier.isBluetoothPath("/storage/emulated/0/Bluetooth/song.mp3"))
        assertFalse(MediaCategoryClassifier.isBluetoothPath("/storage/emulated/0/Download/song.mp3"))
    }

    @Test
    fun testIsUnderDirectory() {
        assertTrue(MediaCategoryClassifier.isUnderDirectory("/storage/emulated/0/Download/sub/a.zip", "/storage/emulated/0/Download"))
        assertFalse(MediaCategoryClassifier.isUnderDirectory("/storage/emulated/0/Downloads2/a.zip", "/storage/emulated/0/Download"))
    }
}
