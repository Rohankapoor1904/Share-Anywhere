package com.rohan.localshare.discovery

import android.Manifest
import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothManager
import android.bluetooth.le.AdvertiseCallback
import android.bluetooth.le.AdvertiseData
import android.bluetooth.le.AdvertiseSettings
import android.bluetooth.le.BluetoothLeAdvertiser
import android.bluetooth.le.BluetoothLeScanner
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanFilter
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.ParcelUuid
import android.util.Log
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.util.UUID

/**
 * Native Android BLE module managing Bluetooth Low Energy advertising and scanning.
 * Complies with §8 & §11 using real android.bluetooth.le APIs.
 */
class BleDiscoveryModule(reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {

    private val bluetoothManager: BluetoothManager? =
        reactContext.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager
    private val bluetoothAdapter: BluetoothAdapter? = bluetoothManager?.adapter

    private var advertiser: BluetoothLeAdvertiser? = null
    private var scanner: BluetoothLeScanner? = null
    private var advertiseCallback: AdvertiseCallback? = null
    private var scanCallback: ScanCallback? = null

    override fun getName(): String = "BleDiscoveryModule"

    private fun hasPermission(permission: String): Boolean {
        return reactApplicationContext.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED
    }

    private fun truncateUtf8(input: String, maxBytes: Int): ByteArray {
        val raw = input.toByteArray(Charsets.UTF_8)
        if (raw.size <= maxBytes) return raw
        var end = maxBytes
        // Back up across UTF-8 continuation bytes (10xxxxxx) to avoid splitting a code point.
        while (end > 0 && (raw[end].toInt() and 0xC0) == 0x80) {
            end -= 1
        }
        return raw.copyOf(end)
    }

    override fun invalidate() {
        stopAdvertisingInternal()
        stopScanningInternal()
        super.invalidate()
    }

    @SuppressLint("MissingPermission")
    @ReactMethod
    fun startAdvertising(serviceUuidStr: String, payloadStr: String, promise: Promise) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && !hasPermission(Manifest.permission.BLUETOOTH_ADVERTISE)) {
            promise.reject("ERR_BLE_PERMISSION", "BLUETOOTH_ADVERTISE permission not granted")
            return
        }
        val adapter = bluetoothAdapter
        if (adapter == null || !adapter.isEnabled) {
            promise.reject("ERR_BLE_DISABLED", "Bluetooth is disabled or unavailable")
            return
        }

        if (!adapter.isMultipleAdvertisementSupported) {
            Log.w(TAG, "BLE multiple advertisement is NOT supported on this device")
            promise.reject("ERR_BLE_ADV_UNSUPPORTED", "BLE multi-advertisement is not supported on this device")
            return
        }

        advertiser = adapter.bluetoothLeAdvertiser
        if (advertiser == null) {
            promise.reject("ERR_BLE_ADV_UNSUPPORTED", "BLE Advertising is not supported on this device")
            return
        }

        try {
            stopAdvertisingInternal()

            val serviceUuid = UUID.fromString(serviceUuidStr)
            val parcelUuid = ParcelUuid(serviceUuid)

            val settings = AdvertiseSettings.Builder()
                .setAdvertiseMode(AdvertiseSettings.ADVERTISE_MODE_LOW_LATENCY)
                .setTxPowerLevel(AdvertiseSettings.ADVERTISE_TX_POWER_MEDIUM)
                .setConnectable(false)
                .setTimeout(0)
                .build()

            // Legacy BLE advertise packet limit is strictly 31 bytes:
            // Primary: flags(3) + 128-bit UUID(18) = 21 bytes (<= 31)
            // ScanResponse: 128-bit service data header(18) + payload(<=10) = 28 bytes (<= 31)
            val primaryData = AdvertiseData.Builder()
                .setIncludeDeviceName(false)
                .addServiceUuid(parcelUuid)
                .build()

            val compactPayload = truncateUtf8(payloadStr, MAX_SERVICE_DATA_BYTES)
            val scanResponseData = AdvertiseData.Builder()
                .setIncludeDeviceName(false)
                .addServiceData(parcelUuid, compactPayload)
                .build()

            advertiseCallback = object : AdvertiseCallback() {
                override fun onStartSuccess(settingsInEffect: AdvertiseSettings?) {
                    Log.i(TAG, "BLE advertising started (serviceData=${compactPayload.size}B, primary=21B)")
                    promise.resolve(true)
                }

                override fun onStartFailure(errorCode: Int) {
                    val reason = describeAdvertiseError(errorCode)
                    Log.w(TAG, "BLE advertise failed: code=$errorCode ($reason)")
                    advertiseCallback = null
                    sendEvent("BleAdvertiseFailed", Arguments.createMap().apply {
                        putInt("errorCode", errorCode)
                        putString("reason", reason)
                    })
                    promise.reject("ERR_BLE_ADV_FAILED", "BLE advertise failed with code $errorCode: $reason")
                }
            }

            advertiser?.startAdvertising(settings, primaryData, scanResponseData, advertiseCallback)
        } catch (e: SecurityException) {
            promise.reject("ERR_BLE_PERMISSION", e.localizedMessage, e)
        } catch (e: Exception) {
            promise.reject("ERR_BLE_ADV_EXCEPTION", e.localizedMessage, e)
        }
    }

    @SuppressLint("MissingPermission")
    @ReactMethod
    fun stopAdvertising(promise: Promise? = null) {
        try {
            stopAdvertisingInternal()
            promise?.resolve(true)
        } catch (e: Exception) {
            promise?.reject("ERR_BLE_STOP_ADV_FAILED", e.localizedMessage, e)
        }
    }

    @SuppressLint("MissingPermission")
    private fun stopAdvertisingInternal() {
        advertiseCallback?.let {
            try {
                advertiser?.stopAdvertising(it)
            } catch (e: Exception) {
                // Ignore cleanup error
            }
            advertiseCallback = null
        }
    }

    @SuppressLint("MissingPermission")
    @ReactMethod
    fun startScanning(serviceUuidStr: String, promise: Promise? = null) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && !hasPermission(Manifest.permission.BLUETOOTH_SCAN)) {
            promise?.reject("ERR_BLE_PERMISSION", "BLUETOOTH_SCAN permission not granted")
            return
        }
        val adapter = bluetoothAdapter
        if (adapter == null || !adapter.isEnabled) {
            promise?.reject("ERR_BLE_DISABLED", "Bluetooth is disabled or unavailable")
            return
        }

        scanner = adapter.bluetoothLeScanner
        if (scanner == null) {
            promise?.reject("ERR_BLE_SCAN_UNSUPPORTED", "BLE Scanner is not supported")
            return
        }

        try {
            stopScanningInternal()

            val serviceUuid = UUID.fromString(serviceUuidStr)
            val parcelUuid = ParcelUuid(serviceUuid)

            val filter = ScanFilter.Builder()
                .setServiceUuid(parcelUuid)
                .build()

            val settings = ScanSettings.Builder()
                .setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY)
                .build()

            val canReadName = Build.VERSION.SDK_INT < Build.VERSION_CODES.S ||
                hasPermission(Manifest.permission.BLUETOOTH_CONNECT)

            scanCallback = object : ScanCallback() {
                override fun onScanResult(callbackType: Int, result: ScanResult?) {
                    result ?: return
                    val scanRecord = result.scanRecord ?: return
                    val serviceData = scanRecord.getServiceData(parcelUuid)
                    val payload = if (serviceData != null) String(serviceData, Charsets.UTF_8) else ""
                    val deviceName = if (canReadName) {
                        try {
                            result.device.name
                        } catch (_: SecurityException) {
                            null
                        }
                    } else {
                        null
                    }

                    val params = Arguments.createMap().apply {
                        putString("deviceId", payload.ifEmpty { result.device.address })
                        putString("displayName", deviceName ?: "Nearby BLE Device")
                        putString("address", result.device.address)
                        putInt("rssi", result.rssi)
                        putString("platform", "ble")
                    }

                    sendEvent("BlePeerFound", params)
                }

                override fun onScanFailed(errorCode: Int) {
                    scanCallback = null
                    sendEvent("BleScanFailed", Arguments.createMap().apply {
                        putInt("errorCode", errorCode)
                    })
                }
            }

            scanner?.startScan(listOf(filter), settings, scanCallback)
            promise?.resolve(true)
        } catch (e: SecurityException) {
            promise?.reject("ERR_BLE_PERMISSION", e.localizedMessage, e)
        } catch (e: Exception) {
            promise?.reject("ERR_BLE_SCAN_EXCEPTION", e.localizedMessage, e)
        }
    }

    @SuppressLint("MissingPermission")
    @ReactMethod
    fun stopScanning(promise: Promise? = null) {
        try {
            stopScanningInternal()
            promise?.resolve(true)
        } catch (e: Exception) {
            promise?.reject("ERR_BLE_STOP_SCAN_FAILED", e.localizedMessage, e)
        }
    }

    @SuppressLint("MissingPermission")
    private fun stopScanningInternal() {
        scanCallback?.let {
            try {
                scanner?.stopScan(it)
            } catch (e: Exception) {
                // Ignore cleanup error
            }
            scanCallback = null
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

    private fun describeAdvertiseError(code: Int): String = when (code) {
        AdvertiseCallback.ADVERTISE_FAILED_DATA_TOO_LARGE -> "DATA_TOO_LARGE (>31 bytes)"
        AdvertiseCallback.ADVERTISE_FAILED_TOO_MANY_ADVERTISERS -> "TOO_MANY_ADVERTISERS"
        AdvertiseCallback.ADVERTISE_FAILED_ALREADY_STARTED -> "ALREADY_STARTED"
        AdvertiseCallback.ADVERTISE_FAILED_INTERNAL_ERROR -> "INTERNAL_ERROR"
        AdvertiseCallback.ADVERTISE_FAILED_FEATURE_UNSUPPORTED -> "FEATURE_UNSUPPORTED"
        else -> "UNKNOWN($code)"
    }

    companion object {
        private const val TAG = "LocalShareBle"
        private const val MAX_SERVICE_DATA_BYTES = 10
    }
}

