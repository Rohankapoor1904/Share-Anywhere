describe('Android discovery permissions checks', () => {
  afterEach(() => {
    jest.resetModules();
    jest.dontMock('react-native');
  });

  function loadPermissionsModule({ version, requestMultiple, check }) {
    jest.doMock('react-native', () => ({
      Platform: { OS: 'android', Version: version },
      NativeModules: {},
      PermissionsAndroid: {
        RESULTS: { GRANTED: 'granted', DENIED: 'denied', NEVER_ASK_AGAIN: 'never_ask_again' },
        PERMISSIONS: {
          NEARBY_WIFI_DEVICES: 'android.permission.NEARBY_WIFI_DEVICES',
          POST_NOTIFICATIONS: 'android.permission.POST_NOTIFICATIONS',
          READ_MEDIA_IMAGES: 'android.permission.READ_MEDIA_IMAGES',
          READ_MEDIA_VIDEO: 'android.permission.READ_MEDIA_VIDEO',
          READ_MEDIA_AUDIO: 'android.permission.READ_MEDIA_AUDIO',
          BLUETOOTH_SCAN: 'android.permission.BLUETOOTH_SCAN',
          BLUETOOTH_ADVERTISE: 'android.permission.BLUETOOTH_ADVERTISE',
          BLUETOOTH_CONNECT: 'android.permission.BLUETOOTH_CONNECT',
          ACCESS_FINE_LOCATION: 'android.permission.ACCESS_FINE_LOCATION',
          ACCESS_COARSE_LOCATION: 'android.permission.ACCESS_COARSE_LOCATION',
          READ_EXTERNAL_STORAGE: 'android.permission.READ_EXTERNAL_STORAGE',
          WRITE_EXTERNAL_STORAGE: 'android.permission.WRITE_EXTERNAL_STORAGE'
        },
        requestMultiple,
        check,
        request: jest.fn().mockResolvedValue('granted')
      }
    }));
    // eslint-disable-next-line global-require
    return require('../../src/utils/permissions');
  }

  test('returns false when NEARBY_WIFI_DEVICES is denied on Android 13+', async () => {
    const requestMultiple = jest.fn().mockResolvedValue({
      'android.permission.NEARBY_WIFI_DEVICES': 'denied',
      'android.permission.BLUETOOTH_SCAN': 'granted',
      'android.permission.BLUETOOTH_ADVERTISE': 'granted',
      'android.permission.BLUETOOTH_CONNECT': 'granted',
      'android.permission.ACCESS_FINE_LOCATION': 'granted'
    });
    const perms = loadPermissionsModule({ version: 34, requestMultiple, check: jest.fn() });
    await expect(perms.requestDiscoveryPermissions()).resolves.toBe(false);
  });

  test('returns false when BLUETOOTH_SCAN is denied on Android 12+', async () => {
    const requestMultiple = jest.fn().mockResolvedValue({
      'android.permission.BLUETOOTH_SCAN': 'denied',
      'android.permission.BLUETOOTH_ADVERTISE': 'granted',
      'android.permission.BLUETOOTH_CONNECT': 'granted',
      'android.permission.ACCESS_FINE_LOCATION': 'granted'
    });
    const perms = loadPermissionsModule({ version: 31, requestMultiple, check: jest.fn() });
    await expect(perms.requestDiscoveryPermissions()).resolves.toBe(false);
  });

  test('does NOT request Location or READ_MEDIA_* permissions on Android 13+', async () => {
    const requestMultiple = jest.fn().mockResolvedValue({
      'android.permission.NEARBY_WIFI_DEVICES': 'granted',
      'android.permission.BLUETOOTH_SCAN': 'granted',
      'android.permission.BLUETOOTH_ADVERTISE': 'granted',
      'android.permission.BLUETOOTH_CONNECT': 'granted'
    });
    const perms = loadPermissionsModule({ version: 34, requestMultiple, check: jest.fn() });
    await expect(perms.requestDiscoveryPermissions()).resolves.toBe(true);
    expect(requestMultiple).toHaveBeenCalledWith([
      'android.permission.NEARBY_WIFI_DEVICES',
      'android.permission.BLUETOOTH_SCAN',
      'android.permission.BLUETOOTH_ADVERTISE',
      'android.permission.BLUETOOTH_CONNECT'
    ]);
    await expect(perms.needsLocationServiceForNearby()).resolves.toBe(false);
  });

  test('still requires ACCESS_FINE_LOCATION on Android 12 and older', async () => {
    const requestMultiple = jest.fn().mockResolvedValue({
      'android.permission.BLUETOOTH_SCAN': 'granted',
      'android.permission.BLUETOOTH_ADVERTISE': 'granted',
      'android.permission.BLUETOOTH_CONNECT': 'granted',
      'android.permission.ACCESS_FINE_LOCATION': 'denied'
    });
    const perms = loadPermissionsModule({ version: 31, requestMultiple, check: jest.fn() });
    await expect(perms.requestDiscoveryPermissions()).resolves.toBe(false);
  });

  test('returns true when all required discovery permissions are granted', async () => {
    const requestMultiple = jest.fn().mockResolvedValue({
      'android.permission.NEARBY_WIFI_DEVICES': 'granted',
      'android.permission.BLUETOOTH_SCAN': 'granted',
      'android.permission.BLUETOOTH_ADVERTISE': 'granted',
      'android.permission.BLUETOOTH_CONNECT': 'granted'
    });
    const perms = loadPermissionsModule({ version: 34, requestMultiple, check: jest.fn() });
    await expect(perms.requestDiscoveryPermissions()).resolves.toBe(true);
  });

  test('getMissingDiscoveryPermissions returns exact missing permission keys', async () => {
    const check = jest.fn(async (p) => p !== 'android.permission.NEARBY_WIFI_DEVICES');
    const perms = loadPermissionsModule({ version: 34, requestMultiple: jest.fn(), check });
    await expect(perms.getMissingDiscoveryPermissions()).resolves.toEqual([
      'android.permission.NEARBY_WIFI_DEVICES'
    ]);
  });
});
