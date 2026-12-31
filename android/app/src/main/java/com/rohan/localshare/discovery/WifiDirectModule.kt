package com.rohan.localshare.discovery

import android.annotation.SuppressLint
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.wifi.WifiNetworkSpecifier
import android.net.wifi.p2p.WifiP2pConfig
import android.net.wifi.p2p.WifiP2pGroup
import android.net.wifi.p2p.WifiP2pInfo
import android.net.wifi.p2p.WifiP2pManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.rohan.localshare.bootstrap.LocalHotspot
import com.rohan.localshare.transfer.LocalNetworkBinder
import java.security.SecureRandom
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Direct Wi-Fi P2P (5GHz) & WifiNetworkSpecifier binding module.
 * - Cleans stale/persistent P2P groups before discovery or group creation.
 * - Prefers GROUP_OPERATING_BAND_5GHZ on Android 10+ (API 29+) with automatic fallback.
 * - Periodically refreshes idle peer discovery (~90s) and stops immediately during transfers.
 * - Acquires explicit Network handle via WifiNetworkSpecifier and registers it in LocalNetworkBinder
 *   so sockets call network.bindSocket(socket) and never get hijacked onto mobile data.
 */
class WifiDirectModule(reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {

    private val appContext = reactContext.applicationContext
    private val mainHandler = Handler(Looper.getMainLooper())
    private val p2pManager: WifiP2pManager? =
        appContext.getSystemService(Context.WIFI_P2P_SERVICE) as? WifiP2pManager
    private var p2pChannel: WifiP2pManager.Channel? = null
    private var receiverRegistered = false
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    private val localHotspot = LocalHotspot(appContext)
    @Volatile private var activeHotspotMode = false

    @Volatile private var discoveryRequested = false
    @Volatile private var discoveryPaused = false
    @Volatile private var activeGroupBand: String = ""
    @Volatile private var activeGroupFrequency: Int = -1
    @Volatile private var activeGroupInterface: String = ""
    @Volatile private var activeGroupOwnerIp: String = ""

    private val periodicDiscoverRunnable = Runnable {
        if (discoveryRequested && !discoveryPaused) {
            Log.i(TAG, "Refreshing idle Wi-Fi Direct peer discovery")
            discoverPeersInternal(null)
        }
    }

    private val p2pReceiver = object : BroadcastReceiver() {
        @SuppressLint("MissingPermission")
        override fun onReceive(context: Context, intent: Intent) {
            when (intent.action) {
                WifiP2pManager.WIFI_P2P_CONNECTION_CHANGED_ACTION -> {
                    val manager = p2pManager ?: return
                    val channel = ensureChannel() ?: return
                    manager.requestConnectionInfo(channel) { info ->
                        onConnectionInfoUpdated(info)
                    }
                    manager.requestGroupInfo(channel) { group ->
                        onGroupInfoUpdated(group)
                    }
                }
                WifiP2pManager.WIFI_P2P_PEERS_CHANGED_ACTION -> {
                    val manager = p2pManager ?: return
                    val channel = ensureChannel() ?: return
                    manager.requestPeers(channel) { peerList ->
                        val arr = Arguments.createArray()
                        for (device in peerList.deviceList) {
                            arr.pushMap(Arguments.createMap().apply {
                                putString("deviceName", device.deviceName ?: "Wi-Fi Direct Peer")
                                putString("deviceAddress", device.deviceAddress ?: "")
                                putInt("status", device.status)
                            })
                        }
                        sendEvent("WifiDirectPeersChanged", arr)
                    }
                }
            }
        }
    }

    init {
        LocalNetworkBinder.init(appContext)
        registerReceiverIfNeeded()
    }

    override fun getName(): String = "WifiDirectModule"

    private fun hasWifiDiscoveryPermission(): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            appContext.checkSelfPermission(android.Manifest.permission.NEARBY_WIFI_DEVICES) ==
                PackageManager.PERMISSION_GRANTED
        } else {
            appContext.checkSelfPermission(android.Manifest.permission.ACCESS_FINE_LOCATION) ==
                PackageManager.PERMISSION_GRANTED
        }
    }

    private fun ensureChannel(): WifiP2pManager.Channel? {
        val manager = p2pManager ?: return null
        val existing = p2pChannel
        if (existing != null) return existing
        return try {
            manager.initialize(appContext, Looper.getMainLooper()) {
                p2pChannel = null
                Log.w(TAG, "Wi-Fi Direct channel disconnected")
            }.also { p2pChannel = it }
        } catch (e: Exception) {
            Log.w(TAG, "Wi-Fi Direct initialize failed: ${e.message}")
            null
        }
    }

    private fun registerReceiverIfNeeded() {
        if (receiverRegistered) return
        try {
            val filter = IntentFilter().apply {
                addAction(WifiP2pManager.WIFI_P2P_STATE_CHANGED_ACTION)
                addAction(WifiP2pManager.WIFI_P2P_PEERS_CHANGED_ACTION)
                addAction(WifiP2pManager.WIFI_P2P_CONNECTION_CHANGED_ACTION)
                addAction(WifiP2pManager.WIFI_P2P_THIS_DEVICE_CHANGED_ACTION)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                appContext.registerReceiver(p2pReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
            } else {
                appContext.registerReceiver(p2pReceiver, filter)
            }
            receiverRegistered = true
        } catch (e: Exception) {
            Log.w(TAG, "Failed registering Wi-Fi P2P receiver: ${e.message}")
        }
    }

    private fun onConnectionInfoUpdated(info: WifiP2pInfo?) {
        if (info == null || !info.groupFormed) {
            activeGroupOwnerIp = ""
            return
        }
        val goIp = info.groupOwnerAddress?.hostAddress?.substringBefore('%') ?: ""
        activeGroupOwnerIp = goIp
        Log.i(TAG, "Wi-Fi Direct group formed: isOwner=${info.isGroupOwner} goIp=$goIp")
        sendEvent("WifiDirectGroupFormed", Arguments.createMap().apply {
            putBoolean("groupFormed", true)
            putBoolean("isGroupOwner", info.isGroupOwner)
            putString("groupOwnerIp", goIp)
            putString("band", activeGroupBand)
            putInt("frequencyMhz", activeGroupFrequency)
            putString("interfaceName", activeGroupInterface)
        })
    }

    private fun onGroupInfoUpdated(group: WifiP2pGroup?) {
        if (group == null) {
            activeGroupBand = ""
            activeGroupFrequency = -1
            activeGroupInterface = ""
            return
        }
        activeGroupInterface = group.`interface` ?: ""
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            activeGroupFrequency = group.frequency
            activeGroupBand = LocalNetworkBinder.frequencyToBand(group.frequency)
        }
        if (activeGroupInterface.isNotEmpty()) {
            LocalNetworkBinder.setTransportMetadata("Wi-Fi Direct", activeGroupBand)
        }
        Log.i(TAG, "Wi-Fi Direct group info: iface=$activeGroupInterface freq=${activeGroupFrequency}MHz band=$activeGroupBand")
    }

    @SuppressLint("MissingPermission")
    @ReactMethod
    fun startGroup5Ghz(promise: Promise) {
        if (!hasWifiDiscoveryPermission()) {
            promise.reject("ERR_P2P_PERMISSION", "NEARBY_WIFI_DEVICES (or Location) permission required for Wi-Fi Direct")
            return
        }
        val manager = p2pManager
        val channel = ensureChannel()
        if (manager == null || channel == null) {
            promise.reject("ERR_P2P_UNAVAILABLE", "Wi-Fi Direct is not available on this device")
            return
        }

        // Remove stale/persistent group first so OEM firmware doesn't stick on 2.4GHz or a broken state.
        removeStaleGroup(manager, channel) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val randomToken = generateSafeToken(4)
                val passphrase = generateSafeToken(10)
                val networkName = "DIRECT-LS-$randomToken"
                val config5g = WifiP2pConfig.Builder()
                    .setNetworkName(networkName)
                    .setPassphrase(passphrase)
                    .setGroupOperatingBand(WifiP2pConfig.GROUP_OWNER_BAND_5GHZ)
                    .build()

                try {
                    manager.createGroup(channel, config5g, object : WifiP2pManager.ActionListener {
                        override fun onSuccess() {
                            activeGroupBand = "5GHz"
                            LocalNetworkBinder.setTransportMetadata("Wi-Fi Direct", "5GHz")
                            Log.i(TAG, "Wi-Fi Direct 5GHz group created: $networkName")
                            resolveCreatedGroup(manager, channel, networkName, passphrase, "5GHz", promise)
                        }

                        override fun onFailure(reason: Int) {
                            Log.w(TAG, "5GHz P2P createGroup failed (reason=$reason), falling back to AUTO band")
                            val configAuto = WifiP2pConfig.Builder()
                                .setNetworkName(networkName)
                                .setPassphrase(passphrase)
                                .setGroupOperatingBand(WifiP2pConfig.GROUP_OWNER_BAND_AUTO)
                                .build()
                            manager.createGroup(channel, configAuto, object : WifiP2pManager.ActionListener {
                                override fun onSuccess() {
                                    activeGroupBand = "Auto"
                                    LocalNetworkBinder.setTransportMetadata("Wi-Fi Direct", "Auto")
                                    resolveCreatedGroup(manager, channel, networkName, passphrase, "Auto", promise)
                                }

                                override fun onFailure(fallbackReason: Int) {
                                    promise.reject("ERR_P2P_CREATE_FAILED", "createGroup failed: 5GHz=$reason auto=$fallbackReason")
                                }
                            })
                        }
                    })
                } catch (e: SecurityException) {
                    promise.reject("ERR_P2P_PERMISSION", e.localizedMessage, e)
                }
            } else {
                try {
                    manager.createGroup(channel, object : WifiP2pManager.ActionListener {
                        override fun onSuccess() {
                            activeGroupBand = "Auto"
                            LocalNetworkBinder.setTransportMetadata("Wi-Fi Direct", "Auto")
                            resolveCreatedGroup(manager, channel, "", "", "Auto", promise)
                        }

                        override fun onFailure(reason: Int) {
                            promise.reject("ERR_P2P_CREATE_FAILED", "Legacy createGroup failed: reason=$reason")
                        }
                    })
                } catch (e: SecurityException) {
                    promise.reject("ERR_P2P_PERMISSION", e.localizedMessage, e)
                }
            }
        }
    }

    @SuppressLint("MissingPermission")
    private fun resolveCreatedGroup(
        manager: WifiP2pManager,
        channel: WifiP2pManager.Channel,
        networkName: String,
        passphrase: String,
        requestedBand: String,
        promise: Promise
    ) {
        val startMs = System.currentTimeMillis()
        var settled = false
        val pollRunnable = object : Runnable {
            override fun run() {
                if (settled) return
                val elapsed = System.currentTimeMillis() - startMs
                try {
                    manager.requestGroupInfo(channel) { group ->
                        if (settled) return@requestGroupInfo
                        val readyName = group?.networkName.orEmpty().ifEmpty { networkName }
                        val readyPass = group?.passphrase.orEmpty().ifEmpty { passphrase }
                        val groupReady = group != null && readyName.isNotEmpty() && readyPass.isNotEmpty()
                        if (!groupReady && elapsed < GROUP_READY_TIMEOUT_MS) {
                            mainHandler.postDelayed(this, GROUP_POLL_INTERVAL_MS)
                            return@requestGroupInfo
                        }
                        settled = true
                        val actualBand = if (group != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && group.frequency > 0) {
                            LocalNetworkBinder.frequencyToBand(group.frequency).ifEmpty { requestedBand }
                        } else requestedBand
                        val freq = if (group != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) group.frequency else -1
                        val iface = group?.`interface` ?: ""
                        activeGroupBand = actualBand
                        activeGroupFrequency = freq
                        activeGroupInterface = iface
                        LocalNetworkBinder.setTransportMetadata("Wi-Fi Direct", actualBand)
                        manager.requestConnectionInfo(channel) { info ->
                            val ip = info?.groupOwnerAddress?.hostAddress?.substringBefore('%').orEmpty()
                            if (ip.isNotEmpty()) activeGroupOwnerIp = ip
                            Log.i(TAG, "Resolved P2P group in ${System.currentTimeMillis() - startMs}ms: name=$readyName iface=$iface band=$actualBand goIp=${activeGroupOwnerIp.ifEmpty { "192.168.49.1" }}")
                            promise.resolve(Arguments.createMap().apply {
                                putString("networkName", readyName)
                                putString("passphrase", readyPass)
                                putString("interfaceName", iface)
                                putString("band", actualBand)
                                putInt("frequencyMhz", freq)
                                putString("groupOwnerIp", activeGroupOwnerIp.ifEmpty { "192.168.49.1" })
                            })
                        }
                    }
                } catch (e: Exception) {
                    if (settled) return
                    settled = true
                    promise.resolve(Arguments.createMap().apply {
                        putString("networkName", networkName)
                        putString("passphrase", passphrase)
                        putString("band", requestedBand)
                        putString("groupOwnerIp", activeGroupOwnerIp.ifEmpty { "192.168.49.1" })
                    })
                }
            }
        }
        mainHandler.postDelayed(pollRunnable, 250L)
    }

    @SuppressLint("MissingPermission")
    private fun removeStaleGroup(
        manager: WifiP2pManager,
        channel: WifiP2pManager.Channel,
        onComplete: () -> Unit
    ) {
        try {
            manager.requestGroupInfo(channel) { group ->
                if (group != null) {
                    manager.removeGroup(channel, object : WifiP2pManager.ActionListener {
                        override fun onSuccess() {
                            Log.i(TAG, "Removed stale Wi-Fi Direct group")
                            onComplete()
                        }

                        override fun onFailure(reason: Int) {
                            Log.w(TAG, "removeGroup warning (reason=$reason)")
                            onComplete()
                        }
                    })
                } else {
                    onComplete()
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "Stale group check skipped: ${e.message}")
            onComplete()
        }
    }

    @SuppressLint("MissingPermission")
    @ReactMethod
    fun startPeerDiscovery(promise: Promise? = null) {
        if (!hasWifiDiscoveryPermission()) {
            promise?.reject("ERR_P2P_PERMISSION", "NEARBY_WIFI_DEVICES (or Location) permission required")
            return
        }
        discoveryRequested = true
        discoveryPaused = false
        val manager = p2pManager
        val channel = ensureChannel()
        if (manager == null || channel == null) {
            promise?.reject("ERR_P2P_UNAVAILABLE", "Wi-Fi Direct unavailable")
            return
        }
        removeStaleGroup(manager, channel) {
            discoverPeersInternal(promise)
        }
    }

    @SuppressLint("MissingPermission")
    private fun discoverPeersInternal(promise: Promise?) {
        val manager = p2pManager ?: return
        val channel = ensureChannel() ?: return
        try {
            manager.discoverPeers(channel, object : WifiP2pManager.ActionListener {
                override fun onSuccess() {
                    mainHandler.removeCallbacks(periodicDiscoverRunnable)
                    mainHandler.postDelayed(periodicDiscoverRunnable, P2P_DISCOVER_REFRESH_MS)
                    promise?.resolve(true)
                }

                override fun onFailure(reason: Int) {
                    Log.w(TAG, "Wi-Fi Direct discoverPeers failed (reason=$reason)")
                    promise?.reject("ERR_P2P_DISCOVER_FAILED", "reason=$reason")
                }
            })
        } catch (e: SecurityException) {
            promise?.reject("ERR_P2P_PERMISSION", e.localizedMessage, e)
        }
    }

    @SuppressLint("MissingPermission")
    @ReactMethod
    fun pausePeerDiscovery(promise: Promise? = null) {
        discoveryPaused = true
        mainHandler.removeCallbacks(periodicDiscoverRunnable)
        val manager = p2pManager
        val channel = p2pChannel
        if (manager != null && channel != null) {
            try {
                manager.stopPeerDiscovery(channel, object : WifiP2pManager.ActionListener {
                    override fun onSuccess() {
                        Log.i(TAG, "Wi-Fi Direct peer discovery paused for transfer")
                        promise?.resolve(true)
                    }

                    override fun onFailure(reason: Int) {
                        Log.w(TAG, "stopPeerDiscovery failed (reason=$reason)")
                        promise?.resolve(false)
                    }
                })
                return
            } catch (e: Exception) {
                Log.w(TAG, "stopPeerDiscovery exception: ${e.message}")
            }
        }
        promise?.resolve(true)
    }

    @ReactMethod
    fun resumePeerDiscovery(promise: Promise? = null) {
        if (!discoveryPaused) {
            promise?.resolve(true)
            return
        }
        discoveryPaused = false
        if (discoveryRequested) {
            discoverPeersInternal(promise)
        } else {
            promise?.resolve(true)
        }
    }

    /**
     * Start a fast offline 5GHz Wi-Fi transport for phone-to-phone transfers:
     * tries LocalOnlyHotspot first (standard WPA2 SoftAP, most reliable & usually 5GHz
     * on Android 10-17 with no DIRECT-xx- quirks), then falls back to WifiP2pManager 5GHz group.
     */
    @ReactMethod
    fun startFastHotspotOrDirect(promise: Promise) {
        if (localHotspot.isSupported()) {
            localHotspot.start(
                onReady = { creds ->
                    activeHotspotMode = true
                    activeGroupBand = creds.band
                    activeGroupOwnerIp = creds.ip
                    activeGroupInterface = "local-hotspot"
                    LocalNetworkBinder.setTransportMetadata("Wi-Fi Hotspot", creds.band)
                    Log.i(TAG, "Fast LocalOnlyHotspot ready: ssid=${creds.ssid} ip=${creds.ip} band=${creds.band}")
                    promise.resolve(Arguments.createMap().apply {
                        putString("networkName", creds.ssid)
                        putString("passphrase", creds.password)
                        putString("interfaceName", "local-hotspot")
                        putString("band", creds.band)
                        putString("transportLabel", "Wi-Fi Hotspot")
                        putInt("frequencyMhz", -1)
                        putString("groupOwnerIp", creds.ip)
                    })
                },
                onError = { code, msg ->
                    Log.w(TAG, "LocalOnlyHotspot failed ($code: $msg), falling back to Wi-Fi Direct 5GHz group")
                    startGroup5Ghz(promise)
                },
                onStopped = { msg ->
                    activeHotspotMode = false
                    Log.i(TAG, "Fast LocalOnlyHotspot stopped: $msg")
                }
            )
            return
        }
        startGroup5Ghz(promise)
    }

    @SuppressLint("MissingPermission")
    @ReactMethod
    fun removeGroup(promise: Promise? = null) {
        mainHandler.removeCallbacks(periodicDiscoverRunnable)
        if (activeHotspotMode) {
            activeHotspotMode = false
            localHotspot.stop()
        }
        val manager = p2pManager
        val channel = p2pChannel
        activeGroupBand = ""
        activeGroupFrequency = -1
        activeGroupInterface = ""
        activeGroupOwnerIp = ""
        LocalNetworkBinder.clearPreferredNetwork()
        if (manager == null || channel == null) {
            promise?.resolve(true)
            return
        }
        try {
            manager.removeGroup(channel, object : WifiP2pManager.ActionListener {
                override fun onSuccess() { promise?.resolve(true) }
                override fun onFailure(reason: Int) {
                    Log.w(TAG, "removeGroup failed (reason=$reason)")
                    promise?.resolve(false)
                }
            })
        } catch (e: Exception) {
            Log.w(TAG, "removeGroup exception: ${e.message}")
            promise?.resolve(false)
        }
    }

    /**
     * Join a peer's Local-Only Hotspot or Wi-Fi Direct group using WifiNetworkSpecifier (API 29+)
     * and explicitly register the obtained Network handle inside LocalNetworkBinder so every
     * data socket uses network.bindSocket(socket) and avoids cellular routing hijack.
     */
    @ReactMethod
    fun connectToLocalWifi(ssid: String, passphrase: String, transportLabel: String, promise: Promise) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            promise.reject("ERR_SPECIFIER_UNSUPPORTED", "WifiNetworkSpecifier requires Android 10 (API 29)+")
            return
        }
        val cm = appContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
        if (cm == null) {
            promise.reject("ERR_NO_CM", "ConnectivityManager unavailable")
            return
        }
        releaseBoundNetworkInternal()

        try {
            val specifier = WifiNetworkSpecifier.Builder()
                .setSsid(ssid)
                .apply {
                    if (passphrase.isNotEmpty()) setWpa2Passphrase(passphrase)
                }
                .build()

            val request = NetworkRequest.Builder()
                .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
                .removeCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .setNetworkSpecifier(specifier)
                .build()

            val settled = AtomicBoolean(false)
            val resolvedLabel = transportLabel.ifEmpty { "Wi-Fi Direct" }
            var timeoutRunnable: Runnable? = null

            fun tryFinalizeWithLinkProperties(network: Network, lp: LinkProperties?, elapsedMs: Long): Boolean {
                val ipv4 = lp?.linkAddresses
                    ?.mapNotNull { it.address as? java.net.Inet4Address }
                    ?.firstOrNull { !it.isLoopbackAddress && !it.isAnyLocalAddress }
                if (ipv4 == null) return false
                if (!settled.compareAndSet(false, true)) return true
                timeoutRunnable?.let { mainHandler.removeCallbacks(it) }
                val ifName = lp.interfaceName ?: ""
                val localIpv4 = ipv4.hostAddress ?: ""
                LocalNetworkBinder.setPreferredNetwork(
                    network,
                    ifName,
                    resolvedLabel,
                    isExplicitLocalWifi = true
                )
                Log.i(TAG, "WifiNetworkSpecifier ready in ${elapsedMs}ms: iface=$ifName localIpv4=$localIpv4 ssid=$ssid")
                promise.resolve(Arguments.createMap().apply {
                    putBoolean("connected", true)
                    putString("interfaceName", ifName)
                    putString("localIpv4", localIpv4)
                    putString("transportLabel", resolvedLabel)
                })
                return true
            }

            val cb = object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    val waitStart = System.currentTimeMillis()
                    if (tryFinalizeWithLinkProperties(network, cm.getLinkProperties(network), 0L)) {
                        return
                    }
                    // Immediately arm a strict DHCP deadline; never resolve connected:true without IPv4.
                    val deadlineRunnable = Runnable {
                        if (settled.compareAndSet(false, true)) {
                            Log.w(TAG, "DHCP timeout after ${DHCP_WAIT_TIMEOUT_MS}ms waiting for IPv4 on $ssid")
                            releaseBoundNetworkInternal()
                            promise.reject("ERR_WIFI_DHCP_TIMEOUT", "Joined $ssid but did not receive an IPv4 address within ${DHCP_WAIT_TIMEOUT_MS / 1000}s")
                        }
                    }
                    timeoutRunnable = deadlineRunnable
                    mainHandler.postDelayed(deadlineRunnable, DHCP_WAIT_TIMEOUT_MS)

                    val ipPoll = object : Runnable {
                        override fun run() {
                            if (settled.get()) return
                            val elapsed = System.currentTimeMillis() - waitStart
                            if (tryFinalizeWithLinkProperties(network, cm.getLinkProperties(network), elapsed)) {
                                return
                            }
                            if (elapsed < DHCP_WAIT_TIMEOUT_MS) {
                                mainHandler.postDelayed(this, DHCP_POLL_INTERVAL_MS)
                            }
                        }
                    }
                    mainHandler.postDelayed(ipPoll, DHCP_POLL_INTERVAL_MS)
                }

                override fun onLinkPropertiesChanged(network: Network, linkProperties: LinkProperties) {
                    if (settled.get()) return
                    tryFinalizeWithLinkProperties(network, linkProperties, -1L)
                }

                override fun onUnavailable() {
                    timeoutRunnable?.let { mainHandler.removeCallbacks(it) }
                    LocalNetworkBinder.clearPreferredNetwork()
                    if (settled.compareAndSet(false, true)) {
                        promise.reject("ERR_WIFI_SPECIFIER_UNAVAILABLE", "Could not join $ssid")
                    }
                }

                override fun onLost(network: Network) {
                    timeoutRunnable?.let { mainHandler.removeCallbacks(it) }
                    Log.w(TAG, "Bound local Wi-Fi network lost ($ssid)")
                    LocalNetworkBinder.clearPreferredNetwork()
                    sendEvent("LocalNetworkLost", Arguments.createMap().apply {
                        putString("ssid", ssid)
                        putString("reason", "network_lost")
                    })
                }
            }
            networkCallback = cb
            cm.requestNetwork(request, cb, 30_000)
        } catch (e: Exception) {
            promise.reject("ERR_WIFI_SPECIFIER", e.localizedMessage, e)
        }
    }

    @ReactMethod
    fun releaseBoundNetwork(promise: Promise? = null) {
        releaseBoundNetworkInternal()
        promise?.resolve(true)
    }

    private fun releaseBoundNetworkInternal() {
        val cb = networkCallback ?: return
        networkCallback = null
        try {
            val cm = appContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            cm?.unregisterNetworkCallback(cb)
        } catch (e: Exception) {
            Log.w(TAG, "unregisterNetworkCallback warning: ${e.message}")
        }
        LocalNetworkBinder.clearPreferredNetwork()
    }

    @ReactMethod
    fun getNetworkDiagnostics(promise: Promise) {
        try {
            val info = LocalNetworkBinder.getWifiTelemetry(appContext)
            val ifaces = Arguments.createArray()
            info.activeInterfaces.forEach { ifaces.pushString(it) }
            val result = Arguments.createMap().apply {
                putInt("linkSpeedMbps", info.linkSpeedMbps)
                putInt("frequencyMhz", info.frequencyMhz)
                putString("band", if (activeGroupBand.isNotEmpty()) activeGroupBand else info.band)
                putString("boundInterface", info.boundInterface.ifEmpty { activeGroupInterface })
                putString("transportLabel", info.transportLabel)
                putBoolean("p2pActive", activeGroupInterface.isNotEmpty())
                putString("groupOwnerIp", activeGroupOwnerIp)
                putArray("activeInterfaces", ifaces)
            }
            promise.resolve(result)
        } catch (e: Exception) {
            promise.reject("ERR_NET_DIAG", e.localizedMessage, e)
        }
    }

    private fun generateSafeToken(length: Int): String {
        val alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
        val rng = SecureRandom()
        return buildString(length) {
            repeat(length) {
                append(alphabet[rng.nextInt(alphabet.length)])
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

    override fun invalidate() {
        discoveryRequested = false
        discoveryPaused = false
        activeHotspotMode = false
        localHotspot.stop()
        mainHandler.removeCallbacksAndMessages(null)
        releaseBoundNetworkInternal()
        if (receiverRegistered) {
            try {
                appContext.unregisterReceiver(p2pReceiver)
            } catch (e: Exception) {
                Log.w(TAG, "unregisterReceiver warning: ${e.message}")
            }
            receiverRegistered = false
        }
        super.invalidate()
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
        private const val TAG = "LocalShareWifiDirect"
        private const val P2P_DISCOVER_REFRESH_MS = 90_000L
        private const val GROUP_READY_TIMEOUT_MS = 6_000L
        private const val GROUP_POLL_INTERVAL_MS = 250L
        private const val DHCP_WAIT_TIMEOUT_MS = 15_000L
        private const val DHCP_POLL_INTERVAL_MS = 200L
    }
}
