package com.rohan.localshare.discovery

import android.util.Log
import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.MulticastSocket
import java.net.NetworkInterface
import java.net.SocketException
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Multi-interface UDP multicast + subnet broadcast discovery beacon with direct unicast
 * echo support. Binds across all active non-loopback IPv4 interfaces (wlan0, p2p-wlan0-0,
 * ap0, swlan0, etc.) and ignores IPv6 link-local (fe80::) and cellular interfaces.
 */
class UdpDiscoveryBeacon(
    private val onPeerPacket: (peerJson: JSONObject, sourceIp: String, channel: String) -> Unit
) {

    data class ActiveInterfaceInfo(
        val name: String,
        val address: Inet4Address,
        val broadcast: Inet4Address?,
        val networkInterface: NetworkInterface
    )

    private val running = AtomicBoolean(false)
    private val paused = AtomicBoolean(false)
    private var receiveSocket: MulticastSocket? = null
    private var receiveThread: Thread? = null
    private var beaconExecutor: ScheduledExecutorService? = null
    private val joinedInterfaces = mutableSetOf<String>()
    @Volatile private var selfPayloadJson: String = ""
    @Volatile private var selfDeviceId: String = ""

    fun start(selfDeviceId: String, payloadJson: String) {
        this.selfDeviceId = selfDeviceId
        this.selfPayloadJson = payloadJson
        paused.set(false)
        if (!running.compareAndSet(false, true)) {
            broadcastNow()
            return
        }

        try {
            val socket = MulticastSocket(null).apply {
                reuseAddress = true
                broadcast = true
                soTimeout = 1500
                bind(InetSocketAddress(DISCOVERY_PORT))
            }
            receiveSocket = socket
            joinAllMulticastInterfaces(socket)

            receiveThread = Thread({
                val buf = ByteArray(4096)
                while (running.get()) {
                    try {
                        val packet = DatagramPacket(buf, buf.size)
                        socket.receive(packet)
                        if (paused.get()) continue
                        val sourceIp = packet.address?.hostAddress?.substringBefore('%') ?: continue
                        val raw = String(packet.data, packet.offset, packet.length, Charsets.UTF_8)
                        val json = try {
                            JSONObject(raw)
                        } catch (_: Exception) {
                            continue
                        }
                        val peerId = json.optString("deviceId", "")
                        if (peerId.isEmpty() || peerId == this.selfDeviceId) continue
                        val channel = if (json.optBoolean("isEcho", false)) "udp_echo" else "udp_multicast"
                        onPeerPacket(json, sourceIp, channel)
                    } catch (_: java.net.SocketTimeoutException) {
                        // Periodic wakeup to check running flag
                    } catch (e: SocketException) {
                        if (running.get()) {
                            Log.w(TAG, "UDP discovery receive socket error: ${e.message}")
                        }
                        break
                    } catch (e: Exception) {
                        Log.w(TAG, "UDP discovery packet handling error: ${e.message}")
                    }
                }
            }, "LocalShare-UdpDiscovery").apply {
                isDaemon = true
                start()
            }

            beaconExecutor = Executors.newSingleThreadScheduledExecutor { r ->
                Thread(r, "LocalShare-UdpBeacon").apply { isDaemon = true }
            }.also { exec ->
                // Fast startup burst so same-Wi-Fi / hotspot peers appear in <0.5s (Quick Share feel).
                scheduleStartupBurst(exec, socket)
                exec.scheduleAtFixedRate({
                    if (running.get() && !paused.get()) {
                        try {
                            joinAllMulticastInterfaces(socket)
                            broadcastNow()
                        } catch (e: Exception) {
                            Log.w(TAG, "Periodic UDP beacon failed: ${e.message}")
                        }
                    }
                }, BEACON_INTERVAL_SEC, BEACON_INTERVAL_SEC, TimeUnit.SECONDS)
            }
            Log.i(TAG, "UDP discovery beacon started on port $DISCOVERY_PORT")
        } catch (e: Exception) {
            Log.w(TAG, "Failed starting UDP discovery beacon: ${e.message}")
            stop()
        }
    }

    fun updatePayload(selfDeviceId: String, payloadJson: String) {
        this.selfDeviceId = selfDeviceId
        this.selfPayloadJson = payloadJson
    }

    fun pause() {
        paused.set(true)
    }

    private fun scheduleStartupBurst(exec: ScheduledExecutorService, socket: MulticastSocket) {
        val delaysMs = longArrayOf(0L, 350L, 900L, 1800L)
        for (delay in delaysMs) {
            exec.schedule({
                if (running.get() && !paused.get()) {
                    try {
                        joinAllMulticastInterfaces(socket)
                        broadcastNow()
                    } catch (e: Exception) {
                        Log.w(TAG, "Burst UDP beacon failed: ${e.message}")
                    }
                }
            }, delay, TimeUnit.MILLISECONDS)
        }
    }

    fun resume() {
        paused.set(false)
        if (running.get()) {
            val exec = beaconExecutor
            val sock = receiveSocket
            if (exec != null && sock != null) {
                scheduleStartupBurst(exec, sock)
            } else {
                broadcastNow()
            }
        }
    }

    fun stop() {
        running.set(false)
        paused.set(false)
        beaconExecutor?.shutdownNow()
        beaconExecutor = null
        joinedInterfaces.clear()
        try {
            receiveSocket?.close()
        } catch (e: Exception) {
            Log.w(TAG, "UDP discovery socket close error: ${e.message}")
        }
        receiveSocket = null
        receiveThread = null
    }

    fun broadcastNow() {
        val payload = selfPayloadJson
        if (payload.isEmpty() || paused.get()) return
        val bytes = payload.toByteArray(Charsets.UTF_8)
        val group = try {
            InetAddress.getByName(MULTICAST_GROUP)
        } catch (e: Exception) {
            Log.w(TAG, "Invalid multicast group: ${e.message}")
            return
        }

        val interfaces = getActiveIpv4Interfaces()
        for (iface in interfaces) {
            try {
                MulticastSocket().use { sock ->
                    sock.reuseAddress = true
                    sock.broadcast = true
                    sock.timeToLive = 2
                    sock.networkInterface = iface.networkInterface
                    // 1. Custom multicast group across this interface
                    sock.send(DatagramPacket(bytes, bytes.size, group, DISCOVERY_PORT))
                    // 2. Subnet broadcast on this interface (catches OEMs that drop multicast)
                    iface.broadcast?.let { bcast ->
                        sock.send(DatagramPacket(bytes, bytes.size, bcast, DISCOVERY_PORT))
                    }
                }
            } catch (e: Exception) {
                Log.w(TAG, "UDP beacon send failed on ${iface.name}: ${e.message}")
            }
        }
    }

    /**
     * Send a lightweight direct unicast HELLO/ANNOUNCE echo to a discovered peer so mutual
     * visibility succeeds even when multicast/broadcast is asymmetric or dropped one way.
     */
    fun sendUnicastEcho(targetIp: String, payloadJson: String, targetPort: Int = DISCOVERY_PORT): Boolean {
        val cleanIp = targetIp.trim().substringBefore('%')
        if (cleanIp.isEmpty() || cleanIp == "127.0.0.1" || cleanIp.contains(':')) return false
        return try {
            val withEcho = try {
                JSONObject(payloadJson).put("isEcho", true).toString()
            } catch (_: Exception) {
                payloadJson
            }
            val bytes = withEcho.toByteArray(Charsets.UTF_8)
            val dest = InetAddress.getByName(cleanIp)
            DatagramSocket().use { sock ->
                sock.soTimeout = 1000
                sock.send(DatagramPacket(bytes, bytes.size, dest, targetPort))
            }
            true
        } catch (e: Exception) {
            Log.w(TAG, "UDP unicast echo to $cleanIp:$targetPort failed: ${e.message}")
            false
        }
    }

    private fun joinAllMulticastInterfaces(socket: MulticastSocket) {
        val group = try {
            InetAddress.getByName(MULTICAST_GROUP)
        } catch (_: Exception) {
            return
        }
        val groupAddr = InetSocketAddress(group, DISCOVERY_PORT)
        for (iface in getActiveIpv4Interfaces()) {
            val key = "${iface.name}:${iface.address.hostAddress}"
            if (joinedInterfaces.contains(key)) continue
            try {
                socket.joinGroup(groupAddr, iface.networkInterface)
                joinedInterfaces.add(key)
                Log.i(TAG, "Joined UDP multicast $MULTICAST_GROUP on ${iface.name} (${iface.address.hostAddress})")
            } catch (e: Exception) {
                Log.w(TAG, "Could not join multicast group on ${iface.name}: ${e.message}")
            }
        }
    }

    companion object {
        private const val TAG = "LocalShareUdpDisc"
        const val MULTICAST_GROUP = "239.255.77.77"
        const val DISCOVERY_PORT = 53321
        private const val BEACON_INTERVAL_SEC = 4L
        private val EXCLUDED_IFACES = Regex("^(rmnet|ccmni|dummy|tun|tap|lo|sit|ip6tnl|v4-|clat|bt-pan|rndis|usb)")

        /**
         * Enumerate all active non-loopback IPv4 interfaces (wlan0, p2p-wlan0-0, ap0, swlan0, etc.).
         * Skips IPv6 link-local (fe80::), loopback, and cellular interfaces.
         */
        fun getActiveIpv4Interfaces(): List<ActiveInterfaceInfo> {
            val results = mutableListOf<ActiveInterfaceInfo>()
            val interfaces = try {
                NetworkInterface.getNetworkInterfaces()?.toList() ?: emptyList()
            } catch (e: Exception) {
                Log.w(TAG, "Could not enumerate network interfaces: ${e.message}")
                return results
            }
            for (ni in interfaces) {
                try {
                    val name = ni.name?.lowercase() ?: continue
                    if (!ni.isUp || ni.isLoopback || EXCLUDED_IFACES.containsMatchIn(name)) continue
                    for (ifaceAddr in ni.interfaceAddresses) {
                        val addr = ifaceAddr.address
                        if (addr !is Inet4Address || addr.isLoopbackAddress || addr.isAnyLocalAddress || addr.isLinkLocalAddress) {
                            continue
                        }
                        val bcast = ifaceAddr.broadcast as? Inet4Address
                        results.add(ActiveInterfaceInfo(ni.name, addr, bcast, ni))
                    }
                } catch (e: Exception) {
                    Log.w(TAG, "Skipping interface ${ni.name}: ${e.message}")
                }
            }
            return results
        }
    }
}
