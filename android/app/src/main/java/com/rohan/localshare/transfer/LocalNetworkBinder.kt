package com.rohan.localshare.transfer

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.net.wifi.WifiManager
import android.os.Build
import android.util.Log
import com.rohan.localshare.discovery.UdpDiscoveryBeacon
import java.net.Inet4Address
import java.net.InetAddress
import java.net.NetworkInterface
import java.net.Socket

/**
 * Prevents mobile-data routing hijack on no-internet Wi-Fi Direct / Local-Only Hotspot
 * links by explicitly binding every data socket via Network.bindSocket(socket).
 * Also collects confirmed bound interface name and real Wi-Fi PHY link telemetry.
 */
object LocalNetworkBinder {

    private const val TAG = "LocalShareNetBinder"
    private const val TELEMETRY_CACHE_MS = 2000L

    @Volatile private var appContext: Context? = null
    @Volatile private var preferredNetwork: Network? = null
    @Volatile private var preferredInterfaceName: String = ""
    @Volatile private var preferredIsExplicitLocalWifi: Boolean = false
    @Volatile private var cachedTelemetry: WifiTelemetry? = null
    @Volatile private var cachedTelemetryAtMs: Long = 0L
    @Volatile var lastBoundInterface: String = ""
        private set
    @Volatile var activeTransportLabel: String = "LAN"
    @Volatile var activeBandOverride: String = ""

    fun init(context: Context) {
        appContext = context.applicationContext
    }

    fun setPreferredNetwork(
        network: Network?,
        interfaceName: String = "",
        transportLabel: String = "",
        isExplicitLocalWifi: Boolean = false
    ) {
        preferredNetwork = network
        preferredInterfaceName = interfaceName
        preferredIsExplicitLocalWifi = network != null && isExplicitLocalWifi
        if (transportLabel.isNotEmpty()) {
            activeTransportLabel = transportLabel
        }
        if (network != null) {
            Log.i(TAG, "Preferred local network registered: iface=${interfaceName.ifEmpty { "unknown" }} transport=$activeTransportLabel explicitLocalWifi=$preferredIsExplicitLocalWifi")
        } else {
            Log.i(TAG, "Preferred local network cleared")
        }
    }

    fun clearPreferredNetwork() {
        preferredNetwork = null
        preferredInterfaceName = ""
        preferredIsExplicitLocalWifi = false
        activeBandOverride = ""
    }

    fun setTransportMetadata(transportLabel: String, band: String = "") {
        if (transportLabel.isNotEmpty()) activeTransportLabel = transportLabel
        activeBandOverride = band
    }

    /**
     * Explicitly bind an unconnected [socket] to the best local Wi-Fi / P2P / Hotspot
     * [Network] for [targetHost], strictly avoiding cellular (4G/5G) interfaces.
     */
    fun bindSocket(socket: Socket, targetHost: String?): String {
        val ctx = appContext ?: return lastBoundInterface
        val cm = ctx.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return lastBoundInterface

        val match = resolveNetworkForHost(cm, targetHost)
        if (match != null) {
            val (network, ifaceName) = match
            try {
                network.bindSocket(socket)
                lastBoundInterface = ifaceName.ifEmpty { "wifi-bound" }
                Log.i(TAG, "Bound socket to network=$network iface=$lastBoundInterface host=${targetHost ?: "default"}")
                return lastBoundInterface
            } catch (e: Exception) {
                Log.w(TAG, "network.bindSocket($ifaceName) failed for ${targetHost ?: "default"}: ${e.message}")
            }
        } else {
            Log.i(TAG, "No matching Wi-Fi/P2P Network handle found for host=${targetHost ?: "default"}; using fallback interface lookup")
        }

        // Fallback: identify local IPv4 interface matching the host subnet for telemetry
        val fallbackIface = findInterfaceForHostIp(targetHost)
        if (fallbackIface.isNotEmpty()) {
            lastBoundInterface = fallbackIface
        }
        return lastBoundInterface
    }

    private fun resolveNetworkForHost(cm: ConnectivityManager, targetHost: String?): Pair<Network, String>? {
        val targetAddr = if (!targetHost.isNullOrBlank()) {
            try {
                InetAddress.getByName(targetHost) as? Inet4Address
            } catch (_: Exception) {
                null
            }
        } else null

        val pref = preferredNetwork
        if (pref != null) {
            val caps = cm.getNetworkCapabilities(pref)
            if (caps != null && !caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) {
                val lp = cm.getLinkProperties(pref)
                val ifName = lp?.interfaceName ?: preferredInterfaceName
                val explicitPrivateMatch = preferredIsExplicitLocalWifi &&
                    targetAddr != null &&
                    isPrivateRfc1918(targetAddr)
                if (targetAddr == null || explicitPrivateMatch || isSameSubnet(lp, targetAddr) || isP2pOrHotspotIface(ifName)) {
                    return Pair(pref, ifName)
                }
                Log.i(TAG, "Preferred network iface=$ifName did not match target=$targetHost (explicit=$preferredIsExplicitLocalWifi); scanning all networks")
            } else {
                Log.i(TAG, "Preferred network unavailable or cellular; scanning all networks")
            }
        }

        var bestFallbackWifi: Pair<Network, String>? = null
        val networks = try {
            @Suppress("DEPRECATION")
            cm.allNetworks
        } catch (e: Exception) {
            Log.w(TAG, "cm.allNetworks failed: ${e.message}")
            emptyArray()
        }

        for (net in networks) {
            val caps = cm.getNetworkCapabilities(net) ?: continue
            // Never hijack local P2P traffic onto mobile data
            if (caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) continue
            val isWifiLike = caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
                (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI_AWARE))
            if (!isWifiLike) continue

            val lp = cm.getLinkProperties(net) ?: continue
            val ifName = lp.interfaceName ?: ""

            if (targetAddr != null && isSameSubnet(lp, targetAddr)) {
                return Pair(net, ifName)
            }
            if (isP2pOrHotspotIface(ifName) && bestFallbackWifi == null) {
                bestFallbackWifi = Pair(net, ifName)
            } else if (bestFallbackWifi == null && targetAddr != null && targetAddr.isSiteLocalAddress) {
                bestFallbackWifi = Pair(net, ifName)
            }
        }
        return bestFallbackWifi
    }

    private fun isSameSubnet(lp: LinkProperties?, target: Inet4Address): Boolean {
        if (lp == null) return false
        val targetInt = ipv4ToInt(target)
        for (link in lp.linkAddresses) {
            val addr = link.address as? Inet4Address ?: continue
            val prefix = link.prefixLength
            if (prefix <= 0 || prefix > 32) continue
            val mask = (-1 shl (32 - prefix))
            if ((ipv4ToInt(addr) and mask) == (targetInt and mask)) {
                return true
            }
        }
        return false
    }

    private fun ipv4ToInt(addr: Inet4Address): Int {
        val b = addr.address
        return ((b[0].toInt() and 0xFF) shl 24) or
            ((b[1].toInt() and 0xFF) shl 16) or
            ((b[2].toInt() and 0xFF) shl 8) or
            (b[3].toInt() and 0xFF)
    }

    private fun isPrivateRfc1918(addr: Inet4Address): Boolean {
        val b = addr.address
        val b0 = b[0].toInt() and 0xFF
        val b1 = b[1].toInt() and 0xFF
        return b0 == 10 ||
            (b0 == 172 && b1 in 16..31) ||
            (b0 == 192 && b1 == 168) ||
            (b0 == 169 && b1 == 254)
    }

    private fun isP2pOrHotspotIface(name: String): Boolean {
        val lower = name.lowercase()
        return lower.startsWith("p2p") || lower.startsWith("ap") || lower.startsWith("swlan") || lower.startsWith("softap")
    }

    private fun findInterfaceForHostIp(targetHost: String?): String {
        if (targetHost.isNullOrBlank()) return ""
        return try {
            val target = InetAddress.getByName(targetHost) as? Inet4Address ?: return ""
            val targetInt = ipv4ToInt(target)
            for (iface in NetworkInterface.getNetworkInterfaces()?.toList() ?: emptyList()) {
                if (!iface.isUp || iface.isLoopback) continue
                for (la in iface.interfaceAddresses) {
                    val addr = la.address as? Inet4Address ?: continue
                    val prefix = la.networkPrefixLength.toInt()
                    if (prefix <= 0 || prefix > 32) continue
                    val mask = (-1 shl (32 - prefix))
                    if ((ipv4ToInt(addr) and mask) == (targetInt and mask)) {
                        return iface.name
                    }
                }
            }
            ""
        } catch (_: Exception) {
            ""
        }
    }

    data class WifiTelemetry(
        val linkSpeedMbps: Int,
        val frequencyMhz: Int,
        val band: String,
        val boundInterface: String,
        val transportLabel: String,
        val activeInterfaces: List<String>
    )

    fun getWifiTelemetry(context: Context): WifiTelemetry {
        val now = System.currentTimeMillis()
        val cached = cachedTelemetry
        if (cached != null && now - cachedTelemetryAtMs < TELEMETRY_CACHE_MS) {
            return cached.copy(
                boundInterface = lastBoundInterface.ifEmpty { cached.boundInterface },
                transportLabel = activeTransportLabel,
                band = activeBandOverride.ifEmpty { cached.band }
            )
        }

        var linkSpeed = -1
        var freq = -1
        var band = activeBandOverride

        try {
            val wm = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
            @Suppress("DEPRECATION")
            val info = wm?.connectionInfo
            if (info != null) {
                if (info.linkSpeed > 0) linkSpeed = info.linkSpeed
                if (info.frequency > 0) {
                    freq = info.frequency
                    if (band.isEmpty()) {
                        band = frequencyToBand(freq)
                    }
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "WifiInfo lookup failed: ${e.message}")
        }

        val activeIfaces = UdpDiscoveryBeacon.getActiveIpv4Interfaces().map {
            "${it.name}:${it.address.hostAddress}"
        }
        val bound = lastBoundInterface.ifEmpty {
            preferredInterfaceName.ifEmpty {
                UdpDiscoveryBeacon.getActiveIpv4Interfaces().firstOrNull()?.name ?: ""
            }
        }

        val fresh = WifiTelemetry(
            linkSpeedMbps = linkSpeed,
            frequencyMhz = freq,
            band = band.ifEmpty { "Unknown" },
            boundInterface = bound,
            transportLabel = activeTransportLabel,
            activeInterfaces = activeIfaces
        )
        cachedTelemetry = fresh
        cachedTelemetryAtMs = now
        return fresh
    }

    fun frequencyToBand(frequencyMhz: Int): String = when {
        frequencyMhz in 5925..7125 -> "6GHz"
        frequencyMhz in 4900..5900 -> "5GHz"
        frequencyMhz in 2400..2500 -> "2.4GHz"
        else -> ""
    }
}
