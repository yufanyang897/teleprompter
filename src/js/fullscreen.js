/**
 * 真·全屏提词引擎
 * 支持平滑匀速滚动、AI 语音跟随语速滚动、进度条定位、镜像、横竖屏全屏模式
 */
import { VoiceFollowEngine, renderHighlightedScript } from './voiceFollow.js';
import { WakeLock } from './wakelock.js';

export class FullscreenController {
  constructor({ onToast, onStatusChange, esc }) {
    this.onToast = onToast;
    this.onStatusChange = onStatusChange;
    this.esc = esc;

    this.scriptTitle = '';
    this.scriptText = '';
    this.isPlaying = false;
    this.isMirrored = false;
    this.isLandscape = false;
    this.voiceFollowOn = false;
    this.textColor = '#ffffff';
    this.touchBound = false;
    this.offset = 0;
    this.animId = null;
    this.lastTs = 0;

    this.voiceEngine = new VoiceFollowEngine({
      onMatch: (rawIdx, ratio) => this.handleVoiceMatch(rawIdx, ratio),
      onStateChange: (state, msg) => {
        const badge = document.getElementById('fullVoiceBadge');
        if (badge) {
          badge.classList.toggle('hidden', state !== 'listening');
          if (msg) badge.textContent = `🎤 ${msg}`;
        }
        if (state === 'error' && msg) this.onToast?.(`⚠️ ${msg}`);
      },
      onHeard: (text) => {
        const badge = document.getElementById('fullVoiceBadge');
        if (badge && this.voiceFollowOn) {
          badge.textContent = `🎤 ${text.slice(-16)}`;
        }
      },
    });
  }

  setTextColor(hex) {
    this.textColor = hex || '#ffffff';
    const el = document.getElementById('fullTeleText');
    if (el) el.style.color = this.textColor;
  }

  bindTouchInteractions() {
    if (this.touchBound) return;
    this.touchBound = true;
    const area = document.getElementById('fullTeleArea');
    if (!area) return;

    let dragging = false;
    let startPos = 0;
    let startOffset = 0;
    let wasPlaying = false;

    area.addEventListener('pointerdown', (e) => {
      dragging = true;
      startPos = this.isLandscape ? e.clientX : e.clientY;
      startOffset = this.offset;
      wasPlaying = this.isPlaying;
      if (wasPlaying) this.stop();
      area.setPointerCapture?.(e.pointerId);
    });
    area.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const curPos = this.isLandscape ? e.clientX : e.clientY;
      const delta = this.isLandscape ? (curPos - startPos) : (startPos - curPos);
      const textEl = document.getElementById('fullTeleText');
      const maxScroll = Math.max(0, (textEl?.scrollHeight || 0) - area.clientHeight + 120);
      this.offset = Math.max(0, Math.min(maxScroll, startOffset + delta));
      this.applyTransform();
      this.updateProgressBar();
    });
    const endDrag = () => {
      if (!dragging) return;
      dragging = false;
      if (wasPlaying) this.start();
    };
    area.addEventListener('pointerup', endDrag);
    area.addEventListener('pointercancel', endDrag);
  }

  toggleLandscape() {
    this.isLandscape = !this.isLandscape;
    const inner = document.getElementById('fullRotateStage');
    const area = document.getElementById('fullTeleArea');
    if (inner && area) {
      if (this.isLandscape) {
        const w = area.clientWidth;
        const h = area.clientHeight;
        inner.style.width = `${h}px`;
        inner.style.height = `${w}px`;
        inner.style.transform = 'translate(-50%, -50%) rotate(90deg)';
      } else {
        inner.style.width = '100%';
        inner.style.height = '100%';
        inner.style.transform = 'translate(-50%, -50%) rotate(0deg)';
      }
    }
    this.onToast?.(this.isLandscape ? '🔄 已开启90°横屏大字提词（免解竖屏锁）' : '🔄 已恢复竖屏提词');
  }

  setScript(title, content) {
    this.bindTouchInteractions();
    this.scriptTitle = title || '全屏提词';
    this.scriptText = content || '';
    this.voiceEngine.setScript(this.scriptText);
    this.offset = 0;
    this.renderText(0);
    this.applyTransform();
    this.updateProgressBar();
  }

  renderText(highlightIdx = 0) {
    const el = document.getElementById('fullTeleText');
    if (!el) return;
    if (!this.scriptText) {
      el.textContent = '请先选择一条台词';
      return;
    }
    if (this.voiceFollowOn && highlightIdx > 0) {
      el.innerHTML = renderHighlightedScript(this.scriptText, highlightIdx, this.esc);
    } else {
      el.textContent = this.scriptText;
    }
  }

  togglePlay(forceState = null) {
    const next = forceState === null ? !this.isPlaying : Boolean(forceState);
    if (next) {
      if (this.voiceFollowOn) this.toggleVoiceFollow(false);
      this.start();
    } else {
      this.stop();
    }
  }

  start() {
    const textEl = document.getElementById('fullTeleText');
    const areaEl = document.getElementById('fullTeleArea');
    if (!textEl || !areaEl || this.isPlaying) return;

    this.isPlaying = true;
    WakeLock.enable();
    this.lastTs = performance.now();
    this.updatePlayBtn();

    const tick = (ts) => {
      if (!this.isPlaying) return;
      const dt = Math.min(0.1, (ts - this.lastTs) / 1000);
      this.lastTs = ts;
      const speed = parseFloat(document.getElementById('fullSpeed')?.value || '1.8');
      this.offset += speed * 42 * dt;

      const maxScroll = Math.max(0, textEl.scrollHeight - areaEl.clientHeight + 120);
      if (maxScroll > 0 && this.offset >= maxScroll) {
        this.offset = maxScroll;
        this.applyTransform();
        this.updateProgressBar();
        this.stop();
        return;
      }
      this.applyTransform();
      this.updateProgressBar();
      this.animId = requestAnimationFrame(tick);
    };
    this.animId = requestAnimationFrame(tick);
  }

  stop() {
    this.isPlaying = false;
    if (this.animId) {
      cancelAnimationFrame(this.animId);
      this.animId = null;
    }
    this.updatePlayBtn();
  }

  reset() {
    this.offset = 0;
    this.voiceEngine.reset();
    this.renderText(0);
    this.applyTransform();
    this.updateProgressBar();
  }

  stepScroll(deltaPx) {
    const textEl = document.getElementById('fullTeleText');
    const areaEl = document.getElementById('fullTeleArea');
    const maxScroll = Math.max(0, (textEl?.scrollHeight || 0) - (areaEl?.clientHeight || 0) + 120);
    this.offset = Math.max(0, Math.min(maxScroll, this.offset + deltaPx));
    this.applyTransform();
    this.updateProgressBar();
  }

  toggleMirror() {
    this.isMirrored = !this.isMirrored;
    this.applyTransform();
    this.onToast?.(this.isMirrored ? '🪞 全屏镜像已开启（适配提词器玻璃）' : '🪞 已关闭镜像');
  }

  adjustSpeed(delta) {
    const el = document.getElementById('fullSpeed');
    if (!el) return;
    const next = Math.max(0.5, Math.min(5, Math.round((parseFloat(el.value) + delta) * 10) / 10));
    el.value = String(next);
    this.updateStyle();
    this.onToast?.(`🚀 速度 ${next}x`);
  }

  adjustFontSize(delta) {
    const el = document.getElementById('fullFontSize');
    if (!el) return;
    const next = Math.max(18, Math.min(56, parseInt(el.value, 10) + delta));
    el.value = String(next);
    this.updateStyle();
  }

  updateStyle() {
    const textEl = document.getElementById('fullTeleText');
    const fs = document.getElementById('fullFontSize');
    const sp = document.getElementById('fullSpeed');
    if (textEl && fs) textEl.style.fontSize = `${fs.value}px`;
    if (fs) document.getElementById('fullFontVal').textContent = `${fs.value}px`;
    if (sp) document.getElementById('fullSpeedVal').textContent = `${sp.value}x`;
    this.emitStatus();
  }

  applyTransform() {
    const el = document.getElementById('fullTeleText');
    if (!el) return;
    el.style.transform = `translateY(${-this.offset}px) scaleX(${this.isMirrored ? -1 : 1})`;
  }

  updateProgressBar(forcePct = null) {
    const bar = document.getElementById('fullProgressBar');
    if (!bar) return;
    if (forcePct !== null) {
      bar.style.width = `${Math.min(100, Math.max(0, forcePct * 100))}%`;
      return;
    }
    const textEl = document.getElementById('fullTeleText');
    const areaEl = document.getElementById('fullTeleArea');
    const maxScroll = Math.max(1, (textEl?.scrollHeight || 1) - (areaEl?.clientHeight || 0) + 120);
    bar.style.width = `${Math.min(100, (this.offset / maxScroll) * 100)}%`;
  }

  updatePlayBtn() {
    const btn = document.getElementById('fullStartBtn');
    if (btn) btn.textContent = this.isPlaying ? '⏸ 暂停提词' : '▶ 开始提词';
    this.emitStatus();
  }

  emitStatus() {
    const sp = document.getElementById('fullSpeed')?.value || '1.8';
    this.onStatusChange?.({
      playing: this.isPlaying || this.voiceFollowOn,
      recording: false,
      speed: `${sp}x`,
      title: this.scriptTitle || '全屏提词',
      page: 'fullscreen',
    });
  }

  async toggleVoiceFollow(forceState = null) {
    const next = forceState === null ? !this.voiceFollowOn : Boolean(forceState);
    const btn = document.getElementById('fullVoiceBtn');
    const badge = document.getElementById('fullVoiceBadge');

    if (next) {
      if (!this.scriptText) {
        this.onToast?.('⚠️ 请先选择一条台词');
        return;
      }
      this.stop();
      const ok = await this.voiceEngine.start('zh-CN');
      if (!ok) return;
      WakeLock.enable();
      this.voiceFollowOn = true;
      if (btn) {
        btn.classList.add('bg-[#447cff]', 'text-white');
        btn.textContent = '🎤 跟读中';
      }
      if (badge) badge.classList.remove('hidden');
      this.onToast?.('🎤 全屏语音跟随已开启');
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

  handleVoiceMatch(rawIdx, ratio) {
    this.renderText(rawIdx);
    const mark = document.getElementById('vfActiveMark');
    const areaEl = document.getElementById('fullTeleArea');
    if (mark && areaEl) {
      this.offset = Math.max(0, mark.offsetTop - areaEl.clientHeight * 0.32);
      this.applyTransform();
    }
    this.updateProgressBar(ratio);
  }

  toggleBrowserFullscreen() {
    const box = document.getElementById('phoneBox');
    if (!document.fullscreenElement) {
      box?.requestFullscreen?.().catch(() => {});
    } else {
      document.exitFullscreen?.().catch(() => {});
    }
  }

  async exit() {
    this.stop();
    WakeLock.disable();
    if (this.isLandscape) this.toggleLandscape();
    if (this.voiceFollowOn) await this.toggleVoiceFollow(false);
    if (document.fullscreenElement) {
      document.exitFullscreen?.().catch(() => {});
    }
  }
}
