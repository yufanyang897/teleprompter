/**
 * 真·悬浮提词控制器（全平台真跨 App 悬浮）
 * - Android App：原生 FloatingTeleprompterService（SYSTEM_ALERT_WINDOW），浮于抖音/快手/剪映/相机上方
 * - iPhone Safari：极速 WebCodecs 硬编真 H.264 MP4 画中画！交由 iOS 系统媒体进程解码，切后台永不黑屏/不掉画面，
 *   支持系统画中画播放/暂停/快退10秒与实时 playbackRate 调速！（注：苹果自带系统「相机」App 会屏蔽所有画中画，直接拍摄请用本软件「拍摄提词」）
 * - 桌面 Chrome/Edge：Document PiP / MP4 PiP / 页内浮窗
 */
import { NativeBridge, isNativeApp, isIOSNative, isAndroidNative } from './bridge.js';
import { encodeTeleprompterMp4, supportsWebCodecsMp4 } from './pipMp4Encoder.js';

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

    // iPhone 真·MP4 画中画缓存
    this.mp4CacheKey = '';
    this.mp4BlobUrl = '';
    this.mp4Encoding = false;
  }

  setScript(text) {
    this.scriptText = text || '';
    const display = document.getElementById('floatTextDisplay');
    if (display) display.textContent = this.scriptText || '请先选择一条台词';
    if (isNativeApp() && this.isRunning) {
      NativeBridge.updateFloating({ text: this.scriptText });
    }
    this.invalidateMp4IfChanged();
  }

  setTextColor(hex) {
    this.textColor = hex || '#ffffff';
    const preview = document.getElementById('floatTextDisplay');
    if (preview) preview.style.color = this.textColor;
    if (isNativeApp() && this.isRunning) {
      NativeBridge.updateFloating({ textColor: this.textColor });
    }
    this.invalidateMp4IfChanged();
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

  getMp4Key(cfg) {
    return `${cfg.text}|${cfg.fontSize}|${cfg.textColor}|${cfg.mirror ? 1 : 0}`;
  }

  invalidateMp4IfChanged() {
    const cfg = this.getConfig();
    if (this.mp4CacheKey && this.mp4CacheKey !== this.getMp4Key(cfg)) {
      this.mp4CacheKey = '';
      if (this.mp4BlobUrl) {
        URL.revokeObjectURL(this.mp4BlobUrl);
        this.mp4BlobUrl = '';
      }
      const box = document.getElementById('iosPipReadyBox');
      if (box) box.classList.add('hidden');
      this.updateStartBtn();
    }
  }

  async refreshPermissionBadge() {
    const el = document.getElementById('floatPermStatus');
    const btn = document.getElementById('btnRequestOverlay');
    const iosTip = document.getElementById('iosCameraPipNote');
    if (!el) return;

    if (!isNativeApp()) {
      if (btn) btn.classList.add('hidden');
      if (isIOSDevice()) {
        el.textContent = '🍎 iPhone 网页画中画模式（建议装 iOS 原生 IPA 体验剪映同款画中画）';
        el.className = 'text-[11px] text-emerald-400';
        if (iosTip) iosTip.classList.remove('hidden');
      } else {
        el.textContent = '🌐 浏览器画中画模式：支持跨窗口悬浮提词';
        el.className = 'text-[11px] text-[#60a5fa]';
        if (iosTip) iosTip.classList.add('hidden');
      }
      return;
    }
    if (iosTip) iosTip.classList.add('hidden');
    if (isIOSNative()) {
      if (btn) btn.classList.add('hidden');
      el.textContent = '🍎 iOS 原生画中画引擎已就绪（支持悬浮于相机/抖音/快手上方）';
      el.className = 'text-[11px] text-emerald-400';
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

    // 1. Android / iOS 原生系统悬浮窗（剪映同款 AVPictureInPictureController / Android Overlay）
    if (isNativeApp()) {
      if (isAndroidNative()) {
        const perm = await NativeBridge.checkOverlayPermission();
        if (!perm.granted) {
          this.onToast?.('🔐 请在系统设置中开启「星宫提词器」的悬浮窗权限，开启后返回即可');
          await NativeBridge.requestOverlayPermission();
          return false;
        }
      }
      const res = await NativeBridge.startFloating(cfg);
      if (res?.started) {
        this.isRunning = true;
        this.updateStartBtn();
        this.onToast?.(isIOSNative()
          ? '🍎 iOS 原生画中画悬浮窗已启动！现在可直接切去相机/抖音/快手拍摄'
          : '🫧 系统悬浮提词窗已启动！现在可以切到抖音/快手/相机拍摄了');
        return true;
      }
      this.onToast?.(`⚠️ 启动悬浮窗失败：${res?.error || '请检查权限'}`);
      return false;
    }

    // 2. 桌面 Chrome/Edge 优先 Document PiP
    if (!isIOSDevice() && window.documentPictureInPicture?.requestWindow) {
      try {
        await this.openDocumentPiP(cfg);
        this.isRunning = true;
        this.updateStartBtn();
        return true;
      } catch {}
    }

    // 3. iPhone / 浏览器：真·硬编 H.264 MP4 画中画（彻底解决切后台黑屏/无画面！）
    if (supportsWebCodecsMp4()) {
      const key = this.getMp4Key(cfg);
      const videoEl = document.getElementById('iosPipVideo');

      // 如果当前台词的 MP4 已经编码缓存好了：同步手势内 0ms 弹出真画中画！
      if (this.mp4CacheKey === key && this.mp4BlobUrl && videoEl) {
        return await this.launchMp4VideoPiP(videoEl, cfg.speed);
      }

      // 首次编码：约 0.5~1.5 秒极速生成真 MP4
      if (this.mp4Encoding) return false;
      this.mp4Encoding = true;
      const startBtn = document.getElementById('floatStartBtn');
      if (startBtn) startBtn.textContent = '⏳ 生成防黑屏视频 0%...';

      try {
        const blob = await encodeTeleprompterMp4({
          text: cfg.text,
          fontSize: cfg.fontSize,
          textColor: cfg.textColor,
          mirror: cfg.mirror,
          onProgress: (pct) => {
            if (startBtn) startBtn.textContent = `⏳ 生成防黑屏视频 ${pct}%...`;
          },
        });

        if (this.mp4BlobUrl) URL.revokeObjectURL(this.mp4BlobUrl);
        this.mp4BlobUrl = URL.createObjectURL(blob);
        this.mp4CacheKey = key;

        const readyBox = document.getElementById('iosPipReadyBox');
        if (readyBox) readyBox.classList.remove('hidden');

        if (videoEl) {
          videoEl.src = this.mp4BlobUrl;
          videoEl.loop = true;
          videoEl.muted = true;
          videoEl.playbackRate = Math.max(0.4, Math.min(3.5, cfg.speed));
          this.bindIosPipVideoEvents(videoEl);
          await videoEl.play().catch(() => {});

          // 尝试立刻弹出画中画；如果 iOS 因编码耗时 1 秒消耗了手势授权，按钮会变为「🫧 弹出画中画」再点一下 0ms 必弹窗！
          const popped = await this.launchMp4VideoPiP(videoEl, cfg.speed, true);
          if (!popped) {
            this.updateStartBtn();
            this.onToast?.('✅ 防黑屏画中画视频已就绪！请再点一下「🫧 弹出画中画」立即悬浮');
          }
          return popped;
        }
      } catch (err) {
        console.warn('MP4 PiP encode failed:', err);
        this.onToast?.(`⚠️ 画中画生成失败：${err.message}`);
      } finally {
        this.mp4Encoding = false;
        if (!this.isRunning) this.updateStartBtn();
      }
    }

    // 4. 兜底页内浮窗
    this.openWebFallbackWindow(cfg);
    this.isRunning = true;
    this.updateStartBtn();
    return true;
  }

  bindIosPipVideoEvents(videoEl) {
    if (videoEl._xgBound) return;
    videoEl._xgBound = true;
    videoEl.addEventListener('leavepictureinpicture', () => {
      this.isRunning = false;
      this.updateStartBtn();
    });
    videoEl.addEventListener('webkitpresentationmodechanged', () => {
      const inPip = videoEl.webkitPresentationMode === 'picture-in-picture';
      this.isRunning = inPip;
      this.updateStartBtn();
    });
  }

  async launchMp4VideoPiP(videoEl, speed, silentFail = false) {
    try {
      videoEl.muted = true;
      videoEl.playbackRate = Math.max(0.4, Math.min(3.5, speed || 1.5));
      if (videoEl.paused) {
        await videoEl.play();
      }

      if (typeof videoEl.webkitSetPresentationMode === 'function' &&
          typeof videoEl.webkitSupportsPresentationMode === 'function' &&
          videoEl.webkitSupportsPresentationMode('picture-in-picture')) {
        videoEl.webkitSetPresentationMode('picture-in-picture');
        this.isRunning = true;
        this.updateStartBtn();
        this.onToast?.('🍎 真·MP4画中画已弹出！切到抖音/快手/小红书持续滚动不黑屏');
        return true;
      }

      if (document.pictureInPictureEnabled && typeof videoEl.requestPictureInPicture === 'function') {
        await videoEl.requestPictureInPicture();
        this.isRunning = true;
        this.updateStartBtn();
        this.onToast?.('🫧 画中画悬浮已弹出！');
        return true;
      }
    } catch (err) {
      if (!silentFail) {
        this.onToast?.('💡 请直接点上方预览视频右下角的「画中画」图标弹出悬浮窗');
      }
    }
    return false;
  }

  async stop() {
    this.isRunning = false;
    if (isNativeApp()) {
      await NativeBridge.stopFloating();
    }
    if (this.pipWin) {
      try { this.pipWin.close(); } catch {}
      this.pipWin = null;
    }
    const videoEl = document.getElementById('iosPipVideo');
    if (videoEl) {
      try {
        if (document.pictureInPictureElement === videoEl) {
          await document.exitPictureInPicture();
        } else if (typeof videoEl.webkitSetPresentationMode === 'function' &&
            videoEl.webkitPresentationMode === 'picture-in-picture') {
          videoEl.webkitSetPresentationMode('inline');
        }
        videoEl.pause();
      } catch {}
    }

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

  handleRemoteAction(action) {
    if (isNativeApp()) {
      NativeBridge.controlFloating(action);
      return;
    }
    const videoEl = document.getElementById('iosPipVideo');
    if (videoEl && this.mp4BlobUrl) {
      if (action === 'toggle') videoEl.paused ? videoEl.play().catch(() => {}) : videoEl.pause();
      else if (action === 'play') videoEl.play().catch(() => {});
      else if (action === 'pause') videoEl.pause();
      else if (action === 'reset') videoEl.currentTime = 0;
      else if (action === 'prev') videoEl.currentTime = Math.max(0, videoEl.currentTime - 4);
      else if (action === 'next') videoEl.currentTime = Math.min(videoEl.duration || 999, videoEl.currentTime + 4);
      else if (action === 'faster' || action === 'slower') {
        const el = document.getElementById('floatSpeed');
        if (el) {
          const d = action === 'faster' ? 0.2 : -0.2;
          el.value = String(Math.max(0.4, Math.min(3.5, Math.round((parseFloat(el.value) + d) * 10) / 10)));
          this.syncLiveConfig();
        }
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

    // 速度变化无需重新编码 MP4，直接实时改 playbackRate！
    const videoEl = document.getElementById('iosPipVideo');
    if (videoEl && this.mp4BlobUrl) {
      videoEl.playbackRate = Math.max(0.4, Math.min(3.5, cfg.speed));
    }
    this.invalidateMp4IfChanged();

    if (isNativeApp() && this.isRunning) {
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
      this.onToast?.('💡 请直接手动切到抖音 / 快手 / 小红书，画中画悬浮窗会保持置顶');
    }
  }

  updateStartBtn() {
    const btn = document.getElementById('floatStartBtn');
    if (!btn) return;
    if (this.isRunning) {
      btn.textContent = '⏹ 关闭悬浮窗';
      return;
    }
    const cfg = this.getConfig();
    if (!isNativeApp() && this.mp4CacheKey === this.getMp4Key(cfg) && this.mp4BlobUrl) {
      btn.textContent = '🫧 弹出画中画（已就绪）';
    } else {
      btn.textContent = '🫧 开始悬浮提词';
    }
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
