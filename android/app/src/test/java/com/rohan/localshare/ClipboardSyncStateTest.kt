package com.rohan.localshare

import com.rohan.localshare.storage.ClipboardSyncState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class ClipboardSyncStateTest {

    @Before
    fun setUp() {
        ClipboardSyncState.resetForTest()
    }

    @Test
    fun outgoingDedupBlocksEchoWithinWindowAndAllowsDifferentText() {
        val t0 = 1_000_000L
        assertTrue(ClipboardSyncState.shouldSyncOutgoing("hello world", t0))
        assertFalse(ClipboardSyncState.shouldSyncOutgoing("hello world", t0 + 1_000L))
        assertTrue(ClipboardSyncState.shouldSyncOutgoing("different text", t0 + 1_500L))
        assertTrue(ClipboardSyncState.shouldSyncOutgoing("hello world", t0 + 12_000L))
    }

    @Test
    fun incomingThenOutgoingSuppressesEchoLoop() {
        val t0 = 2_000_000L
        assertTrue(ClipboardSyncState.shouldApplyIncoming("copied-from-pc", t0))
        // Phone receives clip and writes it to Android ClipboardManager; listener must NOT bounce it back.
        assertFalse(ClipboardSyncState.shouldSyncOutgoing("copied-from-pc", t0 + 500L))
        // Empty text is never synced outbound.
        assertFalse(ClipboardSyncState.shouldSyncOutgoing("", t0 + 600L))
    }

    @Test
    fun sensitiveClipFlagBlocksPasswords() {
        assertTrue(ClipboardSyncState.isSensitiveExtrasFlag(true))
        assertFalse(ClipboardSyncState.isSensitiveExtrasFlag(false))
    }

    @Test
    fun sha256HexIsDeterministicAnd64Chars() {
        val h1 = ClipboardSyncState.sha256Hex("LocalShare")
        val h2 = ClipboardSyncState.sha256Hex("LocalShare")
        assertEquals(64, h1.length)
        assertEquals(h1, h2)
    }
}
