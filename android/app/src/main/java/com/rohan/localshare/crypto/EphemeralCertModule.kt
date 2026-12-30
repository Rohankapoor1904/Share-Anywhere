package com.rohan.localshare.crypto

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import java.net.ServerSocket
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.MessageDigest
import java.security.PrivateKey
import java.security.SecureRandom
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext

/**
 * Provides a persistent per-device RSA-2048 identity keypair backed by AndroidKeyStore
 * and computes its SHA-256 SPKI fingerprint. Keeping the key stable across restarts
 * prevents TrustMismatchError when paired peers reconnect after relaunching the app.
 * Note: exports an encoded public key (SPKI PEM), not a signed X.509 certificate.
 */
class EphemeralCertModule(reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {

    private var cachedKeyPair: KeyPair? = null
    private var cachedFingerprint: String? = null
    private var cachedCertPem: String? = null

    override fun getName(): String = "EphemeralCertModule"

    private fun loadOrCreateKeystorePair(): KeyPair {
        val ks = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
        if (ks.containsAlias(KEY_ALIAS)) {
            val priv = ks.getKey(KEY_ALIAS, null) as? PrivateKey
            val pub = ks.getCertificate(KEY_ALIAS)?.publicKey
            if (priv != null && pub != null) {
                return KeyPair(pub, priv)
            }
        }
        val kpg = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_RSA, KEYSTORE_PROVIDER)
        val spec = KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_VERIFY
        )
            .setKeySize(2048)
            .setDigests(KeyProperties.DIGEST_SHA256)
            .setSignaturePaddings(KeyProperties.SIGNATURE_PADDING_RSA_PKCS1)
            .build()
        kpg.initialize(spec)
        return kpg.generateKeyPair()
    }

    @Synchronized
    private fun ensureSessionCertificate(): Pair<String, String> {
        val existingFp = cachedFingerprint
        val existingPem = cachedCertPem
        if (existingFp != null && existingPem != null) {
            return Pair(existingFp, existingPem)
        }

        val keyPair = try {
            loadOrCreateKeystorePair()
        } catch (_: Exception) {
            val kpg = KeyPairGenerator.getInstance("RSA")
            kpg.initialize(2048)
            kpg.generateKeyPair()
        }
        cachedKeyPair = keyPair

        // Compute fingerprint from public key DER
        val pubKeyBytes = keyPair.public.encoded
        val md = MessageDigest.getInstance("SHA-256")
        val digest = md.digest(pubKeyBytes)
        val hexString = digest.joinToString(":") { String.format("%02X", it) }
        val fingerprint = "SHA256:$hexString"

        val certPem = "-----BEGIN PUBLIC KEY-----\n" +
                android.util.Base64.encodeToString(pubKeyBytes, android.util.Base64.DEFAULT).trim() +
                "\n-----END PUBLIC KEY-----"

        cachedFingerprint = fingerprint
        cachedCertPem = certPem

        return Pair(fingerprint, certPem)
    }

    /**
     * TLS server socket backed by the AndroidKeyStore identity. Returns null when the
     * identity is not present in the keystore (e.g. software fallback), so callers can
     * fall back to plain HTTP instead of failing to start.
     */
    fun createServerSocket(port: Int): ServerSocket? {
        return try {
            val ks = KeyStore.getInstance(KEYSTORE_PROVIDER).apply { load(null) }
            if (!ks.containsAlias(KEY_ALIAS)) {
                loadOrCreateKeystorePair()
            }
            if (!ks.containsAlias(KEY_ALIAS)) return null
            val kmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm())
            kmf.init(ks, null)
            val sslContext = SSLContext.getInstance("TLS")
            sslContext.init(kmf.keyManagers, null, SecureRandom())
            sslContext.serverSocketFactory.createServerSocket(port)
        } catch (_: Exception) {
            null
        }
    }

    @ReactMethod
    fun getCertificate(promise: Promise) {
        try {
            val (fingerprint, certPem) = ensureSessionCertificate()
            val result = Arguments.createMap()
            result.putString("fingerprint", fingerprint)
            result.putString("certPem", certPem)
            promise.resolve(result)
        } catch (e: Exception) {
            promise.reject("ERR_CERT_GEN_FAILED", e.localizedMessage, e)
        }
    }

    fun getFingerprint(): String {
        return ensureSessionCertificate().first
    }

    fun getKeyPair(): KeyPair? {
        ensureSessionCertificate()
        return cachedKeyPair
    }

    companion object {
        private const val KEYSTORE_PROVIDER = "AndroidKeyStore"
        private const val KEY_ALIAS = "localshare_identity_key"
    }
}

