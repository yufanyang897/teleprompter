/**
 * 真·全平台跨设备无线遥控 & 实体按键遥控模块
 * - Android App：内嵌手机局域网 HTTP 遥控服务（零外网依赖）
 * - iPhone / 浏览器端：WebRTC 点对点遥控 (PeerJS)！两部 iPhone 或手机+电脑扫码即可跨设备实时互控（不同网络也能连）！
 * - 硬件遥控：Android 音量键 / 蓝牙自拍杆 & 桌面键盘快捷键
 */
import QRCode from 'qrcode';
import { Peer } from 'peerjs';
import { NativeBridge, isAndroidNative } from './bridge.js';

function randomRoomId() {
  const chars = '23456789abcdefghjkmnpqrstuvwxyz';
  let out = 'xg';
  for (let i = 0; i < 6; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

export class RemoteController {
  constructor({ onCommand, onToast }) {
    this.onCommand = onCommand;
    this.onToast = onToast;
    this.serverRunning = false;
    this.serverUrl = '';
    this.bc = null;
    this.peer = null;
    this.conns = new Set();
    this.lastStatus = { playing: false, recording: false, speed: '1.5x', title: '星宫提词器' };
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

    // 蓝牙翻页器 / 桌面键盘快捷键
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
      // iPhone / Web：启动真·跨设备 WebRTC PeerJS 点对点主机
      const peerId = await this.startWebRTCHost();
      this.serverRunning = true;
      this.serverUrl = `${window.location.origin}${window.location.pathname}?remote=1&peer=${encodeURIComponent(peerId)}`;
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

  startWebRTCHost() {
    return new Promise((resolve) => {
      const roomId = randomRoomId();
      try {
        if (this.peer) {
          try { this.peer.destroy(); } catch {}
        }
        const peer = new Peer(roomId, { debug: 0 });
        this.peer = peer;
        let settled = false;
        const done = (id) => {
          if (settled) return;
          settled = true;
          resolve(id);
        };
        const timer = setTimeout(() => done(roomId), 4500);

        peer.on('open', (id) => {
          clearTimeout(timer);
          done(id);
        });
        peer.on('connection', (conn) => {
          this.conns.add(conn);
          this.onToast?.('📱 遥控手机已连接！');
          conn.on('open', () => {
            try { conn.send({ type: 'status', data: this.lastStatus }); } catch {}
          });
          conn.on('data', (msg) => {
            if (msg?.action) this.onCommand?.(msg.action);
          });
          conn.on('close', () => {
            this.conns.delete(conn);
          });
        });
        peer.on('error', () => {
          clearTimeout(timer);
          done(roomId);
        });
      } catch {
        resolve(roomId);
      }
    });
  }

  async stop() {
    this.serverRunning = false;
    if (isAndroidNative()) {
      await NativeBridge.stopRemoteServer();
    }
    if (this.peer) {
      try { this.peer.destroy(); } catch {}
      this.peer = null;
    }
    this.conns.clear();
    if (this.bc) {
      this.bc.close();
      this.bc = null;
    }
  }

  async syncStatus(status) {
    this.lastStatus = { ...this.lastStatus, ...status };
    if (isAndroidNative() && this.serverRunning) {
      await NativeBridge.updateRemoteStatus(this.lastStatus);
    }
    for (const conn of this.conns) {
      if (conn.open) {
        try { conn.send({ type: 'status', data: this.lastStatus }); } catch {}
      }
    }
  }

  async setHardwareKeys(enabled) {
    return await NativeBridge.setHardwareKeyControl(enabled);
  }
}

/**
 * 另一部手机扫码打开 ?remote=1&peer=xxx 时，自动渲染跨设备 WebRTC 遥控界面
 */
export function maybeRenderWebRemoteClient() {
  const params = new URLSearchParams(window.location.search);
  if (params.get('remote') !== '1') return false;

  const hostPeerId = params.get('peer') || '';
  const ch = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('xinggong_remote_v2') : null;

  document.body.innerHTML = `
    <div style="background:linear-gradient(180deg,#08081a,#0c0c1d);min-height:100vh;color:#fff;padding:24px;display:flex;flex-direction:column;align-items:center;justify-content:center;font-family:-apple-system,sans-serif">
      <div style="width:100%;max-width:360px">
        <h2 style="text-align:center;font-size:20px;font-weight:700;margin-bottom:8px">🎮 星宫提词器 · 无线遥控</h2>
        <div style="text-align:center;margin-bottom:20px">
          <span id="rcStatus" style="display:inline-flex;align-items:center;gap:6px;background:#1a1a32;border:1px solid rgba(255,255,255,.1);padding:6px 14px;border-radius:999px;font-size:12px;color:#fbbf24">⏳ 正在连接提词手机...</span>
        </div>
        <button id="rcPlayBtn" data-act="toggle" style="width:100%;padding:22px;border-radius:18px;border:none;background:linear-gradient(135deg,#447cff,#6366f1);color:#fff;font-size:19px;font-weight:700;margin-bottom:12px;cursor:pointer;box-shadow:0 8px 24px rgba(68,124,255,.35)">▶ 播放 / ⏸ 暂停</button>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:12px">
          <button data-act="prev" style="padding:17px;border-radius:14px;border:1px solid rgba(255,255,255,.1);background:#1a1a32;color:#fff;font-size:15px;font-weight:600;cursor:pointer">⬆ 上翻一句</button>
          <button data-act="next" style="padding:17px;border-radius:14px;border:1px solid rgba(255,255,255,.1);background:#1a1a32;color:#fff;font-size:15px;font-weight:600;cursor:pointer">⬇ 下翻一句</button>
          <button data-act="slower" style="padding:17px;border-radius:14px;border:1px solid rgba(255,255,255,.1);background:#1a1a32;color:#fff;font-size:15px;font-weight:600;cursor:pointer">🐢 减慢语速</button>
          <button data-act="faster" style="padding:17px;border-radius:14px;border:1px solid rgba(255,255,255,.1);background:#1a1a32;color:#fff;font-size:15px;font-weight:600;cursor:pointer">🚀 加快语速</button>
          <button data-act="fontDown" style="padding:17px;border-radius:14px;border:1px solid rgba(255,255,255,.1);background:#1a1a32;color:#fff;font-size:15px;font-weight:600;cursor:pointer">A- 缩小字号</button>
          <button data-act="fontUp" style="padding:17px;border-radius:14px;border:1px solid rgba(255,255,255,.1);background:#1a1a32;color:#fff;font-size:15px;font-weight:600;cursor:pointer">A+ 放大字号</button>
          <button data-act="reset" style="padding:17px;border-radius:14px;border:1px solid rgba(255,255,255,.1);background:#1a1a32;color:#fff;font-size:15px;font-weight:600;cursor:pointer">↺ 回到开头</button>
          <button data-act="mirror" style="padding:17px;border-radius:14px;border:1px solid rgba(255,255,255,.1);background:#1a1a32;color:#fff;font-size:15px;font-weight:600;cursor:pointer">🪞 镜像翻转</button>
        </div>
        <button data-act="recordToggle" style="width:100%;padding:17px;border-radius:14px;border:1px solid rgba(239,68,68,.4);background:rgba(239,68,68,.18);color:#f87171;font-size:15px;font-weight:700;cursor:pointer">🔴 开始 / 停止录制视频</button>
      </div>
    </div>`;

  const statusEl = document.getElementById('rcStatus');
  const playBtn = document.getElementById('rcPlayBtn');
  let activeConn = null;

  if (hostPeerId) {
    const clientPeer = new Peer(undefined, { debug: 0 });
    clientPeer.on('open', () => {
      const conn = clientPeer.connect(hostPeerId, { reliable: true });
      conn.on('open', () => {
        activeConn = conn;
        statusEl.style.color = '#34d399';
        statusEl.textContent = '🟢 已直连提词手机';
      });
      conn.on('data', (msg) => {
        if (msg?.type === 'status' && msg.data) {
          const d = msg.data;
          statusEl.textContent = `🟢 ${d.title || '提词器'} · ${d.playing ? '滚动中' : '已暂停'} · ${d.speed || ''}`;
          playBtn.textContent = d.playing ? '⏸ 暂停滚动' : '▶ 开始滚动';
        }
      });
      conn.on('close', () => {
        activeConn = null;
        statusEl.style.color = '#f87171';
        statusEl.textContent = '🔴 连接已断开，请刷新重连';
      });
    });
    clientPeer.on('error', () => {
      statusEl.style.color = '#f87171';
      statusEl.textContent = '⚠️ 未连上主机，请确认提词手机已开启遥控开关';
    });
  } else {
    statusEl.style.color = '#34d399';
    statusEl.textContent = '🟢 同机标签页遥控已就绪';
  }

  document.querySelectorAll('button[data-act]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const action = btn.getAttribute('data-act');
      if (activeConn && activeConn.open) {
        activeConn.send({ action });
      }
      ch?.postMessage({ action });
      if (navigator.vibrate) navigator.vibrate(15);
    });
  });

  return true;
}
