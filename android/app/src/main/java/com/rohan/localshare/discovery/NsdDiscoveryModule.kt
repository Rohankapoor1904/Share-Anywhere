package com.rohan.localshare.discovery

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.rohan.localshare.service.TransferForegroundService
import org.json.JSONObject
import java.net.Inet4Address
import java.net.InetAddress
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * Native Android discovery combining:
 * 1. NsdManager mDNS/DNS-SD ('_localshare._tcp') with MulticastLock across both
 *    registration and discovery, registerServiceInfoCallback() on API 34+, serialized
 *    resolveService() queue on API < 34, and periodic restart every 110s.
 * 2. Multi-interface UDP multicast/broadcast beacon + direct unicast echo (UdpDiscoveryBeacon)
 *    across wlan0, p2p-wlan0-0, ap0, swlan0 to eliminate one-way discovery.
 */
class NsdDiscoveryModule(reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {

    private val nsdManager: NsdManager =
        reactContext.getSystemService(Context.NSD_SERVICE) as NsdManager

    @Volatile private var registrationListener: NsdManager.RegistrationListener? = null
    @Volatile private var discoveryListener: NsdManager.DiscoveryListener? = null
    @Volatile private var registeredServiceName: String? = null
    @Volatile private var multicastLock: WifiManager.MulticastLock? = null
    private val multicastLockRefs = AtomicInteger(0)
    private val multicastLockGuard = Any()

    @Volatile private var discoveryRequested = false
    @Volatile private var discoveryPaused = false
    @Volatile private var lastRegisteredPort: Int = 53318
    @Volatile private var lastSelfJson: String = ""
    @Volatile private var lastSelfDeviceId: String = ""

    private val resolveQueue = ConcurrentLinkedQueue<NsdServiceInfo>()
    private val queuedServiceNames: MutableSet<String> = ConcurrentHashMap.newKeySet<String>()
    private val serviceNameToDeviceId = ConcurrentHashMap<String, String>()
    private val activeInfoCallbacks = ConcurrentHashMap<String, Any>()
    private val isResolving = AtomicBoolean(false)
    private val discoveryGeneration = AtomicInteger(0)
    private val mainHandler = Handler(Looper.getMainLooper())
    private val callbackExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "LocalShare-NsdInfo").apply { isDaemon = true }
    }
    private val echoExecutor = Executors.newCachedThreadPool { r ->
        Thread(r, "LocalShare-UdpEcho").apply { isDaemon = true }
    }

    private val periodicRestartRunnable = Runnable {
        if (discoveryRequested && !discoveryPaused) {
            Log.i(TAG, "Periodic NSD discovery refresh (avoiding Android ~2min stall)")
            restartNsdDiscoveryInternal()
        }
    }

    private val udpBeacon = UdpDiscoveryBeacon { json, sourceIp, channel ->
        val deviceId = json.optString("deviceId", "")
        if (deviceId.isEmpty() || deviceId == lastSelfDeviceId) return@UdpDiscoveryBeacon
        val params = Arguments.createMap().apply {
            putString("deviceId", deviceId)
            putString("displayName", json.optString("displayName", "Device ($sourceIp)"))
            putString("address", sourceIp)
            putInt("port", json.optInt("port", 53318))
            putInt("securePort", json.optInt("securePort", 0))
            putString("fingerprint", json.optString("fingerprint", ""))
            putString("platform", json.optString("platform", "android"))
            putString("discoveryChannel", channel)
            putString("transportBand", json.optString("transportBand", ""))
        }
        sendEvent("PeerFound", params)
    }

    init {
        TransferForegroundService.onNetworkReconnectedCallback = {
            if (lastSelfJson.isNotEmpty() && !discoveryPaused) {
                udpBeacon.broadcastNow()
            }
        }
    }

    override fun getName(): String = "NsdDiscoveryModule"

    override fun invalidate() {
        TransferForegroundService.onNetworkReconnectedCallback = null
        discoveryRequested = false
        discoveryPaused = false
        udpBeacon.stop()
        unregisterExistingRegistration()
        stopExistingDiscovery()
        callbackExecutor.shutdownNow()
        echoExecutor.shutdownNow()
        releaseMulticastLockForce()
        super.invalidate()
    }

    private fun acquireMulticastLock() {
        synchronized(multicastLockGuard) {
            val refs = multicastLockRefs.incrementAndGet()
            try {
                if (multicastLock == null) {
                    val wifiManager = reactApplicationContext.applicationContext
                        .getSystemService(Context.WIFI_SERVICE) as? WifiManager
                    multicastLock = wifiManager?.createMulticastLock("LocalShareMulticastLock")?.apply {
                        setReferenceCounted(true)
                    }
                }
                multicastLock?.acquire()
                Log.d(TAG, "MulticastLock acquired (refs=$refs)")
            } catch (e: Exception) {
                Log.w(TAG, "MulticastLock acquisition failed: ${e.message}")
            }
        }
    }

    private fun releaseMulticastLock() {
        synchronized(multicastLockGuard) {
            val refs = multicastLockRefs.updateAndGet { cur -> if (cur > 0) cur - 1 else 0 }
            try {
                multicastLock?.let { lock ->
                    if (lock.isHeld) {
                        lock.release()
                    }
                }
                if (refs == 0) {
                    multicastLock = null
                }
            } catch (e: Exception) {
                Log.w(TAG, "MulticastLock release failed: ${e.message}")
            }
            Unit
        }
    }

    private fun releaseMulticastLockForce() {
        synchronized(multicastLockGuard) {
            multicastLockRefs.set(0)
            try {
                multicastLock?.let {
                    while (it.isHeld) {
                        it.release()
                    }
                }
            } catch (_: Exception) {
            }
            multicastLock = null
        }
    }

    @ReactMethod
    fun registerService(port: Int, txtRecords: ReadableMap, promise: Promise) {
        try {
            unregisterExistingRegistration()
            acquireMulticastLock()

            val deviceId = if (txtRecords.hasKey("deviceId")) txtRecords.getString("deviceId") ?: "Device" else "Device"
            val displayName = if (txtRecords.hasKey("displayName")) txtRecords.getString("displayName") ?: "Android Phone" else "Android Phone"
            val fingerprint = if (txtRecords.hasKey("fingerprint")) txtRecords.getString("fingerprint") ?: "" else ""
            val platform = if (txtRecords.hasKey("platform")) txtRecords.getString("platform") ?: "android" else "android"
            val securePortStr = if (txtRecords.hasKey("securePort")) txtRecords.getString("securePort") ?: "0" else "0"
            val securePort = securePortStr.toIntOrNull() ?: 0

            lastRegisteredPort = port
            lastSelfDeviceId = deviceId
            lastSelfJson = JSONObject().apply {
                put("deviceId", deviceId)
                put("displayName", displayName)
                put("fingerprint", fingerprint)
                put("platform", platform)
                put("port", port)
                put("securePort", securePort)
            }.toString()

            val serviceInfo = NsdServiceInfo().apply {
                serviceName = "LocalShare-$deviceId"
                serviceType = "_localshare._tcp"
                setPort(port)
                setAttribute("deviceId", deviceId)
                setAttribute("displayName", displayName)
                setAttribute("fingerprint", fingerprint)
                setAttribute("platform", platform)
                setAttribute("securePort", securePortStr)
                setAttribute("port", port.toString())
            }

            registrationListener = object : NsdManager.RegistrationListener {
                override fun onServiceRegistered(registeredInfo: NsdServiceInfo) {
                    registeredServiceName = registeredInfo.serviceName
                    // Keep UDP beacon advertising fresh metadata across all active IPv4 interfaces.
                    udpBeacon.updatePayload(lastSelfDeviceId, lastSelfJson)
                    if (discoveryRequested && !discoveryPaused) {
                        udpBeacon.start(lastSelfDeviceId, lastSelfJson)
                    }
                    promise.resolve(registeredInfo.serviceName)
                }

                override fun onRegistrationFailed(info: NsdServiceInfo, errorCode: Int) {
                    Log.w(TAG, "NSD registration failed with code: $errorCode")
                    releaseMulticastLock()
                    promise.reject("ERR_NSD_REG_FAILED", "NSD registration failed with code: $errorCode")
                }

                override fun onServiceUnregistered(arg0: NsdServiceInfo) {
                    registeredServiceName = null
                    releaseMulticastLock()
                }

                override fun onUnregistrationFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {
                    Log.w(TAG, "NSD unregistration failed with code: $errorCode")
                }
            }

            nsdManager.registerService(serviceInfo, NsdManager.PROTOCOL_DNS_SD, registrationListener)
        } catch (e: Exception) {
            releaseMulticastLock()
            promise.reject("ERR_NSD_REG_EXCEPTION", e.localizedMessage, e)
        }
    }

    @ReactMethod
    fun unregisterService(promise: Promise? = null) {
        try {
            unregisterExistingRegistration()
            promise?.resolve(true)
        } catch (e: Exception) {
            promise?.reject("ERR_NSD_UNREG_FAILED", e.localizedMessage, e)
        }
    }

    private fun unregisterExistingRegistration() {
        registrationListener?.let {
            try {
                nsdManager.unregisterService(it)
            } catch (e: Exception) {
                Log.w(TAG, "NSD unregister cleanup error: ${e.message}")
            }
            registrationListener = null
            registeredServiceName = null
            releaseMulticastLock()
        }
    }

    @ReactMethod
    fun startDiscovery(promise: Promise? = null) {
        discoveryRequested = true
        discoveryPaused = false
        // Start UDP multicast/broadcast immediately instead of waiting for NSD registration callback.
        if (lastSelfJson.isNotEmpty()) {
            udpBeacon.start(lastSelfDeviceId, lastSelfJson)
        }
        startNsdDiscoveryInternal(promise)
    }

    @ReactMethod
    fun pauseDiscovery(promise: Promise? = null) {
        discoveryPaused = true
        udpBeacon.pause()
        stopExistingDiscovery()
        Log.i(TAG, "NSD + UDP discovery paused for active transfer")
        promise?.resolve(true)
    }

    @ReactMethod
    fun resumeDiscovery(promise: Promise? = null) {
        if (!discoveryPaused) {
            promise?.resolve(true)
            return
        }
        discoveryPaused = false
        if (discoveryRequested) {
            startNsdDiscoveryInternal(null)
            if (lastSelfJson.isNotEmpty()) {
                udpBeacon.resume()
            }
            Log.i(TAG, "NSD + UDP discovery resumed after transfer")
        }
        promise?.resolve(true)
    }

    @ReactMethod
    fun sendUnicastEcho(targetIp: String, payloadJson: String, promise: Promise? = null) {
        echoExecutor.execute {
            val payload = if (payloadJson.isNotEmpty()) payloadJson else lastSelfJson
            val sent = if (payload.isNotEmpty()) {
                udpBeacon.sendUnicastEcho(targetIp, payload, UdpDiscoveryBeacon.DISCOVERY_PORT)
            } else {
                false
            }
            promise?.resolve(sent)
        }
    }

    @ReactMethod
    fun getActiveIpv4Addresses(promise: Promise) {
        try {
            val arr = Arguments.createArray()
            for (info in UdpDiscoveryBeacon.getActiveIpv4Interfaces()) {
                val map = Arguments.createMap().apply {
                    putString("interfaceName", info.name)
                    putString("address", info.address.hostAddress ?: "")
                    putString("broadcast", info.broadcast?.hostAddress ?: "")
                }
                arr.pushMap(map)
            }
            promise.resolve(arr)
        } catch (e: Exception) {
            promise.reject("ERR_IFACE_ENUM", e.localizedMessage, e)
        }
    }

    private fun restartNsdDiscoveryInternal() {
        stopExistingDiscovery()
        startNsdDiscoveryInternal(null)
    }

    private fun startNsdDiscoveryInternal(promise: Promise? = null) {
        try {
            stopExistingDiscovery()
            acquireMulticastLock()

            val generation = discoveryGeneration.get()
            discoveryListener = object : NsdManager.DiscoveryListener {
                override fun onDiscoveryStarted(regType: String) {
                    schedulePeriodicRestart()
                    promise?.resolve(true)
                }

                override fun onServiceFound(serviceInfo: NsdServiceInfo) {
                    if (!serviceInfo.serviceType.contains("_localshare._tcp")) return
                    if (serviceInfo.serviceName == registeredServiceName) return
                    if (discoveryGeneration.get() != generation) return

                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                        registerInfoCallbackApi34(serviceInfo, generation)
                    } else if (queuedServiceNames.add(serviceInfo.serviceName)) {
                        resolveQueue.offer(serviceInfo)
                        processNextResolve()
                    }
                }

                override fun onServiceLost(serviceInfo: NsdServiceInfo) {
                    queuedServiceNames.remove(serviceInfo.serviceName)
                    unregisterInfoCallbackApi34(serviceInfo.serviceName)
                    val resolvedId = serviceNameToDeviceId.remove(serviceInfo.serviceName)
                        ?: serviceInfo.serviceName.removePrefix("LocalShare-")
                    sendEvent("PeerLost", resolvedId)
                }

                override fun onDiscoveryStopped(serviceType: String) {
                    discoveryListener = null
                }

                override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) {
                    Log.w(TAG, "NSD startDiscovery failed: $errorCode")
                    promise?.reject("ERR_NSD_DISCOVERY_START_FAILED", "Code: $errorCode")
                    stopExistingDiscovery()
                }

                override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) {
                    discoveryListener = null
                }
            }

            nsdManager.discoverServices(
                "_localshare._tcp",
                NsdManager.PROTOCOL_DNS_SD,
                discoveryListener
            )
        } catch (e: Exception) {
            releaseMulticastLock()
            promise?.reject("ERR_NSD_DISCOVERY_EXCEPTION", e.localizedMessage, e)
        }
    }

    private fun schedulePeriodicRestart() {
        mainHandler.removeCallbacks(periodicRestartRunnable)
        mainHandler.postDelayed(periodicRestartRunnable, NSD_RESTART_INTERVAL_MS)
    }

    private fun registerInfoCallbackApi34(serviceInfo: NsdServiceInfo, generation: Int) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) return
        val name = serviceInfo.serviceName
        if (activeInfoCallbacks.containsKey(name)) return
        val cb = object : NsdManager.ServiceInfoCallback {
            override fun onServiceInfoCallbackRegistrationFailed(errorCode: Int) {
                activeInfoCallbacks.remove(name)
                Log.w(TAG, "ServiceInfoCallback registration failed for $name (code $errorCode)")
            }

            override fun onServiceUpdated(updatedInfo: NsdServiceInfo) {
                if (discoveryGeneration.get() != generation) return
                emitResolvedService(updatedInfo, "mdns")
            }

            override fun onServiceLost() {
                activeInfoCallbacks.remove(name)
                val resolvedId = serviceNameToDeviceId.remove(name) ?: name.removePrefix("LocalShare-")
                sendEvent("PeerLost", resolvedId)
            }

            override fun onServiceInfoCallbackUnregistered() {
                activeInfoCallbacks.remove(name)
            }
        }
        activeInfoCallbacks[name] = cb
        try {
            nsdManager.registerServiceInfoCallback(serviceInfo, callbackExecutor, cb)
        } catch (e: Exception) {
            activeInfoCallbacks.remove(name)
            Log.w(TAG, "registerServiceInfoCallback failed for $name: ${e.message}")
        }
    }

    private fun unregisterInfoCallbackApi34(serviceName: String) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) return
        val cb = activeInfoCallbacks.remove(serviceName) as? NsdManager.ServiceInfoCallback ?: return
        try {
            nsdManager.unregisterServiceInfoCallback(cb)
        } catch (_: Exception) {
        }
    }

    @ReactMethod
    fun stopDiscovery(promise: Promise? = null) {
        discoveryRequested = false
        discoveryPaused = false
        udpBeacon.stop()
        try {
            stopExistingDiscovery()
            promise?.resolve(true)
        } catch (e: Exception) {
            promise?.reject("ERR_NSD_STOP_DISCOVERY_FAILED", e.localizedMessage, e)
        }
    }

    private fun stopExistingDiscovery() {
        mainHandler.removeCallbacks(periodicRestartRunnable)
        discoveryListener?.let {
            try {
                nsdManager.stopServiceDiscovery(it)
            } catch (e: Exception) {
                Log.w(TAG, "NSD stopServiceDiscovery warning: ${e.message}")
            }
            discoveryListener = null
            releaseMulticastLock()
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            for (name in activeInfoCallbacks.keys.toList()) {
                unregisterInfoCallbackApi34(name)
            }
        }

        discoveryGeneration.incrementAndGet()
        mainHandler.removeCallbacksAndMessages(null)
        resolveQueue.clear()
        queuedServiceNames.clear()
        isResolving.set(false)
    }

    private fun pickRoutableAddress(resolvedInfo: NsdServiceInfo): String? {
        val candidates: List<InetAddress> = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            resolvedInfo.hostAddresses
        } else {
            @Suppress("DEPRECATION")
            listOfNotNull(resolvedInfo.host)
        }
        val usable = candidates.filter {
            !it.isLoopbackAddress && !it.isAnyLocalAddress && !it.isLinkLocalAddress
        }
        val preferred = usable.firstOrNull { it is Inet4Address } ?: usable.firstOrNull()
        return preferred?.hostAddress?.substringBefore('%')
    }

    private fun emitResolvedService(resolvedInfo: NsdServiceInfo, channel: String) {
        val hostAddress = pickRoutableAddress(resolvedInfo) ?: return
        val port = resolvedInfo.port
        val attrs = resolvedInfo.attributes
        val deviceId = attrs["deviceId"]?.let { String(it, Charsets.UTF_8) }
            ?: resolvedInfo.serviceName
        if (deviceId == lastSelfDeviceId) return
        val displayName = attrs["displayName"]?.let { String(it, Charsets.UTF_8) }
            ?: resolvedInfo.serviceName
        val fingerprint = attrs["fingerprint"]?.let { String(it, Charsets.UTF_8) } ?: ""
        val platform = attrs["platform"]?.let { String(it, Charsets.UTF_8) } ?: "android"
        val securePort = attrs["securePort"]?.let { String(it, Charsets.UTF_8).toIntOrNull() } ?: 0

        serviceNameToDeviceId[resolvedInfo.serviceName] = deviceId

        val params = Arguments.createMap().apply {
            putString("deviceId", deviceId)
            putString("displayName", displayName)
            putString("address", hostAddress)
            putInt("port", port)
            putInt("securePort", securePort)
            putString("fingerprint", fingerprint)
            putString("platform", platform)
            putString("discoveryChannel", channel)
        }
        sendEvent("PeerFound", params)
    }

    private fun processNextResolve() {
        val generation = discoveryGeneration.get()
        if (!isResolving.compareAndSet(false, true)) {
            return
        }

        val nextService = resolveQueue.poll()
        if (nextService == null) {
            isResolving.set(false)
            return
        }
        queuedServiceNames.remove(nextService.serviceName)

        val completed = AtomicBoolean(false)
        val finishResolve = {
            if (completed.compareAndSet(false, true)) {
                if (discoveryGeneration.get() == generation) {
                    isResolving.set(false)
                    processNextResolve()
                }
            }
        }
        val timeoutRunnable = Runnable { finishResolve() }
        mainHandler.postDelayed(timeoutRunnable, 5000L)

        try {
            @Suppress("DEPRECATION")
            nsdManager.resolveService(nextService, object : NsdManager.ResolveListener {
                override fun onResolveFailed(info: NsdServiceInfo, errorCode: Int) {
                    mainHandler.removeCallbacks(timeoutRunnable)
                    Log.w(TAG, "NSD resolve failed for ${info.serviceName} (code $errorCode)")
                    finishResolve()
                }

                override fun onServiceResolved(resolvedInfo: NsdServiceInfo) {
                    mainHandler.removeCallbacks(timeoutRunnable)
                    try {
                        if (discoveryGeneration.get() == generation) {
                            emitResolvedService(resolvedInfo, "mdns")
                        }
                    } finally {
                        finishResolve()
                    }
                }
            })
        } catch (e: Exception) {
            mainHandler.removeCallbacks(timeoutRunnable)
            finishResolve()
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

    companion object {
        private const val TAG = "LocalShareNsd"
        private const val NSD_RESTART_INTERVAL_MS = 110_000L
    }
}
