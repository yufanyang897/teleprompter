/**
 * 真·悬浮提词控制器（全平台真跨 App 悬浮）
 * - Android App：调用原生 FloatingTeleprompterService（SYSTEM_ALERT_WINDOW），浮于抖音/快手/剪映/相机上方
 * - iPhone Safari：采用业界标准 Canvas -> Video 画中画 (Picture-in-Picture) 方案！开启后可直接切去抖音/快手/iPhone相机，悬浮窗持续置顶滚动，点画中画自带播放/暂停键即可控制滚动！
 * - 桌面 Chrome/Edge：支持 Document Picture-in-Picture 或 Video PiP 跨窗口悬浮，否则降级页内悬浮窗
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

    // iPhone / 浏览器 Canvas Video 画中画悬浮状态
    this.vpipCanvas = null;
    this.vpipCtx = null;
    this.vpipVideo = null;
    this.vpipAnimId = null;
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
        el.textContent = '🍎 iPhone 画中画悬浮模式：开启后可浮于抖音/快手/相机上方';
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

    // 1. Android 原生系统悬浮窗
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

    // 2. 桌面 Chrome/Edge 优先用 Document Picture-in-Picture
    if (!isIOSDevice() && window.documentPictureInPicture?.requestWindow) {
      try {
        await this.openDocumentPiP(cfg);
        this.isRunning = true;
        this.updateStartBtn();
        return true;
      } catch {}
    }

    // 3. iPhone Safari & 通用浏览器：真·Video 画中画 (PiP) 跨 App 悬浮提词！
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

    // 4. 最后兜底：页内可拖拽浮窗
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

  async syncLiveConfig() {
    const cfg = this.getConfig();
    const preview = document.getElementById('floatTextDisplay');
    if (preview) preview.style.fontSize = `${cfg.fontSize}px`;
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

  // ==================== iPhone Safari 真·画中画悬浮提词 ====================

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

    // 先画首帧，确保视频流有画面
    this.drawVpipFrame(0);

    const stream = canvas.captureStream(30);
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.setAttribute('playsinline', '');
    video.setAttribute('webkit-playsinline', '');
    video.style.cssText = 'position:fixed;width:2px;height:2px;opacity:0.01;pointer-events:none;bottom:0;right:0';
    video.srcObject = stream;
    document.body.appendChild(video);
    this.vpipVideo = video;

    // 监听 iPhone 画中画自带的播放/暂停按钮，同步控制滚词！
    video.addEventListener('pause', () => {
      this.vpipPlaying = false;
    });
    video.addEventListener('play', () => {
      this.vpipPlaying = true;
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

    // 启动 Canvas 30fps 滚词循环
    let last = performance.now();
    const tick = (ts) => {
      if (!this.vpipCanvas) return;
      const dt = Math.min(0.1, (ts - last) / 1000);
      last = ts;
      this.drawVpipFrame(dt);
      this.vpipAnimId = requestAnimationFrame(tick);
    };
    this.vpipAnimId = requestAnimationFrame(tick);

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
      if (this.vpipOffset > maxScroll) this.vpipOffset = 0; // 循环回顶，方便反复拍摄
    }

    // 深色演播室背景
    ctx.fillStyle = '#090b1a';
    ctx.fillRect(0, 0, cw, ch);

    // 蓝紫阅读参考线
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
      // 接近阅读线的行纯白高亮，其他行略柔和
      const dist = Math.abs(y - guideY);
      ctx.fillStyle = dist < lineH * 0.9 ? '#ffffff' : 'rgba(255, 255, 255, 0.68)';
      ctx.fillText(this.vpipLines[i], cw / 2, y);
    }
    ctx.restore();

    // 顶部与底部柔焦渐隐
    const topG = ctx.createLinearGradient(0, 0, 0, 48);
    topG.addColorStop(0, 'rgba(9,11,26,0.95)');
    topG.addColorStop(1, 'rgba(9,11,26,0)');
    ctx.fillStyle = topG;
    ctx.fillRect(0, 0, cw, 48);

    const botG = ctx.createLinearGradient(0, ch - 48, 0, ch);
    botG.addColorStop(0, 'rgba(9,11,26,0)');
    botG.addColorStop(1, 'rgba(9,11,26,0.95)');
    ctx.fillStyle = botG;
    ctx.fillRect(0, ch - 48, cw, 48);
  }

  stopCanvasVideoPiP() {
    this.vpipPlaying = false;
    if (this.vpipAnimId) {
      cancelAnimationFrame(this.vpipAnimId);
      this.vpipAnimId = null;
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
      <div id="sc" style="flex:1;overflow:auto;padding:14px;font-size:${cfg.fontSize}px;line-height:1.5;white-space:pre-wrap"></div>`;
    const sc = pip.document.getElementById('sc');
    sc.textContent = cfg.text;
    let playing = true;
    let pos = 0;
    let last = performance.now();
    const tick = (ts) => {
      if (pip.closed) return;
      if (playing) {
        pos += ((ts - last) / 1000) * cfg.speed * 35;
        sc.scrollTop = pos;
      }
      last = ts;
      pip.requestAnimationFrame(tick);
    };
    pip.requestAnimationFrame(tick);
    pip.document.getElementById('pp').onclick = (e) => {
      playing = !playing;
      e.target.textContent = playing ? '⏸' : '▶';
      if (playing) pos = sc.scrollTop;
    };
    pip.document.getElementById('rs').onclick = () => {
      pos = 0;
      sc.scrollTop = 0;
    };
    pip.addEventListener('pagehide', () => {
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
