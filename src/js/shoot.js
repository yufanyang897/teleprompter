/**
 * 真·拍摄提词引擎
 * - 自动申请 Android 原生相机/麦克风权限
 * - 支持前后镜头切换、实时画面滤镜、录制倒计时
 * - 支持匀速滚动 & AI 语音跟随语速滚动（已读高亮）
 * - 自动探测设备兼容的 MediaRecorder 编码，录完真正持久化到 IndexedDB「成片」库
 */
import { NativeBridge } from './bridge.js';
import { VoiceFollowEngine, renderHighlightedScript } from './voiceFollow.js';
import { pickSupportedVideoMime } from './digitalHuman.js';
import { WakeLock } from './wakelock.js';

const FILTERS = [
  { key: 'none', name: '原画', cls: 'cam-filter-none' },
  { key: 'bright', name: '明亮', cls: 'cam-filter-bright' },
  { key: 'warm', name: '暖肤', cls: 'cam-filter-warm' },
  { key: 'clear', name: '清透', cls: 'cam-filter-clear' },
  { key: 'cinema', name: '电影', cls: 'cam-filter-cinema' },
];

export class ShootController {
  constructor({ onToast, onWorkSaved, onStatusChange, esc }) {
    this.onToast = onToast;
    this.onWorkSaved = onWorkSaved;
    this.onStatusChange = onStatusChange;
    this.esc = esc;

    this.stream = null;
    this.audioStream = null;
    this.recorder = null;
    this.chunks = [];

    this.facingMode = 'user';
    this.filterIdx = 0;

    this.scriptTitle = '';
    this.scriptText = '';
    this.isPlaying = false;
    this.isRecording = false;
    this.isMirrored = false;
    this.voiceFollowOn = false;

    this.scrollOffset = 0;
    this.animId = null;
    this.lastTs = 0;
    this.recStartAt = 0;
    this.recTimerId = null;
    this.textColor = '#ffffff';
    this.touchBound = false;

    this.voiceEngine = new VoiceFollowEngine({
      onMatch: (rawIdx) => this.handleVoiceMatch(rawIdx),
      onStateChange: (state, msg) => {
        const badge = document.getElementById('shootVoiceBadge');
        if (badge) {
          badge.classList.toggle('hidden', state !== 'listening');
          if (msg) badge.textContent = `🎤 ${msg}`;
        }
        if (state === 'error' && msg) this.onToast?.(`⚠️ ${msg}`);
      },
      onHeard: (text) => {
        const badge = document.getElementById('shootVoiceBadge');
        if (badge && this.voiceFollowOn) {
          badge.textContent = `🎤 ${text.slice(-14)}`;
        }
      },
    });
  }

  setScript(title, content) {
    this.scriptTitle = title || '未命名台词';
    this.scriptText = content || '';
    this.voiceEngine.setScript(this.scriptText);
    this.scrollOffset = 0;
    this.renderText(0);
    this.applyScrollTransform();
  }

  renderText(highlightIdx = 0) {
    const el = document.getElementById('shootTextDisplay');
    if (!el) return;
    if (!this.scriptText) {
      el.textContent = '点击下方 📋 选择或新建台词';
      return;
    }
    if (this.voiceFollowOn && highlightIdx > 0) {
      el.innerHTML = renderHighlightedScript(this.scriptText, highlightIdx, this.esc);
    } else {
      el.textContent = this.scriptText;
    }
  }

  setTextColor(hex) {
    this.textColor = hex || '#ffffff';
    const el = document.getElementById('shootTextDisplay');
    if (el) el.style.color = this.textColor;
  }

  bindTouchInteractions() {
    if (this.touchBound) return;
    this.touchBound = true;

    // 1. 手指在台词区上下滑动微调位置（念错随时滑回重读）
    const viewport = document.getElementById('shootTextViewport');
    if (viewport) {
      let dragging = false;
      let startY = 0;
      let startOffset = 0;
      let wasPlaying = false;

      viewport.addEventListener('pointerdown', (e) => {
        dragging = true;
        startY = e.clientY;
        startOffset = this.scrollOffset;
        wasPlaying = this.isPlaying;
        if (wasPlaying) this.stopScroll();
        viewport.setPointerCapture?.(e.pointerId);
      });
      viewport.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        const dy = startY - e.clientY;
        const textEl = document.getElementById('shootTextDisplay');
        const maxScroll = Math.max(0, (textEl?.scrollHeight || 0) - viewport.clientHeight + 48);
        this.scrollOffset = Math.max(0, Math.min(maxScroll, startOffset + dy));
        this.applyScrollTransform();
      });
      const endDrag = () => {
        if (!dragging) return;
        dragging = false;
        if (wasPlaying) this.startScroll();
      };
      viewport.addEventListener('pointerup', endDrag);
      viewport.addEventListener('pointercancel', endDrag);
    }

    // 2. 拖动提词框顶部手柄自由调整上下位置（贴近手机摄像头）
    const dragBar = document.getElementById('shootDragBar');
    const overlay = document.getElementById('shootOverlay');
    const stage = overlay?.parentElement;
    if (dragBar && overlay && stage) {
      let moving = false;
      let startY = 0;
      let startTop = 12;

      dragBar.addEventListener('pointerdown', (e) => {
        e.stopPropagation();
        moving = true;
        startY = e.clientY;
        startTop = overlay.offsetTop;
        dragBar.setPointerCapture?.(e.pointerId);
      });
      dragBar.addEventListener('pointermove', (e) => {
        if (!moving) return;
        const maxTop = Math.max(12, stage.clientHeight - overlay.offsetHeight - 12);
        const nextTop = Math.max(8, Math.min(maxTop, startTop + (e.clientY - startY)));
        overlay.style.top = `${nextTop}px`;
      });
      const endMove = () => { moving = false; };
      dragBar.addEventListener('pointerup', endMove);
      dragBar.addEventListener('pointercancel', endMove);
    }
  }

  async startCamera() {
    this.bindTouchInteractions();
    WakeLock.enable();
    if (this.stream) return true;
    await NativeBridge.requestMediaPermissions();
    const video = document.getElementById('cameraVideo');
    const placeholder = document.getElementById('cameraPlaceholder');

    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: this.facingMode },
          width: { ideal: 1080 },
          height: { ideal: 1920 },
        },
        audio: false,
      });
      if (video) {
        video.srcObject = this.stream;
        video.classList.remove('hidden');
        this.applyCameraTransform();
      }
      if (placeholder) placeholder.classList.add('hidden');
      return true;
    } catch (err) {
      if (placeholder) placeholder.classList.remove('hidden');
      this.onToast?.(`⚠️ 无法打开摄像头：${err.message || '请检查权限'}`);
      return false;
    }
  }

  stopCamera() {
    WakeLock.disable();
    this.stopScroll();
    if (this.voiceFollowOn) this.toggleVoiceFollow(false);
    if (this.isRecording) this.stopRecording();
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    if (this.audioStream) {
      this.audioStream.getTracks().forEach((t) => t.stop());
      this.audioStream = null;
    }
    const video = document.getElementById('cameraVideo');
    if (video) {
      video.srcObject = null;
      video.classList.add('hidden');
    }
    const placeholder = document.getElementById('cameraPlaceholder');
    if (placeholder) placeholder.classList.remove('hidden');
  }

  async flipCamera() {
    this.facingMode = this.facingMode === 'user' ? 'environment' : 'user';
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    await this.startCamera();
    this.onToast?.(this.facingMode === 'user' ? '🤳 已切换前置镜头' : '📷 已切换后置镜头');
  }

  cycleFilter() {
    this.filterIdx = (this.filterIdx + 1) % FILTERS.length;
    const f = FILTERS[this.filterIdx];
    this.applyCameraTransform();
    this.onToast?.(`✨ 滤镜：${f.name}`);
  }

  applyCameraTransform() {
    const video = document.getElementById('cameraVideo');
    if (!video) return;
    FILTERS.forEach((f) => video.classList.remove(f.cls));
    video.classList.add(FILTERS[this.filterIdx].cls);
    // 前置摄像头预览镜像更符合自拍习惯
    video.style.transform = this.facingMode === 'user' ? 'scaleX(-1)' : 'none';
  }

  togglePlayPause(forceState = null) {
    const next = forceState === null ? !this.isPlaying : Boolean(forceState);
    if (next) {
      if (this.voiceFollowOn) this.toggleVoiceFollow(false);
      this.startScroll();
    } else {
      this.stopScroll();
    }
  }

  startScroll() {
    const textEl = document.getElementById('shootTextDisplay');
    const boxEl = document.getElementById('shootTextViewport');
    if (!textEl || !boxEl) return;
    this.isPlaying = true;
    this.lastTs = performance.now();
    this.updatePlayUI();

    const tick = (ts) => {
      if (!this.isPlaying) return;
      const dt = Math.min(0.1, (ts - this.lastTs) / 1000);
      this.lastTs = ts;
      const speed = parseFloat(document.getElementById('shootSpeed')?.value || '1.5');
      this.scrollOffset += speed * 38 * dt;
      const maxScroll = Math.max(0, textEl.scrollHeight - boxEl.clientHeight + 48);
      if (maxScroll > 0 && this.scrollOffset >= maxScroll) {
        this.scrollOffset = maxScroll;
        this.applyScrollTransform();
        this.stopScroll();
        return;
      }
      this.applyScrollTransform();
      this.animId = requestAnimationFrame(tick);
    };
    this.animId = requestAnimationFrame(tick);
  }

  stopScroll() {
    this.isPlaying = false;
    if (this.animId) {
      cancelAnimationFrame(this.animId);
      this.animId = null;
    }
    this.updatePlayUI();
  }

  resetScroll() {
    this.scrollOffset = 0;
    this.voiceEngine.reset();
    this.renderText(0);
    this.applyScrollTransform();
  }

  stepScroll(deltaPx) {
    const textEl = document.getElementById('shootTextDisplay');
    const boxEl = document.getElementById('shootTextViewport');
    const maxScroll = Math.max(0, (textEl?.scrollHeight || 0) - (boxEl?.clientHeight || 0) + 48);
    this.scrollOffset = Math.max(0, Math.min(maxScroll, this.scrollOffset + deltaPx));
    this.applyScrollTransform();
  }

  toggleMirror() {
    this.isMirrored = !this.isMirrored;
    this.applyScrollTransform();
    this.onToast?.(this.isMirrored ? '🪞 已开启镜像提词' : '🪞 已关闭镜像');
  }

  adjustSpeed(delta) {
    const el = document.getElementById('shootSpeed');
    if (!el) return;
    const next = Math.max(0.5, Math.min(5, Math.round((parseFloat(el.value) + delta) * 10) / 10));
    el.value = String(next);
    this.updateStyle();
    this.onToast?.(`🚀 速度 ${next}x`);
  }

  adjustFontSize(delta) {
    const el = document.getElementById('shootFontSize');
    if (!el) return;
    const next = Math.max(12, Math.min(34, parseInt(el.value, 10) + delta));
    el.value = String(next);
    this.updateStyle();
  }

  updateStyle() {
    const textEl = document.getElementById('shootTextDisplay');
    const overlay = document.getElementById('shootOverlay');
    const viewport = document.getElementById('shootTextViewport');
    const fs = document.getElementById('shootFontSize');
    const sp = document.getElementById('shootSpeed');
    const op = document.getElementById('shootOpacity');
    const bh = document.getElementById('shootBoxHeight');
    if (textEl && fs) textEl.style.fontSize = `${fs.value}px`;
    if (textEl) textEl.style.color = this.textColor;
    if (fs) document.getElementById('shootFontVal').textContent = `${fs.value}px`;
    if (sp) document.getElementById('shootSpeedVal').textContent = `${sp.value}x`;
    if (overlay && op) overlay.style.backgroundColor = `rgba(6, 6, 18, ${Number(op.value) / 100})`;
    if (op) document.getElementById('shootOpacityVal').textContent = `${op.value}%`;
    if (viewport && bh) viewport.style.height = `${bh.value}px`;
    if (bh) {
      const valEl = document.getElementById('shootHeightVal');
      if (valEl) valEl.textContent = `${bh.value}px`;
    }
    this.emitStatus();
  }

  applyScrollTransform() {
    const el = document.getElementById('shootTextDisplay');
    if (!el) return;
    el.style.transform = `translateY(${-this.scrollOffset}px) scaleX(${this.isMirrored ? -1 : 1})`;
  }

  updatePlayUI() {
    const btn = document.getElementById('playPauseBtn');
    if (btn) btn.textContent = this.isPlaying ? '⏸ 暂停' : '▶ 播放';
    this.emitStatus();
  }

  emitStatus() {
    const sp = document.getElementById('shootSpeed')?.value || '1.5';
    this.onStatusChange?.({
      playing: this.isPlaying || this.voiceFollowOn,
      recording: this.isRecording,
      speed: `${sp}x`,
      title: this.scriptTitle || '拍摄提词',
      page: 'shoot',
    });
  }

  // ==================== AI 语音跟随滚动 ====================

  async toggleVoiceFollow(forceState = null) {
    const next = forceState === null ? !this.voiceFollowOn : Boolean(forceState);
    const btn = document.getElementById('shootVoiceBtn');
    const badge = document.getElementById('shootVoiceBadge');

    if (next) {
      if (!this.scriptText) {
        this.onToast?.('⚠️ 请先选择一条台词');
        return;
      }
      this.stopScroll();
      const ok = await this.voiceEngine.start('zh-CN');
      if (!ok) return;
      this.voiceFollowOn = true;
      if (btn) {
        btn.classList.add('bg-[#447cff]', 'text-white');
        btn.textContent = '🎤 跟读中';
      }
      if (badge) badge.classList.remove('hidden');
      this.onToast?.('🎤 语音跟随已开启：念台词自动滚动，停顿自动停');
    } else {
      this.voiceFollowOn = false;
      await this.voiceEngine.stop();
      if (btn) {
        btn.classList.remove('bg-[#447cff]', 'text-white');
        btn.textContent = '🎤 语音跟读';
      }
      if (badge) badge.classList.add('hidden');
    }
    this.emitStatus();
  }

  handleVoiceMatch(rawIdx) {
    this.renderText(rawIdx);
    const mark = document.getElementById('vfActiveMark');
    const textEl = document.getElementById('shootTextDisplay');
    const boxEl = document.getElementById('shootTextViewport');
    if (mark && textEl && boxEl) {
      const targetOffset = Math.max(0, mark.offsetTop - boxEl.clientHeight * 0.35);
      this.scrollOffset = targetOffset;
      this.applyScrollTransform();
    }
  }

  // ==================== 真·录制并保存成片 ====================

  async toggleRecording(countdownSec = 3) {
    if (this.isRecording) {
      this.stopRecording();
      return;
    }
    if (!this.stream) {
      const ok = await this.startCamera();
      if (!ok) return;
    }

    // 录制前倒计时（0 则直接开始）
    if (countdownSec > 0) {
      const cdEl = document.getElementById('shootCountdown');
      if (cdEl) {
        cdEl.classList.remove('hidden');
        for (let i = countdownSec; i >= 1; i--) {
          cdEl.textContent = String(i);
          await new Promise((r) => setTimeout(r, 800));
        }
        cdEl.classList.add('hidden');
      }
    }

    try {
      this.audioStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const combined = new MediaStream([
        ...this.stream.getVideoTracks(),
        ...this.audioStream.getAudioTracks(),
      ]);
      const mimeType = pickSupportedVideoMime();
      this.chunks = [];
      this.recorder = mimeType
        ? new MediaRecorder(combined, { mimeType, videoBitsPerSecond: 3500000 })
        : new MediaRecorder(combined);

      this.recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) this.chunks.push(e.data);
      };

      this.recorder.onstop = async () => {
        const blob = new Blob(this.chunks, { type: mimeType || 'video/webm' });
        const duration = Math.max(1, Math.round((Date.now() - this.recStartAt) / 1000));
        if (this.audioStream) {
          this.audioStream.getTracks().forEach((t) => t.stop());
          this.audioStream = null;
        }
        const thumbnail = await generateVideoThumbnail(blob);
        await this.onWorkSaved?.({
          title: this.scriptTitle || '拍摄成片',
          script: this.scriptText,
          duration,
          blob,
          thumbnail,
        });
        this.onToast?.('💾 视频已保存到「成片」库！可在成片页回看或存入手机相册');
      };

      this.recorder.start(300);
      this.isRecording = true;
      this.recStartAt = Date.now();

      const recInd = document.getElementById('recIndicator');
      const recBtn = document.getElementById('shootRecordBtn');
      if (recInd) recInd.classList.remove('hidden');
      if (recBtn) recBtn.innerHTML = '<div class="w-7 h-7 rounded-md bg-red-500"></div>';

      clearInterval(this.recTimerId);
      this.recTimerId = setInterval(() => {
        const sec = Math.floor((Date.now() - this.recStartAt) / 1000);
        const timerEl = document.getElementById('recTimer');
        if (timerEl) {
          timerEl.textContent = `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
        }
      }, 500);

      if (!this.isPlaying && !this.voiceFollowOn) {
        this.startScroll();
      }
      this.emitStatus();
    } catch (err) {
      this.onToast?.(`⚠️ 录制启动失败：${err.message || '请授予麦克风权限'}`);
    }
  }

  stopRecording() {
    if (this.recorder && this.recorder.state === 'recording') {
      this.recorder.stop();
    }
    this.isRecording = false;
    clearInterval(this.recTimerId);
    const recInd = document.getElementById('recIndicator');
    const recBtn = document.getElementById('shootRecordBtn');
    if (recInd) recInd.classList.add('hidden');
    if (recBtn) recBtn.innerHTML = '<div class="w-12 h-12 rounded-full bg-red-500"></div>';
    this.stopScroll();
    this.emitStatus();
  }
}

function generateVideoThumbnail(blob) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const v = document.createElement('video');
    v.preload = 'metadata';
    v.muted = true;
    v.playsInline = true;
    const finish = (dataUrl) => {
      URL.revokeObjectURL(url);
      resolve(dataUrl);
    };
    const timer = setTimeout(() => finish(null), 2500);
    v.onloadeddata = () => {
      v.currentTime = Math.min(0.6, (v.duration || 1) / 2);
    };
    v.onseeked = () => {
      clearTimeout(timer);
      try {
        const c = document.createElement('canvas');
        c.width = 240;
        c.height = 426;
        c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
        finish(c.toDataURL('image/jpeg', 0.65));
      } catch {
        finish(null);
      }
    };
    v.onerror = () => {
      clearTimeout(timer);
      finish(null);
    };
    v.src = url;
  });
}
