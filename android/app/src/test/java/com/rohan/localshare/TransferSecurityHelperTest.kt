package com.rohan.localshare

import com.rohan.localshare.transfer.TransferSecurityHelper
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

class TransferSecurityHelperTest {

    @Test
    fun testPathConfinementAllowsChildAndBlocksTraversal() {
        val root = Files.createTempDirectory("root_confine").toFile()
        val child = File(root, "DCIM/Camera/img.jpg")
        child.parentFile?.mkdirs()
        child.writeText("jpg")

        val resolved = TransferSecurityHelper.resolveConfinedPath(root, child.absolutePath)
        assertEquals(child.canonicalFile, resolved)

        val outside = File(root.parentFile, "secret.txt")
        var blocked = false
        try {
            TransferSecurityHelper.resolveConfinedPath(root, File(root, "../secret.txt").absolutePath)
        } catch (_: SecurityException) {
            blocked = true
        }
        assertTrue("Traversal outside root must throw SecurityException", blocked)
        assertFalse(TransferSecurityHelper.isRootItself(root, child))
        assertTrue(TransferSecurityHelper.isRootItself(root, TransferSecurityHelper.resolveConfinedPath(root, "")))
        outside.delete()
        root.deleteRecursively()
    }

    @Test
    fun testChunkPlacementValidation() {
        assertEquals(200, TransferSecurityHelper.validateChunkPlacement(false, 0L, 0L, 512L, 1024L))
        assertEquals(409, TransferSecurityHelper.validateChunkPlacement(true, 0L, 0L, 512L, 1024L))
        assertEquals(409, TransferSecurityHelper.validateChunkPlacement(false, -1L, 0L, 512L, 1024L))
        assertEquals(409, TransferSecurityHelper.validateChunkPlacement(false, 200L, 100L, 512L, 1024L))
        assertEquals(413, TransferSecurityHelper.validateChunkPlacement(false, 512L, 512L, 600L, 1024L))
    }

    @Test
    fun testTokenExtractionAndConstantTimeHash() {
        val tok = "abc123token"
        val hash = TransferSecurityHelper.sha256Hex(tok)
        assertEquals(64, hash.length)
        assertTrue(TransferSecurityHelper.constantTimeEquals(hash, TransferSecurityHelper.sha256Hex(tok)))
        assertFalse(TransferSecurityHelper.constantTimeEquals(hash, TransferSecurityHelper.sha256Hex("other")))

        assertEquals("hdr", TransferSecurityHelper.extractToken(mapOf("x-localshare-token" to "hdr"), "qry"))
        assertEquals("brr", TransferSecurityHelper.extractToken(mapOf("authorization" to "Bearer brr"), "qry"))
        assertEquals("qry", TransferSecurityHelper.extractToken(emptyMap(), "qry"))
        assertTrue(TransferSecurityHelper.isTokenProtectedRoute("/v1/fs/list"))
        assertTrue(TransferSecurityHelper.isTokenProtectedRoute("/v1/clipboard"))
        assertFalse(TransferSecurityHelper.isTokenProtectedRoute("/v1/info"))
    }
}
