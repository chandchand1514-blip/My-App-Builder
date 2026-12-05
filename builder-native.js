import { Camera, CameraResultType, CameraSource } from '@capacitor/camera';
import { Geolocation } from '@capacitor/geolocation';
import { Filesystem, Directory, Encoding } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import { Device } from '@capacitor/device';
import { Network } from '@capacitor/network';
import { Preferences } from '@capacitor/preferences';
import { Browser } from '@capacitor/browser';
import { LocalNotifications } from '@capacitor/local-notifications';
import { StatusBar, Style } from '@capacitor/status-bar';
import { SplashScreen } from '@capacitor/splash-screen';
import { Haptics, ImpactStyle, NotificationType } from '@capacitor/haptics';
import { App } from '@capacitor/app';
import { BleClient } from '@capacitor-community/bluetooth-le';

const native = {
  platform: () => window.Capacitor?.getPlatform?.() || 'web',
  isNative: () => !!window.Capacitor?.isNativePlatform?.(),
  camera: {
    takePhoto: (options = {}) => Camera.getPhoto({ quality: 90, allowEditing: false, resultType: CameraResultType.Uri, source: CameraSource.Prompt, ...options }),
    pickImages: (options = {}) => Camera.pickImages({ quality: 90, ...options }),
    requestPermissions: (permissions) => Camera.requestPermissions(permissions || { permissions: ['camera', 'photos'] })
  },
  microphone: {
    request: (constraints = { audio: true }) => {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('Microphone capture is not supported in this WebView.');
      return navigator.mediaDevices.getUserMedia(constraints);
    }
  },
  location: {
    current: (options = {}) => Geolocation.getCurrentPosition({ enableHighAccuracy: true, timeout: 15000, ...options }),
    watch: (options, callback) => Geolocation.watchPosition({ enableHighAccuracy: true, ...options }, callback),
    clearWatch: (id) => Geolocation.clearWatch({ id }),
    requestPermissions: () => Geolocation.requestPermissions()
  },
  files: {
    write: (path, data, options = {}) => Filesystem.writeFile({ path, data, directory: Directory.Documents, recursive: true, ...options }),
    read: (path, options = {}) => Filesystem.readFile({ path, directory: Directory.Documents, ...options }),
    remove: (path, options = {}) => Filesystem.deleteFile({ path, directory: Directory.Documents, ...options }),
    list: (path = '', options = {}) => Filesystem.readdir({ path, directory: Directory.Documents, ...options }),
    uri: (path, options = {}) => Filesystem.getUri({ path, directory: Directory.Documents, ...options }),
    mkdir: (path, options = {}) => Filesystem.mkdir({ path, directory: Directory.Documents, recursive: true, ...options })
  },
  share: {
    open: (options) => Share.share(options),
    shareFile: async (path, title = 'Share file') => {
      const file = await Filesystem.getUri({ path, directory: Directory.Documents });
      return Share.share({ title, url: file.uri, dialogTitle: title });
    }
  },
  device: { info: () => Device.getInfo(), id: () => Device.getId(), battery: () => Device.getBatteryInfo() },
  network: { status: () => Network.getStatus(), onChange: (callback) => Network.addListener('networkStatusChange', callback) },
  storage: {
    get: (key) => Preferences.get({ key }),
    set: (key, value) => Preferences.set({ key, value: String(value) }),
    remove: (key) => Preferences.remove({ key }),
    clear: () => Preferences.clear(),
    keys: () => Preferences.keys()
  },
  browser: { open: (url, options = {}) => Browser.open({ url, ...options }), close: () => Browser.close() },
  notifications: {
    requestPermissions: () => LocalNotifications.requestPermissions(),
    schedule: (notifications) => LocalNotifications.schedule({ notifications }),
    cancel: (ids) => LocalNotifications.cancel({ notifications: ids.map(id => ({ id })) }),
    pending: () => LocalNotifications.getPending()
  },
  statusBar: {
    show: () => StatusBar.show(),
    hide: () => StatusBar.hide(),
    light: () => StatusBar.setStyle({ style: Style.Light }),
    dark: () => StatusBar.setStyle({ style: Style.Dark }),
    background: (color) => StatusBar.setBackgroundColor({ color })
  },
  splash: { hide: () => SplashScreen.hide() },
  haptics: {
    impact: (style = 'medium') => Haptics.impact({ style: ({ light: ImpactStyle.Light, medium: ImpactStyle.Medium, heavy: ImpactStyle.Heavy })[style] || ImpactStyle.Medium }),
    vibrate: (duration = 300) => Haptics.vibrate({ duration }),
    notify: (type = 'success') => Haptics.notification({ type: ({ success: NotificationType.Success, warning: NotificationType.Warning, error: NotificationType.Error })[type] || NotificationType.Success }),
    selection: () => Haptics.selectionChanged()
  },
  bluetooth: {
    initialize: (options = {}) => BleClient.initialize({ androidNeverForLocation: true, ...options }),
    isEnabled: () => BleClient.isEnabled(),
    enable: () => BleClient.requestEnable(),
    disable: () => BleClient.disable(),
    onEnabledChange: (callback) => BleClient.startEnabledNotifications(callback),
    requestDevice: (options = {}) => BleClient.requestDevice(options),
    scan: (options, callback) => BleClient.requestLEScan(options || {}, callback),
    stopScan: () => BleClient.stopLEScan(),
    connect: (deviceId, onDisconnect) => BleClient.connect(deviceId, onDisconnect),
    disconnect: (deviceId) => BleClient.disconnect(deviceId),
    services: (deviceId) => BleClient.getServices(deviceId),
    read: (deviceId, service, characteristic) => BleClient.read(deviceId, service, characteristic),
    write: (deviceId, service, characteristic, value) => BleClient.write(deviceId, service, characteristic, value),
    writeWithoutResponse: (deviceId, service, characteristic, value) => BleClient.writeWithoutResponse(deviceId, service, characteristic, value)
  },
  app: {
    getInfo: () => App.getInfo(),
    getLaunchUrl: () => App.getLaunchUrl(),
    onUrl: (callback) => App.addListener('appUrlOpen', callback),
    onBack: (callback) => App.addListener('backButton', callback),
    exit: () => App.exitApp()
  }
};
window.BuilderNative = Object.freeze(native);
window.dispatchEvent(new CustomEvent('builder-native-ready', { detail: { platform: native.platform(), isNative: native.isNative() } }));
