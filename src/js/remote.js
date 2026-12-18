/**
 * 真·跨设备无线遥控 & 实体按键遥控模块
 * - Android 端：启动手机内嵌 HTTP 局域网遥控服务，离线生成本地二维码，另一部手机扫码即可真实控制提词器
 * - 浏览器端：支持 BroadcastChannel 同机多标签页遥控 + 本地二维码
 * - 硬件遥控：Android 音量键 / 蓝牙自拍杆 & 桌面键盘快捷键
 */
import QRCode from 'qrcode';
import { NativeBridge, isAndroidNative } from './bridge.js';

export class RemoteController {
  constructor({ onCommand, onToast }) {
    this.onCommand = onCommand;
    this.onToast = onToast;
    this.serverRunning = false;
    this.serverUrl = '';
    this.bc = null;
    this.nativeCmdSub = null;
    this.nativeKeySub = null;
  }

  async initListeners() {
    if (isAndroidNative()) {
      this.nativeCmdSub = await NativeBridge.addRemoteCommandListener((ev) => {
        if (ev?.action) this.onCommand?.(ev.action);
      });
      this.nativeKeySub = await NativeBridge.addHardwareKeyListener((ev) => {
        if (ev?.action) this.onCommand?.(ev.action);
      });
    }

    // 桌面键盘快捷键支持（蓝牙翻页器/键盘常用按键）
    window.addEventListener('keydown', (e) => {
      const tag = (e.target?.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
      if (e.code === 'Space') {
        e.preventDefault();
        this.onCommand?.('toggle');
      } else if (e.code === 'ArrowUp' || e.code === 'PageUp') {
        e.preventDefault();
        this.onCommand?.('prev');
      } else if (e.code === 'ArrowDown' || e.code === 'PageDown') {
        e.preventDefault();
        this.onCommand?.('next');
      } else if (e.code === 'ArrowRight') {
        this.onCommand?.('faster');
      } else if (e.code === 'ArrowLeft') {
        this.onCommand?.('slower');
      }
    });
  }

  async start(canvasEl) {
    if (isAndroidNative()) {
      const info = await NativeBridge.startRemoteServer(8765);
      this.serverRunning = Boolean(info?.running);
      this.serverUrl = info?.url || '';
    } else {
      this.serverRunning = true;
      this.serverUrl = `${window.location.origin}${window.location.pathname}?remote=1`;
      if (!this.bc && typeof BroadcastChannel !== 'undefined') {
        this.bc = new BroadcastChannel('xinggong_remote_v2');
        this.bc.onmessage = (ev) => {
          if (ev.data?.action) this.onCommand?.(ev.data.action);
        };
      }
    }

    if (canvasEl && this.serverUrl) {
      await QRCode.toCanvas(canvasEl, this.serverUrl, {
        width: 176,
        margin: 2,
        color: { dark: '#0a0a1e', light: '#ffffff' },
      });
    }
    return { running: this.serverRunning, url: this.serverUrl };
  }

  async stop() {
    this.serverRunning = false;
    if (isAndroidNative()) {
      await NativeBridge.stopRemoteServer();
    }
    if (this.bc) {
      this.bc.close();
      this.bc = null;
    }
  }

  async syncStatus(status) {
    if (isAndroidNative() && this.serverRunning) {
      await NativeBridge.updateRemoteStatus(status);
    }
  }

  async setHardwareKeys(enabled) {
    return await NativeBridge.setHardwareKeyControl(enabled);
  }
}

/**
 * 如果浏览器打开了 ?remote=1，渲染独立遥控端页面（用于 Web 模式测试）
 */
export function maybeRenderWebRemoteClient() {
  if (!window.location.search.includes('remote=1')) return false;
  const ch = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('xinggong_remote_v2') : null;
  document.body.innerHTML = `
    <div style="background:linear-gradient(180deg,#08081a,#0c0c1d);min-height:100vh;color:#fff;padding:24px;display:flex;flex-direction:column;align-items:center;justify-content:center;font-family:-apple-system,sans-serif">
      <div style="width:100%;max-width:360px">
        <h2 style="text-align:center;font-size:20px;font-weight:700;margin-bottom:6px">🎮 星宫提词器 · 遥控端</h2>
        <p style="text-align:center;font-size:12px;color:rgba(255,255,255,.45);margin-bottom:20px">实时控制主提词页面</p>
        <button data-act="toggle" style="width:100%;padding:20px;border-radius:18px;border:none;background:linear-gradient(135deg,#447cff,#6366f1);color:#fff;font-size:18px;font-weight:700;margin-bottom:12px;cursor:pointer">▶ 播放 / ⏸ 暂停</button>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:12px">
          <button data-act="prev" style="padding:16px;border-radius:14px;border:1px solid rgba(255,255,255,.1);background:#1a1a32;color:#fff;font-size:15px;cursor:pointer">⬆ 上翻</button>
          <button data-act="next" style="padding:16px;border-radius:14px;border:1px solid rgba(255,255,255,.1);background:#1a1a32;color:#fff;font-size:15px;cursor:pointer">⬇ 下翻</button>
          <button data-act="slower" style="padding:16px;border-radius:14px;border:1px solid rgba(255,255,255,.1);background:#1a1a32;color:#fff;font-size:15px;cursor:pointer">🐢 减速</button>
          <button data-act="faster" style="padding:16px;border-radius:14px;border:1px solid rgba(255,255,255,.1);background:#1a1a32;color:#fff;font-size:15px;cursor:pointer">🚀 加速</button>
          <button data-act="reset" style="padding:16px;border-radius:14px;border:1px solid rgba(255,255,255,.1);background:#1a1a32;color:#fff;font-size:15px;cursor:pointer">↺ 重置</button>
          <button data-act="mirror" style="padding:16px;border-radius:14px;border:1px solid rgba(255,255,255,.1);background:#1a1a32;color:#fff;font-size:15px;cursor:pointer">🪞 镜像</button>
        </div>
        <button data-act="recordToggle" style="width:100%;padding:16px;border-radius:14px;border:1px solid rgba(239,68,68,.4);background:rgba(239,68,68,.18);color:#f87171;font-size:15px;font-weight:600;cursor:pointer">🔴 开始 / 停止录制</button>
      </div>
    </div>`;
  document.querySelectorAll('button[data-act]').forEach((btn) => {
    btn.addEventListener('click', () => {
      ch?.postMessage({ action: btn.getAttribute('data-act') });
    });
  });
  return true;
}
