/**
 * 真·悬浮提词控制器
 * - Android 端：直接调用原生 FloatingTeleprompterService（SYSTEM_ALERT_WINDOW），可浮在抖音/快手/剪映/系统相机上方！
 * - 桌面浏览器端：优先调用 Document Picture-in-Picture API 真跨窗口悬浮，否则平滑降级为页内可拖拽浮窗。
 */
import { NativeBridge, isAndroidNative } from './bridge.js';

const SIZE_PRESETS = {
  sm: { widthDp: 270, heightDp: 150, label: '紧凑小窗' },
  md: { widthDp: 315, heightDp: 205, label: '标准竖屏' },
  lg: { widthDp: 345, heightDp: 270, label: '大号清晰' },
  wide: { widthDp: 360, heightDp: 165, label: '直播宽条' },
};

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
  }

  setScript(text) {
    this.scriptText = text || '';
    const display = document.getElementById('floatTextDisplay');
    if (display) display.textContent = this.scriptText || '请先选择一条台词';
    if (isAndroidNative() && this.isRunning) {
      NativeBridge.updateFloating({ text: this.scriptText });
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
    if (!el) return;
    if (!isAndroidNative()) {
      el.textContent = '🌐 浏览器模式（支持画中画/页内悬浮）';
      el.className = 'text-[11px] text-[#60a5fa]';
      return;
    }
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

    // 桌面 Chrome/Edge 支持真正的 Document Picture-in-Picture 跨应用悬浮窗
    if (window.documentPictureInPicture?.requestWindow) {
      try {
        await this.openDocumentPiP(cfg);
        this.isRunning = true;
        this.updateStartBtn();
        return true;
      } catch {}
    }

    // 页内悬浮窗降级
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
    // 若还没开悬浮窗，先一键自动打开悬浮窗再拉起目标拍摄 App！
    if (!this.isRunning) {
      const ok = await this.start();
      if (!ok) return;
    }
    const res = await NativeBridge.launchExternalApp(appKey);
    if (!res?.launched) {
      this.onToast?.('⚠️ 未检测到该应用，请手动切到目标拍摄 App（悬浮窗会保持置顶）');
    }
  }

  updateStartBtn() {
    const btn = document.getElementById('floatStartBtn');
    if (!btn) return;
    btn.textContent = this.isRunning ? '⏹ 关闭悬浮窗' : '🫧 开始悬浮提词';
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

    // 拖拽支持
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
