import { PermissionsAndroid, Platform } from 'react-native';
import { defaultLogger } from './logger';
import { NativeBridge } from '../native/NativeBridge';

const logger = defaultLogger;

/**
 * True when the app may post notifications (always true outside Android 13+).
 * @returns {Promise<boolean>}
 */
export async function hasNotificationPermission() {
  if (Platform.OS !== 'android') {
    return true;
  }
  if (Platform.Version < 33) {
    return true;
  }
  try {
    return await PermissionsAndroid.check(
      /** @type {any} */ (PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS)
    );
  } catch (err) {
    logger.warn('Failed checking notification permission:', err.message);
    return false;
  }
}

let inflightNotificationPerm = null;
let inflightDiscoveryPerm = null;

/**
 * Requests POST_NOTIFICATIONS only when it has not been granted yet, so the
 * foreground-service status notification is visible before any connection is made.
 * @returns {Promise<boolean>}
 */
export async function ensureNotificationPermission() {
  if (await hasNotificationPermission()) {
    return true;
  }
  if (Platform.OS !== 'android' || Platform.Version < 33) {
    return true;
  }
  if (inflightNotificationPerm) {
    return inflightNotificationPerm;
  }
  inflightNotificationPerm = (async () => {
    try {
      const result = await PermissionsAndroid.request(
        /** @type {any} */ (PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS)
      );
      return result === PermissionsAndroid.RESULTS.GRANTED;
    } catch (err) {
      logger.warn('Failed requesting notification permission:', err.message);
      return false;
    } finally {
      inflightNotificationPerm = null;
    }
  })();
  return inflightNotificationPerm;
}

/**
 * Required networking/discovery permissions for the current Android API level.
 * Uses neverForLocation on Android 12/13+ so users are NOT asked for GPS/Location
 * just to share files nearby (matching Quick Share and LocalSend).
 * @returns {string[]}
 */
export function getRequiredDiscoveryPermissions() {
  if (Platform.OS !== 'android') return [];
  const sdkInt = Number(Platform.Version) || 0;
  const required = [];
  if (sdkInt >= 33 && PermissionsAndroid.PERMISSIONS.NEARBY_WIFI_DEVICES) {
    required.push(PermissionsAndroid.PERMISSIONS.NEARBY_WIFI_DEVICES);
  }
  if (sdkInt >= 31) {
    if (PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN) required.push(PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN);
    if (PermissionsAndroid.PERMISSIONS.BLUETOOTH_ADVERTISE) required.push(PermissionsAndroid.PERMISSIONS.BLUETOOTH_ADVERTISE);
    if (PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT) required.push(PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT);
  }
  if (sdkInt <= 32 && PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION) {
    required.push(PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION);
  }
  return Array.from(new Set(required));
}

/**
 * Returns the subset of required discovery permissions that are not currently granted.
 * @returns {Promise<string[]>}
 */
export async function getMissingDiscoveryPermissions() {
  if (Platform.OS !== 'android') return [];
  const required = getRequiredDiscoveryPermissions();
  const missing = [];
  for (const perm of required) {
    try {
      const ok = await PermissionsAndroid.check(/** @type {any} */ (perm));
      if (!ok) missing.push(perm);
    } catch (err) {
      logger.debug(`Permission check failed for ${perm}:`, err.message);
      missing.push(perm);
    }
  }
  return missing;
}

/**
 * Requests minimal Android runtime permissions needed for peer discovery and sharing.
 * On Android 13+, Android bundles Nearby Wi-Fi + Bluetooth into a single "Nearby devices"
 * prompt — NO Location and NO Media/Storage prompts are requested upfront.
 * Serialized with an in-flight guard because concurrent requestMultiple() calls can hang
 * or drop results on Android 12-14+.
 * Returns false if any required networking/discovery permission is denied.
 * @returns {Promise<boolean>}
 */
export async function requestDiscoveryPermissions() {
  if (Platform.OS !== 'android') {
    return true;
  }
  if (inflightDiscoveryPerm) {
    return inflightDiscoveryPerm;
  }
  inflightDiscoveryPerm = (async () => {

  try {
    const required = getRequiredDiscoveryPermissions();
    const uniquePermissions = Array.from(new Set(required));
    if (uniquePermissions.length === 0) {
      return true;
    }

    const results = await PermissionsAndroid.requestMultiple(
      /** @type {any} */ (uniquePermissions)
    );
    const missing = required.filter(
      (perm) => results[perm] !== PermissionsAndroid.RESULTS.GRANTED
    );
    logger.info('Discovery permissions status:', results);
    if (missing.length > 0) {
      logger.warn('Missing required discovery permissions:', missing);
      return false;
    }
    return true;
  } catch (err) {
    logger.warn('Failed requesting discovery permissions:', err);
    return false;
  }
  })();
  try {
    return await inflightDiscoveryPerm;
  } finally {
    inflightDiscoveryPerm = null;
  }
}

/**
 * Requests optional storage/media permissions only when the user explicitly opts into
 * PC Remote Explorer / Browse Phone Files. Normal file send/receive works without these.
 * @returns {Promise<boolean>}
 */
export async function requestStoragePermissions() {
  if (Platform.OS !== 'android') {
    return true;
  }
  try {
    const sdkInt = Number(Platform.Version) || 0;
    const permissions = [];
    if (sdkInt >= 33) {
      if (PermissionsAndroid.PERMISSIONS.READ_MEDIA_IMAGES) {
        permissions.push(PermissionsAndroid.PERMISSIONS.READ_MEDIA_IMAGES);
      }
      if (PermissionsAndroid.PERMISSIONS.READ_MEDIA_VIDEO) {
        permissions.push(PermissionsAndroid.PERMISSIONS.READ_MEDIA_VIDEO);
      }
      if (PermissionsAndroid.PERMISSIONS.READ_MEDIA_AUDIO) {
        permissions.push(PermissionsAndroid.PERMISSIONS.READ_MEDIA_AUDIO);
      }
    } else {
      if (PermissionsAndroid.PERMISSIONS.READ_EXTERNAL_STORAGE) {
        permissions.push(PermissionsAndroid.PERMISSIONS.READ_EXTERNAL_STORAGE);
      }
      if (sdkInt <= 29 && PermissionsAndroid.PERMISSIONS.WRITE_EXTERNAL_STORAGE) {
        permissions.push(PermissionsAndroid.PERMISSIONS.WRITE_EXTERNAL_STORAGE);
      }
    }
    if (permissions.length === 0) return true;
    const results = await PermissionsAndroid.requestMultiple(
      /** @type {any} */ (Array.from(new Set(permissions)))
    );
    return permissions.every((p) => results[p] === PermissionsAndroid.RESULTS.GRANTED);
  } catch (err) {
    logger.warn('Failed requesting storage permissions:', err);
    return false;
  }
}

/**
 * Returns true when the system Location service needs to be turned on for Nearby / Wi-Fi
 * discovery. Required only on Android <= 12; Android 13+ uses neverForLocation.
 * @returns {Promise<boolean>} true when offline sharing needs the user to turn Location on.
 */
export async function needsLocationServiceForNearby() {
  if (Platform.OS !== 'android' || Number(Platform.Version) >= 33) {
    return false;
  }
  try {
    const enabled = await NativeBridge.nearbyIsLocationServiceEnabled();
    return !enabled;
  } catch (err) {
    logger.warn('Failed reading the Location service state:', err.message);
    return true;
  }
}

/**
 * Read real OS permission statuses without triggering any dialogs.
 * @returns {Promise<{
 *   notifications: boolean,
 *   liveAlerts: boolean,
 *   overlay: boolean,
 *   batteryUnrestricted: boolean,
 *   allFiles: boolean,
 *   nearbyWifi: boolean,
 *   bluetooth: boolean,
 *   locationServiceNeeded: boolean,
 *   sdkInt: number
 * }>}
 */
export async function getPermissionStatusSummary() {
  if (Platform.OS !== 'android') {
    return {
      notifications: true,
      liveAlerts: true,
      overlay: true,
      batteryUnrestricted: true,
      allFiles: true,
      nearbyWifi: true,
      bluetooth: true,
      locationServiceNeeded: false,
      sdkInt: 0
    };
  }
  const sdkInt = Number(Platform.Version) || 0;
  const checkPerm = async (perm) => {
    if (!perm) return true;
    try {
      return await PermissionsAndroid.check(/** @type {any} */ (perm));
    } catch (err) {
      logger.debug('Permission check failed:', err.message);
      return false;
    }
  };

  const [
    notifications,
    liveDiag,
    overlay,
    batteryUnrestricted,
    allFiles,
    nearbyWifi,
    btScan,
    btConnect,
    locationServiceNeeded
  ] = await Promise.all([
    hasNotificationPermission(),
    NativeBridge.getLiveUpdateDiagnostics().catch(() => null),
    NativeBridge.canDrawOverlays().catch(() => false),
    NativeBridge.isIgnoringBatteryOptimizations().catch(() => false),
    sdkInt >= 30 ? NativeBridge.hasAllFilesAccess().catch(() => false) : Promise.resolve(true),
    sdkInt >= 33 ? checkPerm(PermissionsAndroid.PERMISSIONS.NEARBY_WIFI_DEVICES) : checkPerm(PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION),
    sdkInt >= 31 ? checkPerm(PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN) : Promise.resolve(true),
    sdkInt >= 31 ? checkPerm(PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT) : Promise.resolve(true),
    needsLocationServiceForNearby()
  ]);

  return {
    notifications: Boolean(notifications),
    liveAlerts: sdkInt >= 36 ? Boolean(liveDiag && liveDiag.canPostPromotedNotifications) : Boolean(notifications),
    overlay: Boolean(overlay),
    batteryUnrestricted: Boolean(batteryUnrestricted),
    allFiles: Boolean(allFiles),
    nearbyWifi: Boolean(nearbyWifi),
    bluetooth: Boolean(btScan && btConnect),
    locationServiceNeeded: Boolean(locationServiceNeeded),
    sdkInt
  };
}

/**
 * Open the system Location settings screen.
 * @returns {Promise<boolean>}
 */
export async function openLocationSettings() {
  try {
    await NativeBridge.nearbyOpenLocationSettings();
    return true;
  } catch (err) {
    logger.warn('Failed opening Location settings:', err.message);
    return false;
  }
}
