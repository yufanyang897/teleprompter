/**
 * 原生 Android Capacitor 桥接层（在浏览器环境下自动平滑降级）
 */
import { Capacitor, registerPlugin } from '@capacitor/core';

const TeleprompterNative = registerPlugin('TeleprompterNative');
const RemoteServer = registerPlugin('RemoteServer');

export function isAndroidNative() {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
}

export function isNativeApp() {
  return Capacitor.isNativePlatform();
}

export const NativeBridge = {
  // ---- 权限 ----
  async requestMediaPermissions() {
    if (!isAndroidNative()) return { granted: true };
    try {
      return await TeleprompterNative.requestMediaPermissions();
    } catch {
      return { granted: false };
    }
  },

  async checkOverlayPermission() {
    if (!isAndroidNative()) return { granted: true };
    try {
      return await TeleprompterNative.checkOverlayPermission();
    } catch {
      return { granted: false };
    }
  },

  async requestOverlayPermission() {
    if (!isAndroidNative()) return { opened: false };
    return await TeleprompterNative.requestOverlayPermission();
  },

  // ---- 真·Android 系统悬浮窗 ----
  async startFloating(opts) {
    if (!isAndroidNative()) return { started: false, fallbackWeb: true };
    return await TeleprompterNative.startFloating(opts);
  },

  async updateFloating(opts) {
    if (!isAndroidNative()) return;
    try {
      await TeleprompterNative.updateFloating(opts);
    } catch {}
  },

  async controlFloating(action) {
    if (!isAndroidNative()) return;
    try {
      await TeleprompterNative.controlFloating({ action });
    } catch {}
  },

  async stopFloating() {
    if (!isAndroidNative()) return;
    try {
      await TeleprompterNative.stopFloating();
    } catch {}
  },

  async isFloatingRunning() {
    if (!isAndroidNative()) return { running: false };
    try {
      return await TeleprompterNative.isFloatingRunning();
    } catch {
      return { running: false };
    }
  },

  // ---- 拉起外部拍摄 App ----
  async launchExternalApp(app) {
    if (!isAndroidNative()) {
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

  // ---- 原生连续语音识别 ----
  async startSpeechRecognition(lang = 'zh-CN') {
    if (!isAndroidNative()) return { started: false, fallbackWeb: true };
    return await TeleprompterNative.startSpeechRecognition({ lang });
  },

  async stopSpeechRecognition() {
    if (!isAndroidNative()) return;
    try {
      await TeleprompterNative.stopSpeechRecognition();
    } catch {}
  },

  addSpeechListener(eventName, cb) {
    if (!isAndroidNative()) return { remove: () => {} };
    return TeleprompterNative.addListener(eventName, cb);
  },

  // ---- 原生离线 TTS 合成 WAV ----
  async synthesizeNativeTts(text, rate = 1.0) {
    if (!isAndroidNative()) throw new Error('仅 Android App 支持原生离线语音文件合成');
    return await TeleprompterNative.synthesizeNativeTts({ text, rate });
  },

  // ---- 保存视频到系统相册（Android MediaStore / iPhone 分享面板「存储视频」 / 浏览器下载） ----
  async saveVideoToGallery(blob, filename) {
    if (!isAndroidNative()) {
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
      mimeType: blob.type || 'video/webm',
    });
  },

  // ---- 硬件按键（音量键/蓝牙自拍杆） ----
  async setHardwareKeyControl(enabled) {
    if (!isAndroidNative()) return { enabled };
    return await TeleprompterNative.setHardwareKeyControl({ enabled });
  },

  addHardwareKeyListener(cb) {
    if (!isAndroidNative()) return { remove: () => {} };
    return TeleprompterNative.addListener('hardwareKey', cb);
  },

  // ---- 内嵌局域网遥控 HTTP 服务器 ----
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
