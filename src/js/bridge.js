/**
 * 原生 Capacitor 桥接层（同时支持 Android 原生插件 & iOS 原生 Swift 插件，在浏览器环境自动降级）
 */
import { Capacitor, registerPlugin } from '@capacitor/core';

const TeleprompterNative = registerPlugin('TeleprompterNative');
const RemoteServer = registerPlugin('RemoteServer');

export function isAndroidNative() {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
}

export function isIOSNative() {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'ios';
}

export function isNativeApp() {
  return Capacitor.isNativePlatform();
}

export const NativeBridge = {
  // ---- 权限（Android + iOS 原生） ----
  async requestMediaPermissions() {
    if (!isNativeApp()) return { granted: true };
    try {
      return await TeleprompterNative.requestMediaPermissions();
    } catch {
      return { granted: false };
    }
  },

  async checkOverlayPermission() {
    if (!isNativeApp()) return { granted: true };
    try {
      return await TeleprompterNative.checkOverlayPermission();
    } catch {
      return { granted: false };
    }
  },

  async requestOverlayPermission() {
    if (!isNativeApp()) return { opened: false };
    return await TeleprompterNative.requestOverlayPermission();
  },

  // ---- 真·原生悬浮窗（Android SYSTEM_ALERT_WINDOW / iOS AVPictureInPictureController） ----
  async startFloating(opts) {
    if (!isNativeApp()) return { started: false, fallbackWeb: true };
    return await TeleprompterNative.startFloating(opts);
  },

  async updateFloating(opts) {
    if (!isNativeApp()) return;
    try {
      await TeleprompterNative.updateFloating(opts);
    } catch {}
  },

  async controlFloating(action) {
    if (!isNativeApp()) return;
    try {
      await TeleprompterNative.controlFloating({ action });
    } catch {}
  },

  async stopFloating() {
    if (!isNativeApp()) return;
    try {
      await TeleprompterNative.stopFloating();
    } catch {}
  },

  async isFloatingRunning() {
    if (!isNativeApp()) return { running: false };
    try {
      return await TeleprompterNative.isFloatingRunning();
    } catch {
      return { running: false };
    }
  },

  // ---- 拉起外部拍摄 App ----
  async launchExternalApp(app) {
    if (!isNativeApp()) {
      const schemes = {
        douyin: 'snssdk1128://',
        kuaishou: 'kwai://',
        cut: 'jianying://',
        xhs: 'xhsdiscover://',
        bilibili: 'bilibili://',
      };
      if (schemes[app]) window.location.href = schemes[app];
      return { launched: Boolean(schemes[app]) };
    }
    return await TeleprompterNative.launchExternalApp({ app });
  },

  // ---- 原生连续语音识别（Android SpeechRecognizer / iOS SFSpeechRecognizer） ----
  async startSpeechRecognition(lang = 'zh-CN') {
    if (!isNativeApp()) return { started: false, fallbackWeb: true };
    return await TeleprompterNative.startSpeechRecognition({ lang });
  },

  async stopSpeechRecognition() {
    if (!isNativeApp()) return;
    try {
      await TeleprompterNative.stopSpeechRecognition();
    } catch {}
  },

  addSpeechListener(eventName, cb) {
    if (!isNativeApp()) return { remove: () => {} };
    return TeleprompterNative.addListener(eventName, cb);
  },

  // ---- 原生离线 TTS 合成真实音频 WAV ----
  async synthesizeNativeTts(text, rate = 1.0) {
    if (!isNativeApp()) throw new Error('仅原生 App 支持离线语音文件合成');
    return await TeleprompterNative.synthesizeNativeTts({ text, rate });
  },

  // ---- 保存视频到系统相册（Android MediaStore / iOS PHPhotoLibrary / iPhone Safari 分享面板） ----
  async saveVideoToGallery(blob, filename) {
    if (!isNativeApp()) {
      const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
      if (isIOS && navigator.share && navigator.canShare) {
        try {
          const mime = blob.type || (filename.endsWith('.mp4') ? 'video/mp4' : 'video/webm');
          const file = new File([blob], filename, { type: mime });
          if (navigator.canShare({ files: [file] })) {
            await navigator.share({ files: [file], title: filename });
            return { saved: true, path: 'iPhone 分享菜单（点击「存储视频」存入相册）' };
          }
        } catch (err) {
          if (err?.name === 'AbortError') return { saved: false, path: '已取消' };
        }
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 3000);
      return { saved: true, path: filename };
    }
    const base64 = await blobToBase64(blob);
    return await TeleprompterNative.saveVideoToGallery({
      base64,
      filename,
      mimeType: blob.type || 'video/mp4',
    });
  },

  // ---- Android 硬件按键遥控 ----
  async setHardwareKeyControl(enabled) {
    if (!isAndroidNative()) return { enabled };
    return await TeleprompterNative.setHardwareKeyControl({ enabled });
  },

  addHardwareKeyListener(cb) {
    if (!isAndroidNative()) return { remove: () => {} };
    return TeleprompterNative.addListener('hardwareKey', cb);
  },

  // ---- Android 内嵌局域网遥控 HTTP 服务器（iOS/Web 自动走 PeerJS WebRTC 点对点遥控） ----
  async startRemoteServer(port = 8765) {
    if (!isAndroidNative()) return { running: false, fallbackWeb: true };
    return await RemoteServer.startServer({ port });
  },

  async stopRemoteServer() {
    if (!isAndroidNative()) return;
    try {
      await RemoteServer.stopServer();
    } catch {}
  },

  async updateRemoteStatus(status) {
    if (!isAndroidNative()) return;
    try {
      await RemoteServer.updateStatus(status);
    } catch {}
  },

  addRemoteCommandListener(cb) {
    if (!isAndroidNative()) return { remove: () => {} };
    return RemoteServer.addListener('remoteCommand', cb);
  },
};

export function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const res = String(reader.result || '');
      const idx = res.indexOf(',');
      resolve(idx >= 0 ? res.slice(idx + 1) : res);
    };
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

export function base64ToBlob(base64, mimeType = 'audio/wav') {
  const binStr = atob(base64);
  const len = binStr.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = binStr.charCodeAt(i);
  return new Blob([bytes], { type: mimeType });
}
