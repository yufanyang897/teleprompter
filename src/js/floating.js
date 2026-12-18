/**
 * 真·悬浮提词控制器（全平台真跨 App 悬浮）
 * - Android App：调用原生 FloatingTeleprompterService（SYSTEM_ALERT_WINDOW），浮于抖音/快手/剪映/相机上方
 * - iPhone Safari：Canvas -> Video 画中画 (PiP) + setInterval 后台保活驱动帧，切到抖音/快手/苹果相机后持续丝滑滚动不卡顿！
 * - 桌面 Chrome/Edge：Document PiP / Video PiP / 页内悬浮窗
 */
import { NativeBridge, isAndroidNative } from './bridge.js';

const SIZE_PRESETS = {
  sm: { widthDp: 270, heightDp: 150, label: '紧凑小窗' },
  md: { widthDp: 315, heightDp: 205, label: '标准竖屏' },
  lg: { widthDp: 345, heightDp: 270, label: '大号清晰' },
  wide: { widthDp: 360, heightDp: 165, label: '直播宽条' },
};

function isIOSDevice() {
  return /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

export class FloatingController {
  constructor({ onToast }) {
    this.onToast = onToast;
    this.scriptText = '';
    this.sizeKey = 'md';
    this.isRunning = false;
    this.webPlaying = false;
    this.webOffset = 0;
    this.webAnimId = null;
    this.pipWin = null;
    this.textColor = '#ffffff';

    // iPhone / 浏览器 Canvas Video 画中画悬浮状态（使用 setInterval 防后台挂起）
    this.vpipCanvas = null;
    this.vpipCtx = null;
    this.vpipVideo = null;
    this.vpipTimerId = null;
    this.vpipLastMs = 0;
    this.vpipPlaying = false;
    this.vpipOffset = 0;
    this.vpipLines = [];
  }

  setScript(text) {
    this.scriptText = text || '';
    const display = document.getElementById('floatTextDisplay');
    if (display) display.textContent = this.scriptText || '请先选择一条台词';
    if (isAndroidNative() && this.isRunning) {
      NativeBridge.updateFloating({ text: this.scriptText });
    }
    if (this.vpipCanvas) {
      this.rebuildVpipLines();
    }
  }

  setTextColor(hex) {
    this.textColor = hex || '#ffffff';
    const preview = document.getElementById('floatTextDisplay');
    if (preview) preview.style.color = this.textColor;
    if (isAndroidNative() && this.isRunning) {
      NativeBridge.updateFloating({ textColor: this.textColor });
    }
  }

  setSizePreset(key) {
    if (!SIZE_PRESETS[key]) return;
    this.sizeKey = key;
    const badge = document.getElementById('floatSizeLabel');
    if (badge) badge.textContent = SIZE_PRESETS[key].label;
    this.onToast?.(`📐 悬浮窗大小：${SIZE_PRESETS[key].label}`);
  }

  getConfig() {
    const preset = SIZE_PRESETS[this.sizeKey] || SIZE_PRESETS.md;
    return {
      text: this.scriptText || '请先选择一条台词',
      fontSize: parseFloat(document.getElementById('floatFontSize')?.value || '18'),
      speed: parseFloat(document.getElementById('floatSpeed')?.value || '1.5'),
      opacity: parseInt(document.getElementById('floatOpacity')?.value || '78', 10),
      widthDp: preset.widthDp,
      heightDp: preset.heightDp,
      mirror: Boolean(document.getElementById('floatMirrorChk')?.checked),
      autoPlay: true,
      textColor: this.textColor,
    };
  }

  async refreshPermissionBadge() {
    const el = document.getElementById('floatPermStatus');
    const btn = document.getElementById('btnRequestOverlay');
    if (!el) return;
    if (!isAndroidNative()) {
      if (btn) btn.classList.add('hidden');
      if (isIOSDevice()) {
        el.textContent = '🍎 iPhone 画中画保活悬浮：切到抖音/快手/相机也能持续滚动';
        el.className = 'text-[11px] text-emerald-400';
      } else {
        el.textContent = '🌐 浏览器画中画模式：支持跨窗口悬浮提词';
        el.className = 'text-[11px] text-[#60a5fa]';
      }
      return;
    }
    if (btn) btn.classList.remove('hidden');
    const { granted } = await NativeBridge.checkOverlayPermission();
    if (granted) {
      el.textContent = '✅ 系统悬浮窗权限已授予，可浮于任意 App 上方';
      el.className = 'text-[11px] text-emerald-400';
    } else {
      el.textContent = '⚠️ 尚未授予「悬浮窗权限」，点击开启悬浮将自动跳转授权';
      el.className = 'text-[11px] text-amber-400';
    }
  }

  async toggleStartStop() {
    if (this.isRunning) {
      await this.stop();
    } else {
      await this.start();
    }
  }

  async start() {
    const cfg = this.getConfig();

    if (isAndroidNative()) {
      const perm = await NativeBridge.checkOverlayPermission();
      if (!perm.granted) {
        this.onToast?.('🔐 请在系统设置中开启「星宫提词器」的悬浮窗权限，开启后返回即可');
        await NativeBridge.requestOverlayPermission();
        return false;
      }
      const res = await NativeBridge.startFloating(cfg);
      if (res?.started) {
        this.isRunning = true;
        this.updateStartBtn();
        this.onToast?.('🫧 系统悬浮提词窗已启动！现在可以切到抖音/快手/相机拍摄了');
        return true;
      }
      this.onToast?.('⚠️ 启动悬浮窗失败，请检查权限');
      return false;
    }

    if (!isIOSDevice() && window.documentPictureInPicture?.requestWindow) {
      try {
        await this.openDocumentPiP(cfg);
        this.isRunning = true;
        this.updateStartBtn();
        return true;
      } catch {}
    }

    try {
      const pipOk = await this.openCanvasVideoPiP(cfg);
      if (pipOk) {
        this.isRunning = true;
        this.updateStartBtn();
        this.onToast?.('🍎 画中画悬浮已开启！直接切回桌面打开抖音/相机，点画中画暂停键可控制滚动');
        return true;
      }
    } catch (err) {
      console.warn('Video PiP fallback:', err);
    }

    this.openWebFallbackWindow(cfg);
    this.isRunning = true;
    this.updateStartBtn();
    return true;
  }

  async stop() {
    this.isRunning = false;
    if (isAndroidNative()) {
      await NativeBridge.stopFloating();
    }
    if (this.pipWin) {
      try { this.pipWin.close(); } catch {}
      this.pipWin = null;
    }
    this.stopCanvasVideoPiP();

    this.webPlaying = false;
    if (this.webAnimId) {
      cancelAnimationFrame(this.webAnimId);
      this.webAnimId = null;
    }
    const win = document.getElementById('floatingWindow');
    if (win) win.classList.add('hidden');
    this.updateStartBtn();
    this.onToast?.('已关闭悬浮提词窗');
  }

  /**
   * 遥控器直接操控悬浮窗（同时支持 Android 原生悬浮窗和 iPhone 画中画悬浮窗！）
   */
  handleRemoteAction(action) {
    if (isAndroidNative()) {
      NativeBridge.controlFloating(action);
      return;
    }
    if (this.vpipCanvas) {
      if (action === 'toggle') this.vpipPlaying = !this.vpipPlaying;
      else if (action === 'play') this.vpipPlaying = true;
      else if (action === 'pause') this.vpipPlaying = false;
      else if (action === 'reset') this.vpipOffset = 0;
      else if (action === 'prev') this.vpipOffset = Math.max(0, this.vpipOffset - 120);
      else if (action === 'next') this.vpipOffset += 120;
      else if (action === 'faster' || action === 'slower') {
        const el = document.getElementById('floatSpeed');
        if (el) {
          const d = action === 'faster' ? 0.2 : -0.2;
          el.value = String(Math.max(0.4, Math.min(4.5, Math.round((parseFloat(el.value) + d) * 10) / 10)));
          this.syncLiveConfig();
        }
      } else if (action === 'mirror') {
        const chk = document.getElementById('floatMirrorChk');
        if (chk) { chk.checked = !chk.checked; this.syncLiveConfig(); }
      }
    }
  }

  async syncLiveConfig() {
    const cfg = this.getConfig();
    const preview = document.getElementById('floatTextDisplay');
    if (preview) {
      preview.style.fontSize = `${cfg.fontSize}px`;
      preview.style.color = this.textColor;
    }
    const speedVal = document.getElementById('floatSpeedVal');
    const fontVal = document.getElementById('floatFontVal');
    const opVal = document.getElementById('floatOpacityVal');
    if (speedVal) speedVal.textContent = `${cfg.speed}x`;
    if (fontVal) fontVal.textContent = `${cfg.fontSize}px`;
    if (opVal) opVal.textContent = `${cfg.opacity}%`;

    if (this.vpipCanvas) {
      this.rebuildVpipLines();
    }
    if (isAndroidNative() && this.isRunning) {
      await NativeBridge.updateFloating({
        fontSize: cfg.fontSize,
        speed: cfg.speed,
        opacity: cfg.opacity,
        mirror: cfg.mirror,
      });
    }
  }

  async launchCompanionApp(appKey) {
    if (!this.isRunning) {
      const ok = await this.start();
      if (!ok) return;
    }
    const res = await NativeBridge.launchExternalApp(appKey);
    if (!res?.launched) {
      this.onToast?.('💡 请直接手动切到抖音 / 快手 / 相机，画中画悬浮窗会保持置顶');
    }
  }

  updateStartBtn() {
    const btn = document.getElementById('floatStartBtn');
    if (!btn) return;
    btn.textContent = this.isRunning ? '⏹ 关闭悬浮窗' : '🫧 开始悬浮提词';
  }

  // ==================== iPhone Safari 后台保活画中画悬浮提词 ====================

  rebuildVpipLines() {
    if (!this.vpipCtx || !this.vpipCanvas) return;
    const cfg = this.getConfig();
    const cw = this.vpipCanvas.width;
    const fontPx = Math.round(cfg.fontSize * 1.9);
    const maxW = cw - 56;
    this.vpipCtx.font = `600 ${fontPx}px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif`;

    const paragraphs = String(cfg.text || '请先选择台词').split('\n');
    const lines = [];
    for (const para of paragraphs) {
      if (!para) {
        lines.push('');
        continue;
      }
      let cur = '';
      for (const ch of para) {
        const next = cur + ch;
        if (this.vpipCtx.measureText(next).width > maxW && cur) {
          lines.push(cur);
          cur = ch;
        } else {
          cur = next;
        }
      }
      if (cur) lines.push(cur);
    }
    this.vpipLines = lines;
  }

  async openCanvasVideoPiP(cfg) {
    if (!HTMLCanvasElement.prototype.captureStream) return false;

    this.stopCanvasVideoPiP();

    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 340;
    this.vpipCanvas = canvas;
    this.vpipCtx = canvas.getContext('2d');
    this.vpipOffset = 0;
    this.vpipPlaying = true;
    this.rebuildVpipLines();

    // 先画首帧确保视频轨道立刻有效
    this.drawVpipFrame(0);

    const stream = canvas.captureStream(30);
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.setAttribute('playsinline', '');
    video.setAttribute('webkit-playsinline', '');
    video.style.cssText = 'position:fixed;width:4px;height:4px;opacity:0.01;pointer-events:none;bottom:0;right:0';
    video.srcObject = stream;
    document.body.appendChild(video);
    this.vpipVideo = video;

    video.addEventListener('pause', () => {
      this.vpipPlaying = false;
    });
    video.addEventListener('play', () => {
      this.vpipPlaying = true;
      this.vpipLastMs = Date.now();
    });
    video.addEventListener('leavepictureinpicture', () => {
      this.isRunning = false;
      this.stopCanvasVideoPiP();
      this.updateStartBtn();
    });
    video.addEventListener('webkitpresentationmodechanged', () => {
      if (video.webkitPresentationMode !== 'picture-in-picture' && this.isRunning) {
        this.isRunning = false;
        this.stopCanvasVideoPiP();
        this.updateStartBtn();
      }
    });

    // 关键修复：使用 setInterval(33ms) 驱动 Canvas 刷新，避免 iPhone 切到抖音/相机后 rAF 被后台挂起导致停滚！
    this.vpipLastMs = Date.now();
    this.vpipTimerId = setInterval(() => {
      if (!this.vpipCanvas) return;
      const now = Date.now();
      const dt = Math.min(0.25, Math.max(0, (now - this.vpipLastMs) / 1000));
      this.vpipLastMs = now;
      this.drawVpipFrame(dt);
    }, 33);

    await video.play();

    if (typeof video.webkitSetPresentationMode === 'function' &&
        typeof video.webkitSupportsPresentationMode === 'function' &&
        video.webkitSupportsPresentationMode('picture-in-picture')) {
      video.webkitSetPresentationMode('picture-in-picture');
      return true;
    }

    if (document.pictureInPictureEnabled && typeof video.requestPictureInPicture === 'function') {
      await video.requestPictureInPicture();
      return true;
    }

    this.stopCanvasVideoPiP();
    return false;
  }

  drawVpipFrame(dt) {
    const ctx = this.vpipCtx;
    const canvas = this.vpipCanvas;
    if (!ctx || !canvas) return;
    const cw = canvas.width;
    const ch = canvas.height;
    const cfg = this.getConfig();
    const fontPx = Math.round(cfg.fontSize * 1.9);
    const lineH = Math.round(fontPx * 1.48);

    if (this.vpipPlaying && dt > 0) {
      this.vpipOffset += cfg.speed * 52 * dt;
      const maxScroll = Math.max(0, this.vpipLines.length * lineH + 100);
      if (this.vpipOffset > maxScroll) this.vpipOffset = 0;
    }

    ctx.fillStyle = '#090b1a';
    ctx.fillRect(0, 0, cw, ch);

    const guideY = Math.round(ch * 0.34);
    ctx.fillStyle = 'rgba(68, 124, 255, 0.55)';
    ctx.fillRect(18, guideY, cw - 36, 2);

    ctx.save();
    if (cfg.mirror) {
      ctx.translate(cw, 0);
      ctx.scale(-1, 1);
    }
    ctx.font = `600 ${fontPx}px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';

    const startY = guideY + 12 - this.vpipOffset;
    for (let i = 0; i < this.vpipLines.length; i++) {
      const y = startY + i * lineH;
      if (y < -lineH || y > ch + lineH) continue;
      const dist = Math.abs(y - guideY);
      ctx.globalAlpha = dist < lineH * 0.9 ? 1 : 0.65;
      ctx.fillStyle = this.textColor || '#ffffff';
      ctx.fillText(this.vpipLines[i], cw / 2, y);
    }
    ctx.globalAlpha = 1;
    ctx.restore();

    const topG = ctx.createLinearGradient(0, 0, 0, 46);
    topG.addColorStop(0, 'rgba(9,11,26,0.95)');
    topG.addColorStop(1, 'rgba(9,11,26,0)');
    ctx.fillStyle = topG;
    ctx.fillRect(0, 0, cw, 46);

    const botG = ctx.createLinearGradient(0, ch - 46, 0, ch);
    botG.addColorStop(0, 'rgba(9,11,26,0)');
    botG.addColorStop(1, 'rgba(9,11,26,0.95)');
    ctx.fillStyle = botG;
    ctx.fillRect(0, ch - 46, cw, 46);
  }

  stopCanvasVideoPiP() {
    this.vpipPlaying = false;
    if (this.vpipTimerId) {
      clearInterval(this.vpipTimerId);
      this.vpipTimerId = null;
    }
    if (document.pictureInPictureElement && document.pictureInPictureElement === this.vpipVideo) {
      document.exitPictureInPicture().catch(() => {});
    }
    if (this.vpipVideo) {
      try {
        if (typeof this.vpipVideo.webkitSetPresentationMode === 'function' &&
            this.vpipVideo.webkitPresentationMode === 'picture-in-picture') {
          this.vpipVideo.webkitSetPresentationMode('inline');
        }
        this.vpipVideo.pause();
        this.vpipVideo.srcObject?.getTracks()?.forEach((t) => t.stop());
        this.vpipVideo.remove();
      } catch {}
      this.vpipVideo = null;
    }
    this.vpipCanvas = null;
    this.vpipCtx = null;
  }

  async openDocumentPiP(cfg) {
    const pip = await window.documentPictureInPicture.requestWindow({
      width: 340,
      height: 230,
    });
    this.pipWin = pip;
    pip.document.body.style.cssText =
      'margin:0;background:#0a0a1e;color:#fff;font-family:-apple-system,sans-serif;display:flex;flex-direction:column;height:100vh;overflow:hidden';
    pip.document.body.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;padding:6px 10px;background:#16162e;font-size:12px">
        <span>🫧 星宫悬浮提词</span>
        <div style="display:flex;gap:8px">
          <button id="pp" style="background:#447cff;color:#fff;border:none;border-radius:6px;padding:3px 10px;cursor:pointer">⏸</button>
          <button id="rs" style="background:#262646;color:#fff;border:none;border-radius:6px;padding:3px 8px;cursor:pointer">↺</button>
        </div>
      </div>
      <div id="sc" style="flex:1;overflow:auto;padding:14px;font-size:${cfg.fontSize}px;color:${this.textColor};line-height:1.5;white-space:pre-wrap"></div>`;
    const sc = pip.document.getElementById('sc');
    sc.textContent = cfg.text;
    let playing = true;
    let pos = 0;
    let last = Date.now();
    const timer = setInterval(() => {
      if (pip.closed) { clearInterval(timer); return; }
      const now = Date.now();
      if (playing) {
        pos += ((now - last) / 1000) * cfg.speed * 35;
        sc.scrollTop = pos;
      }
      last = now;
    }, 33);
    pip.document.getElementById('pp').onclick = (e) => {
      playing = !playing;
      e.target.textContent = playing ? '⏸' : '▶';
      if (playing) { pos = sc.scrollTop; last = Date.now(); }
    };
    pip.document.getElementById('rs').onclick = () => {
      pos = 0;
      sc.scrollTop = 0;
    };
    pip.addEventListener('pagehide', () => {
      clearInterval(timer);
      this.isRunning = false;
      this.pipWin = null;
      this.updateStartBtn();
    });
  }

  openWebFallbackWindow(cfg) {
    const win = document.getElementById('floatingWindow');
    const textEl = document.getElementById('floatWinText');
    if (!win || !textEl) return;
    textEl.style.fontSize = `${cfg.fontSize}px`;
    textEl.style.color = this.textColor;
    textEl.textContent = cfg.text;
    win.style.height = `${cfg.heightDp}px`;
    win.classList.remove('hidden');
    this.webPlaying = true;
    this.webOffset = 0;
    let last = performance.now();
    const step = (ts) => {
      if (!this.webPlaying) return;
      this.webOffset += ((ts - last) / 1000) * cfg.speed * 32;
      last = ts;
      textEl.scrollTop = this.webOffset;
      this.webAnimId = requestAnimationFrame(step);
    };
    this.webAnimId = requestAnimationFrame(step);

    const header = document.getElementById('floatWinHeader');
    if (header) {
      header.onpointerdown = (e) => {
        e.preventDefault();
        const sx = e.clientX;
        const sy = e.clientY;
        const sl = win.offsetLeft;
        const st = win.offsetTop;
        const onMove = (ev) => {
          win.style.left = `${sl + ev.clientX - sx}px`;
          win.style.top = `${Math.max(10, st + ev.clientY - sy)}px`;
          win.style.right = 'auto';
        };
        const onUp = () => {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
      };
    }
  }
}
