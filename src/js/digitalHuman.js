/**
 * 真人写实数字人播报引擎 v4
 * - 内置 4 套演播室级真人主播写真（商务男主播 / 知性女主播 / 生活博主 / 科技数码）
 * - 支持上传自己的真人照片或视频抽帧
 * - 真实音频驱动（Web Audio AnalyserNode）：
 *   1. 下唇+下颌真实像素羽化下移（说话时下巴与下唇真的往下张开，告别难看的卡通椭圆贴片）
 *   2. 采样真实唇色与肤色做自然口腔纵深 + 柔和齿光 + 自然眨眼
 *   3. 呼吸起伏 + 说话微点头 + 可选演播室实时字幕条
 * - 音画同步有声录制导出（自动存入 IndexedDB「成片」库，一键存手机相册）
 */
import { NativeBridge, isAndroidNative, base64ToBlob } from './bridge.js';
import { callLLM, synthesizeOnlineTts } from './ai.js';

export const REAL_AVATARS = {
  business: {
    key: 'business',
    name: '商务男主播',
    role: '财经 · 商业口播',
    src: './avatars/business.jpg',
    // 针对 720x1280 9:16 精确标定的面部锚点（比例坐标）
    mouthX: 0.50,
    mouthY: 0.468,
    mouthW: 0.105,
    eyeY: 0.336,
    eyeSpread: 0.108,
    eyeW: 0.068,
  },
  anchor: {
    key: 'anchor',
    name: '知性女主播',
    role: '知识 · 资讯播报',
    src: './avatars/anchor.jpg',
    mouthX: 0.50,
    mouthY: 0.453,
    mouthW: 0.098,
    eyeY: 0.328,
    eyeSpread: 0.105,
    eyeW: 0.065,
  },
  lifestyle: {
    key: 'lifestyle',
    name: '生活博主',
    role: '种草 · 暖心分享',
    src: './avatars/lifestyle.jpg',
    mouthX: 0.50,
    mouthY: 0.478,
    mouthW: 0.095,
    eyeY: 0.362,
    eyeSpread: 0.104,
    eyeW: 0.064,
  },
  tech: {
    key: 'tech',
    name: '科技数码',
    role: '测评 · 效率干货',
    src: './avatars/tech.jpg',
    mouthX: 0.50,
    mouthY: 0.506,
    mouthW: 0.102,
    eyeY: 0.370,
    eyeSpread: 0.106,
    eyeW: 0.066,
  },
};

export function pickSupportedVideoMime() {
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const candidates = isIOS
    ? ['video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp8,opus', 'video/webm']
    : ['video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9,opus', 'video/webm', 'video/mp4'];
  for (const m of candidates) {
    try {
      if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(m)) return m;
    } catch {}
  }
  return '';
}

export class DigitalHumanController {
  constructor({ onToast, onWorkSaved }) {
    this.onToast = onToast;
    this.onWorkSaved = onWorkSaved;

    this.canvas = null;
    this.ctx = null;
    this.w = 320;
    this.h = 568;
    this.dpr = 1;
    this.animId = null;

    // 离屏高清底图缓存（避免每帧重新缩放，同时用于下颌像素拷贝与肤色采样）
    this.baseCanvas = document.createElement('canvas');
    this.baseCtx = this.baseCanvas.getContext('2d', { willReadFrequently: true });
    this.baseReady = false;

    // 临时离屏画布用于制作羽化下唇贴片
    this.jawCanvas = document.createElement('canvas');
    this.jawCtx = this.jawCanvas.getContext('2d');

    this.activePresetKey = 'anchor';
    this.avatarImg = null;
    this.isCustomPhoto = false;
    this.imageCache = new Map();

    // 当前面部锚点（归一化 0..1 相对画布宽高）
    this.landmarks = { ...REAL_AVATARS.anchor };
    this.sampledSkin = 'rgb(212, 168, 142)';
    this.sampledLip = 'rgb(168, 92, 86)';
    this.sampledShadow = 'rgb(142, 102, 84)';

    this.showSubtitle = true;
    this.showCalibGuide = false;
    this.calibTimer = null;
    this.speakingText = '';
    this.estDurationSec = 10;

    // 音频驱动状态
    this.audioCtx = null;
    this.analyser = null;
    this.freqData = null;
    this.recordDest = null;
    this.currentAudio = null;
    this.currentAudioUrl = null;
    this.sourceNode = null;

    // 录制状态
    this.mediaRecorder = null;
    this.recordedChunks = [];
    this.recordedBlob = null;
    this.recStartAt = 0;

    // 动画状态
    this.state = {
      speaking: false,
      audioDriven: false,
      speechStart: 0,
      mouthOpen: 0,
      targetMouth: 0,
      mouthWidthFactor: 1,
      recording: false,
      blinkTimer: 0,
      isBlinking: false,
      blinkProgress: 0,
      idleTime: 0,
      energySmooth: 0,
    };
  }

  init() {
    this.canvas = document.getElementById('dhCanvas');
    if (!this.canvas) return;
    this.ctx = this.canvas.getContext('2d');
    this.resize();
    if (!this.avatarImg) {
      this.selectPreset(this.activePresetKey);
    }
    if (!this.animId) {
      this.state.idleTime = performance.now();
      const loop = (ts) => {
        this.animId = requestAnimationFrame(loop);
        this.drawFrame(ts);
      };
      this.animId = requestAnimationFrame(loop);
    }
  }

  resize() {
    if (!this.canvas) return;
    const wrap = document.getElementById('dhCanvasWrap');
    const w = Math.max(240, wrap?.clientWidth || 280);
    const h = Math.max(420, wrap?.clientHeight || Math.round((w * 16) / 9));
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.canvas.width = Math.round(w * this.dpr);
    this.canvas.height = Math.round(h * this.dpr);
    this.w = w;
    this.h = h;
    if (this.avatarImg) this.rebuildBasePortrait();
  }

  async selectPreset(key) {
    const preset = REAL_AVATARS[key] || REAL_AVATARS.anchor;
    this.activePresetKey = preset.key;
    this.isCustomPhoto = false;
    this.landmarks = {
      mouthX: preset.mouthX,
      mouthY: preset.mouthY,
      mouthW: preset.mouthW,
      eyeY: preset.eyeY,
      eyeSpread: preset.eyeSpread,
      eyeW: preset.eyeW,
    };

    try {
      const img = await this.loadImage(preset.src);
      this.avatarImg = img;
      this.rebuildBasePortrait();
    } catch {
      this.onToast?.('⚠️ 主播形象加载失败');
    }
  }

  loadImage(src) {
    if (this.imageCache.has(src)) return Promise.resolve(this.imageCache.get(src));
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        this.imageCache.set(src, img);
        resolve(img);
      };
      img.onerror = reject;
      img.src = src;
    });
  }

  /**
   * 将当前真人写真按 object-fit: cover 渲染到离屏高清底图，并自动采样肤色与唇色
   */
  rebuildBasePortrait() {
    if (!this.avatarImg || this.w < 10) return;
    const bw = Math.round(this.w * this.dpr);
    const bh = Math.round(this.h * this.dpr);
    this.baseCanvas.width = bw;
    this.baseCanvas.height = bh;

    const img = this.avatarImg;
    const imgRatio = img.width / img.height;
    const boxRatio = bw / bh;
    let sw, sh, sx, sy;
    if (imgRatio > boxRatio) {
      sh = img.height;
      sw = sh * boxRatio;
      sx = (img.width - sw) / 2;
      sy = 0;
    } else {
      sw = img.width;
      sh = sw / boxRatio;
      sx = 0;
      sy = (img.height - sh) / 2;
    }

    this.baseCtx.clearRect(0, 0, bw, bh);
    this.baseCtx.drawImage(img, sx, sy, sw, sh, 0, 0, bw, bh);
    this.baseReady = true;
    this.sampleFaceColors();
  }

  sampleFaceColors() {
    if (!this.baseReady) return;
    const bw = this.baseCanvas.width;
    const bh = this.baseCanvas.height;
    const sampleAvg = (nx, ny, radius = 4) => {
      const cx = Math.max(radius, Math.min(bw - radius - 1, Math.round(nx * bw)));
      const cy = Math.max(radius, Math.min(bh - radius - 1, Math.round(ny * bh)));
      try {
        const d = this.baseCtx.getImageData(cx - radius, cy - radius, radius * 2 + 1, radius * 2 + 1).data;
        let r = 0, g = 0, b = 0, cnt = 0;
        for (let i = 0; i < d.length; i += 4) {
          r += d[i]; g += d[i + 1]; b += d[i + 2]; cnt++;
        }
        return [Math.round(r / cnt), Math.round(g / cnt), Math.round(b / cnt)];
      } catch {
        return null;
      }
    };

    const skin = sampleAvg(this.landmarks.mouthX - 0.08, this.landmarks.eyeY - 0.02, 5);
    const lip = sampleAvg(this.landmarks.mouthX, this.landmarks.mouthY, 4);
    if (skin) {
      this.sampledSkin = `rgb(${skin[0]}, ${skin[1]}, ${skin[2]})`;
      this.sampledShadow = `rgb(${Math.max(0, skin[0] - 42)}, ${Math.max(0, skin[1] - 38)}, ${Math.max(0, skin[2] - 34)})`;
    }
    if (lip) {
      this.sampledLip = `rgb(${lip[0]}, ${lip[1]}, ${lip[2]})`;
    }
  }

  setLandmarks({ mouthY, mouthW, eyeY }) {
    if (mouthY != null) this.landmarks.mouthY = Number(mouthY);
    if (mouthW != null) this.landmarks.mouthW = Number(mouthW);
    if (eyeY != null) this.landmarks.eyeY = Number(eyeY);
    this.sampleFaceColors();
    // 调整滑块时短暂显示面部校准十字虚线，松手 1.8 秒后自动隐藏
    this.showCalibGuide = true;
    clearTimeout(this.calibTimer);
    this.calibTimer = setTimeout(() => {
      this.showCalibGuide = false;
    }, 1800);
  }

  setShowSubtitle(show) {
    this.showSubtitle = Boolean(show);
  }

  loadPhotoFile(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => {
          this.avatarImg = img;
          this.isCustomPhoto = true;
          this.landmarks = {
            mouthX: 0.50,
            mouthY: 0.52,
            mouthW: 0.105,
            eyeY: 0.38,
            eyeSpread: 0.105,
            eyeW: 0.066,
          };
          this.rebuildBasePortrait();
          resolve({ ...this.landmarks });
        };
        img.onerror = () => reject(new Error('图片加载失败'));
        img.src = reader.result;
      };
      reader.onerror = () => reject(new Error('读取图片失败'));
      reader.readAsDataURL(file);
    });
  }

  loadVideoFrameFile(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const v = document.createElement('video');
      v.preload = 'metadata';
      v.muted = true;
      v.playsInline = true;
      v.onloadeddata = () => {
        v.currentTime = Math.min(0.5, (v.duration || 1) * 0.1);
      };
      v.onseeked = () => {
        const c = document.createElement('canvas');
        c.width = v.videoWidth || 720;
        c.height = v.videoHeight || 1280;
        c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
        const img = new Image();
        img.onload = () => {
          this.avatarImg = img;
          this.isCustomPhoto = true;
          this.landmarks = {
            mouthX: 0.50,
            mouthY: 0.52,
            mouthW: 0.105,
            eyeY: 0.38,
            eyeSpread: 0.105,
            eyeW: 0.066,
          };
          this.rebuildBasePortrait();
          URL.revokeObjectURL(url);
          resolve({ ...this.landmarks });
        };
        img.src = c.toDataURL('image/jpeg', 0.92);
      };
      v.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('视频首帧提取失败'));
      };
      v.src = url;
      v.load();
    });
  }

  async generateScriptWithAI(topic, lenKey = 'medium') {
    if (!topic?.trim()) throw new Error('请输入播报主题');
    const lenMap = { short: '约100字', medium: '约200字', long: '约380字' };
    return await callLLM({
      userPrompt: `请根据主题「${topic.trim()}」写一段适合真人数字人口播的视频台词。字数要求：${lenMap[lenKey] || '约200字'}，自然口语化、有节奏感、直接输出正文，不要加任何说明或标题。`,
      temperature: 0.85,
      maxTokens: 1024,
    });
  }

  ensureAudioGraph() {
    if (!this.audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      this.audioCtx = new AC();
      this.analyser = this.audioCtx.createAnalyser();
      this.analyser.fftSize = 256;
      this.analyser.smoothingTimeConstant = 0.5;
      this.freqData = new Uint8Array(this.analyser.frequencyBinCount);
      this.recordDest = this.audioCtx.createMediaStreamDestination();
    }
    if (this.audioCtx.state === 'suspended') {
      this.audioCtx.resume().catch(() => {});
    }
  }

  async speak({ text, rate = 1.0, engine = 'native', voice = '', autoRecord = false }) {
    if (!text || !text.trim()) throw new Error('请输入要播报的文案');
    this.stop();

    // iOS Safari 必须在用户点击手势同步阶段提前解锁 AudioContext
    this.ensureAudioGraph();

    this.speakingText = text.trim();
    this.estDurationSec = Math.max(2, this.speakingText.length / (4.2 * (Number(rate) || 1)));

    let audioBlob = null;

    if (engine === 'online') {
      this.onToast?.('⏳ 正在调用在线 AI 语音合成...');
      audioBlob = await synthesizeOnlineTts({ text: this.speakingText, voice, rate });
    } else if (engine === 'native' && isAndroidNative()) {
      this.onToast?.('⏳ 正在合成真实语音...');
      const res = await NativeBridge.synthesizeNativeTts(this.speakingText, rate);
      audioBlob = base64ToBlob(res.audioBase64, res.mimeType || 'audio/wav');
    }

    if (audioBlob) {
      await this.playAudioBlobWithLipSync(audioBlob, autoRecord);
      return;
    }

    // 浏览器环境无在线 Key 时使用系统语音预览（按句号分句队列播报，彻底解决 iOS Safari 超过150字断音 Bug）
    if (!window.speechSynthesis) {
      throw new Error('当前环境不支持浏览器语音，请在「AI模型设置」配置在线 TTS 或在 Android App 内使用');
    }
    if (autoRecord) {
      this.onToast?.('💡 浏览器预览模式录制不含系统声音；安装 Android APK 或配置在线 AI 音色即可导出有声视频');
      this.startRecordingStream(false);
    }
    window.speechSynthesis.cancel();

    const sentences = this.speakingText
      .split(/(?<=[。！？!?；;\n])/)
      .map((s) => s.trim())
      .filter(Boolean);
    const queue = [];
    for (const s of sentences) {
      for (let i = 0; i < s.length; i += 55) queue.push(s.slice(i, i + 55));
    }
    if (queue.length === 0) queue.push(this.speakingText);

    this.state.speaking = true;
    this.state.audioDriven = false;
    this.state.speechStart = performance.now();
    this.updateSpeakUI(true);

    const speakNext = (idx) => {
      if (!this.state.speaking) return;
      if (idx >= queue.length) {
        this.state.speaking = false;
        this.updateSpeakUI(false);
        if (this.state.recording && autoRecord) this.stopRecording();
        this.onToast?.('✅ 播报完成');
        return;
      }
      const utter = new SpeechSynthesisUtterance(queue[idx]);
      utter.lang = 'zh-CN';
      utter.rate = Number(rate) || 1.0;
      utter.onend = () => speakNext(idx + 1);
      utter.onerror = () => {
        this.state.speaking = false;
        this.updateSpeakUI(false);
      };
      window.speechSynthesis.speak(utter);
    };
    speakNext(0);
  }

  async playAudioBlobWithLipSync(blob, autoRecord = false) {
    this.ensureAudioGraph();
    this.currentAudioUrl = URL.createObjectURL(blob);
    const audio = new Audio(this.currentAudioUrl);
    audio.crossOrigin = 'anonymous';
    this.currentAudio = audio;

    audio.onloadedmetadata = () => {
      if (audio.duration && isFinite(audio.duration)) {
        this.estDurationSec = audio.duration;
      }
    };

    this.sourceNode = this.audioCtx.createMediaElementSource(audio);
    this.sourceNode.connect(this.analyser);
    this.analyser.connect(this.audioCtx.destination);
    this.analyser.connect(this.recordDest);

    if (autoRecord) {
      this.startRecordingStream(true);
    }

    this.state.speaking = true;
    this.state.audioDriven = true;
    this.state.speechStart = performance.now();
    this.updateSpeakUI(true);

    audio.onended = () => {
      this.state.speaking = false;
      this.state.audioDriven = false;
      this.state.targetMouth = 0;
      this.updateSpeakUI(false);
      if (this.state.recording && autoRecord) {
        setTimeout(() => this.stopRecording(), 250);
      }
      this.onToast?.('✅ 真人数字人播报完成');
    };
    audio.onerror = () => {
      this.state.speaking = false;
      this.updateSpeakUI(false);
      this.onToast?.('❌ 音频播放失败');
    };

    await audio.play();
  }

  stop() {
    if (window.speechSynthesis) window.speechSynthesis.cancel();
    if (this.currentAudio) {
      try {
        this.currentAudio.pause();
        this.currentAudio.src = '';
      } catch {}
      this.currentAudio = null;
    }
    if (this.sourceNode) {
      try { this.sourceNode.disconnect(); } catch {}
      this.sourceNode = null;
    }
    if (this.currentAudioUrl) {
      URL.revokeObjectURL(this.currentAudioUrl);
      this.currentAudioUrl = null;
    }
    this.state.speaking = false;
    this.state.audioDriven = false;
    this.state.targetMouth = 0;
    this.updateSpeakUI(false);
  }

  startRecordingStream(withAudio = true) {
    if (!this.canvas || this.state.recording) return;
    this.ensureAudioGraph();

    const canvasStream = this.canvas.captureStream(30);
    const tracks = [...canvasStream.getVideoTracks()];
    if (withAudio && this.recordDest?.stream) {
      tracks.push(...this.recordDest.stream.getAudioTracks());
    }
    const combined = new MediaStream(tracks);
    const mimeType = pickSupportedVideoMime();

    this.recordedChunks = [];
    this.recStartAt = Date.now();
    this.mediaRecorder = mimeType
      ? new MediaRecorder(combined, { mimeType, videoBitsPerSecond: 3200000 })
      : new MediaRecorder(combined);

    this.mediaRecorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) this.recordedChunks.push(e.data);
    };
    this.mediaRecorder.onstop = async () => {
      const blob = new Blob(this.recordedChunks, { type: mimeType || 'video/webm' });
      this.recordedBlob = blob;
      const durationSec = Math.max(1, Math.round((Date.now() - this.recStartAt) / 1000));
      const url = URL.createObjectURL(blob);
      const rd = document.getElementById('dhResult');
      const rv = document.getElementById('dhResultVideo');
      if (rd) rd.classList.remove('hidden');
      if (rv) {
        rv.src = url;
        rv.load();
      }
      const thumb = this.canvas.toDataURL('image/jpeg', 0.72);
      const script = document.getElementById('dhText')?.value?.trim() || '真人数字人播报';
      await this.onWorkSaved?.({
        title: `数字人 · ${script.slice(0, 12)}`,
        script,
        duration: durationSec,
        blob,
        thumbnail: thumb,
      });
      this.onToast?.('✅ 真人数字人视频已录制并存入「成片」');
    };

    this.mediaRecorder.start(250);
    this.state.recording = true;
    this.updateRecordUI(true);
  }

  stopRecording() {
    if (this.mediaRecorder && this.mediaRecorder.state === 'recording') {
      this.mediaRecorder.stop();
    }
    this.state.recording = false;
    this.updateRecordUI(false);
  }

  async saveRecordedToGallery() {
    if (!this.recordedBlob) throw new Error('请先录制数字人视频');
    const ext = (this.recordedBlob.type || '').includes('mp4') ? 'mp4' : 'webm';
    return await NativeBridge.saveVideoToGallery(this.recordedBlob, `xinggong_avatar_${Date.now()}.${ext}`);
  }

  updateSpeakUI(speaking) {
    const badge = document.getElementById('dhSpeakBadge');
    const btn = document.getElementById('dhSpeakBtn');
    if (badge) badge.classList.toggle('hidden', !speaking);
    if (btn) btn.textContent = speaking ? '⏸ 停止播报' : '🔊 开始播报';
  }

  updateRecordUI(recording) {
    const badge = document.getElementById('dhRecordBadge');
    const btn = document.getElementById('dhRecordBtn');
    if (badge) badge.classList.toggle('hidden', !recording);
    if (btn) btn.textContent = recording ? '⏹ 停止录制' : '🎬 边播边录';
  }

  // ==================== 真实人声频谱分析 ====================

  getLiveAudioSpeechFeatures() {
    if (!this.analyser || !this.freqData) return { open: 0, width: 1 };
    this.analyser.getByteFrequencyData(this.freqData);
    // 低频（元音开口度）与中高频（辅音/嘴角拉伸度）
    let low = 0, mid = 0;
    for (let i = 2; i < 14; i++) low += this.freqData[i];
    for (let i = 14; i < 36; i++) mid += this.freqData[i];
    low /= 12;
    mid /= 22;
    const energy = low * 0.7 + mid * 0.3;
    if (energy < 14) return { open: 0, width: 1 };
    const open = Math.min(0.92, Math.max(0.06, (energy - 12) / 108));
    const width = 0.88 + Math.min(0.22, (mid / Math.max(1, low + mid)) * 0.35);
    return { open, width };
  }

  getFallbackSpeechFeatures(t) {
    let m = Math.sin(t * 6.3) * 0.28 + Math.sin(t * 10.9) * 0.22 + Math.sin(t * 15.7) * 0.14;
    m = m * 0.62 + 0.42;
    // 自然语流停顿
    if (Math.sin(t * 2.15) < -0.35) m *= 0.1;
    const open = Math.max(0.01, Math.min(0.82, m));
    const width = 0.92 + Math.sin(t * 4.5) * 0.08;
    return { open, width };
  }

  // ==================== 真人级帧渲染 ====================

  drawFrame(ts) {
    const ctx = this.ctx;
    const w = this.w;
    const h = this.h;
    if (!ctx || w < 10) return;

    const now = ts || performance.now();
    const dt = Math.min(0.1, (now - this.state.idleTime) / 1000);
    this.state.idleTime = now;

    // 1. 口型与说话能量
    if (this.state.speaking) {
      const feat = this.state.audioDriven
        ? this.getLiveAudioSpeechFeatures()
        : this.getFallbackSpeechFeatures((now - this.state.speechStart) / 1000);
      this.state.targetMouth = feat.open;
      this.state.mouthWidthFactor += (feat.width - this.state.mouthWidthFactor) * Math.min(dt * 12, 1);
    } else {
      this.state.targetMouth = 0;
      this.state.mouthWidthFactor += (1 - this.state.mouthWidthFactor) * Math.min(dt * 10, 1);
    }
    this.state.mouthOpen += (this.state.targetMouth - this.state.mouthOpen) * Math.min(dt * 20, 1);
    this.state.energySmooth += (this.state.mouthOpen - this.state.energySmooth) * Math.min(dt * 5, 1);

    // 2. 自然眨眼（每 2.8~5.5 秒一次快速闭睁眼）
    this.state.blinkTimer += dt;
    if (!this.state.isBlinking && this.state.blinkTimer > (2.8 + (this.state.speaking ? 1.0 : 2.2))) {
      this.state.isBlinking = true;
      this.state.blinkProgress = 0;
      this.state.blinkTimer = 0;
    }
    if (this.state.isBlinking) {
      this.state.blinkProgress += dt * 7.2;
      if (this.state.blinkProgress >= 1) {
        this.state.isBlinking = false;
        this.state.blinkProgress = 0;
      }
    }

    ctx.save();
    ctx.scale(this.dpr, this.dpr);
    ctx.clearRect(0, 0, w, h);

    if (!this.baseReady) {
      ctx.fillStyle = '#0f0c29';
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = 'rgba(255,255,255,0.45)';
      ctx.font = '13px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('正在加载真人主播形象...', w / 2, h / 2);
      ctx.restore();
      return;
    }

    // 3. 微妙呼吸 + 说话自然点头/左右微晃（真实相机实拍感）
    const breathScale = 1.012 + Math.sin(now * 0.0018) * 0.004;
    const speakNodY = this.state.speaking ? Math.sin(now * 0.0045) * (1.8 * this.state.energySmooth + 0.6) : 0;
    const swayX = Math.sin(now * 0.0011) * (this.state.speaking ? 1.8 : 0.9);
    const swayAngle = Math.sin(now * 0.0009) * (this.state.speaking ? 0.008 : 0.003);

    ctx.save();
    ctx.translate(w / 2 + swayX, h * 0.45 + speakNodY);
    ctx.rotate(swayAngle);
    ctx.scale(breathScale, breathScale);
    ctx.translate(-w / 2, -h * 0.45);

    // 绘制高清真人底图
    ctx.drawImage(this.baseCanvas, 0, 0, this.baseCanvas.width, this.baseCanvas.height, 0, 0, w, h);

    // 4. 真实羽化下颌/嘴唇动画（说话时自然张合，无卡通硬边）
    if (this.state.mouthOpen > 0.025) {
      this.drawRealisticMouth(ctx, w, h, this.state.mouthOpen, this.state.mouthWidthFactor);
    }

    // 5. 柔和自然眨眼
    if (this.state.isBlinking) {
      const blinkAmt = Math.sin(this.state.blinkProgress * Math.PI); // 0 -> 1 -> 0
      if (blinkAmt > 0.05) {
        this.drawRealisticBlink(ctx, w, h, blinkAmt);
      }
    }

    // 6. 校准十字辅助线（仅在拖动校准滑块时显示）
    if (this.showCalibGuide) {
      this.drawCalibrationOverlay(ctx, w, h);
    }

    ctx.restore();

    // 7. 底部演播室柔和渐变暗角 + 实时字幕条 + 精致声波
    const vg = ctx.createLinearGradient(0, h * 0.74, 0, h);
    vg.addColorStop(0, 'rgba(6, 8, 22, 0)');
    vg.addColorStop(1, 'rgba(6, 8, 22, 0.72)');
    ctx.fillStyle = vg;
    ctx.fillRect(0, h * 0.74, w, h * 0.26);

    if (this.state.speaking && this.showSubtitle && this.speakingText) {
      this.drawStudioSubtitle(ctx, w, h, now);
    }

    if (this.state.speaking) {
      this.drawSubtleAudioBars(ctx, w * 0.5, h * 0.955, w * 0.22, now);
    }

    ctx.restore();
  }

  /**
   * 真人级自然张嘴：
   * 1) 在原嘴唇中缝绘制柔和的暗口腔与微弱上牙高光（径向羽化，绝无卡通轮廓线）
   * 2) 从真实底图裁取「下唇到下巴」像素块做羽化遮罩后向下平移，实现真实下颌微动！
   */
  drawRealisticMouth(ctx, w, h, open, widthFactor) {
    const mx = w * this.landmarks.mouthX;
    const my = h * this.landmarks.mouthY;
    const mw = w * this.landmarks.mouthW * widthFactor;
    const maxOpenPx = h * 0.022; // 真实人说话时嘴唇开口不会夸张成大黑洞
    const openH = Math.max(1.5, open * maxOpenPx);
    const jawDrop = openH * 0.78;

    // A. 先把原图「下唇 + 下巴」区域裁下来做柔和羽化下移
    const patchW = Math.round(mw * 3.0);
    const patchH = Math.round(h * 0.075);
    const px = Math.round(mx - patchW / 2);
    const py = Math.round(my + 1);

    if (patchW > 4 && patchH > 4) {
      this.jawCanvas.width = patchW;
      this.jawCanvas.height = patchH;
      const jctx = this.jawCtx;
      jctx.clearRect(0, 0, patchW, patchH);

      // 从高清底图拷贝对应区域
      jctx.drawImage(
        this.baseCanvas,
        px * this.dpr,
        py * this.dpr,
        patchW * this.dpr,
        patchH * this.dpr,
        0,
        0,
        patchW,
        patchH
      );

      // 椭圆径向羽化遮罩，让下颌移动与脸颊无缝衔接
      jctx.globalCompositeOperation = 'destination-in';
      const mask = jctx.createRadialGradient(
        patchW * 0.5,
        patchH * 0.35,
        patchW * 0.14,
        patchW * 0.5,
        patchH * 0.42,
        patchW * 0.5
      );
      mask.addColorStop(0, 'rgba(0,0,0,1)');
      mask.addColorStop(0.62, 'rgba(0,0,0,0.85)');
      mask.addColorStop(1, 'rgba(0,0,0,0)');
      jctx.fillStyle = mask;
      jctx.fillRect(0, 0, patchW, patchH);
      jctx.globalCompositeOperation = 'source-over';

      ctx.drawImage(this.jawCanvas, px, py + jawDrop);
    }

    // B. 在上下唇张开的缝隙中渲染柔和真实的暗部口腔
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(mx - mw * 0.88, my + 0.5);
    ctx.quadraticCurveTo(mx, my - openH * 0.18, mx + mw * 0.88, my + 0.5);
    ctx.quadraticCurveTo(mx, my + openH * 1.18, mx - mw * 0.88, my + 0.5);
    ctx.closePath();
    ctx.clip();

    const cavityGrad = ctx.createRadialGradient(mx, my + openH * 0.35, 1, mx, my + openH * 0.4, mw * 0.95);
    cavityGrad.addColorStop(0, 'rgba(34, 10, 12, 0.94)');
    cavityGrad.addColorStop(0.75, 'rgba(58, 18, 20, 0.88)');
    cavityGrad.addColorStop(1, 'rgba(86, 36, 36, 0.45)');
    ctx.fillStyle = cavityGrad;
    ctx.fillRect(mx - mw, my - openH, mw * 2, openH * 2.5);

    // 柔和的上排牙齿微光（只在张口中等以上时自然隐约露出一丝）
    if (open > 0.22) {
      const teethAlpha = Math.min(0.65, (open - 0.18) * 0.85);
      const tGrad = ctx.createLinearGradient(mx, my, mx, my + openH * 0.42);
      tGrad.addColorStop(0, `rgba(246, 240, 234, ${teethAlpha})`);
      tGrad.addColorStop(1, `rgba(218, 208, 200, ${teethAlpha * 0.35})`);
      ctx.fillStyle = tGrad;
      ctx.beginPath();
      ctx.ellipse(mx, my + openH * 0.15, mw * 0.52, Math.max(1.2, openH * 0.22), 0, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();

    // C. 用采样的真实唇色做极轻柔的唇缘过渡（柔焦，不生硬）
    ctx.save();
    ctx.globalAlpha = 0.42;
    ctx.strokeStyle = this.sampledLip;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(mx - mw * 0.82, my + 0.5);
    ctx.quadraticCurveTo(mx, my + openH * 1.12, mx + mw * 0.82, my + 0.5);
    ctx.stroke();
    ctx.restore();
  }

  /**
   * 柔和自然眨眼：使用真实采样的上眼睑肤色与细睫毛阴影
   */
  drawRealisticBlink(ctx, w, h, amt) {
    const ey = h * this.landmarks.eyeY;
    const spread = w * this.landmarks.eyeSpread;
    const ew = w * this.landmarks.eyeW;
    const eh = h * 0.0155 * amt;

    for (const dir of [-1, 1]) {
      const ex = w * this.landmarks.mouthX + dir * spread;
      ctx.save();
      const grad = ctx.createRadialGradient(ex, ey, ew * 0.2, ex, ey, ew * 1.05);
      grad.addColorStop(0, this.sampledSkin);
      grad.addColorStop(0.75, this.sampledSkin);
      grad.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.globalAlpha = 0.92 * amt;
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.ellipse(ex, ey, ew * 0.95, eh, 0, 0, Math.PI * 2);
      ctx.fill();

      // 细微闭合眼线
      ctx.globalAlpha = 0.45 * amt;
      ctx.strokeStyle = this.sampledShadow;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(ex - ew * 0.65, ey + eh * 0.15);
      ctx.quadraticCurveTo(ex, ey + eh * 0.48, ex + ew * 0.65, ey + eh * 0.1);
      ctx.stroke();
      ctx.restore();
    }
  }

  drawCalibrationOverlay(ctx, w, h) {
    const mx = w * this.landmarks.mouthX;
    const my = h * this.landmarks.mouthY;
    const mw = w * this.landmarks.mouthW;
    const ey = h * this.landmarks.eyeY;
    const spread = w * this.landmarks.eyeSpread;

    ctx.save();
    ctx.strokeStyle = 'rgba(96, 165, 250, 0.85)';
    ctx.setLineDash([4, 3]);
    ctx.lineWidth = 1.4;
    // 嘴部范围框
    ctx.beginPath();
    ctx.ellipse(mx, my, mw, h * 0.016, 0, 0, Math.PI * 2);
    ctx.stroke();
    // 眼部定位点
    for (const dir of [-1, 1]) {
      ctx.beginPath();
      ctx.ellipse(mx + dir * spread, ey, w * this.landmarks.eyeW * 0.85, h * 0.012, 0, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
  }

  drawStudioSubtitle(ctx, w, h, now) {
    const elapsed = (now - this.state.speechStart) / 1000;
    const progress = Math.min(0.999, Math.max(0, elapsed / Math.max(1, this.estDurationSec)));
    const chunks = this.speakingText
      .split(/[，。！？；\n,!?]/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (chunks.length === 0) return;
    const idx = Math.min(chunks.length - 1, Math.floor(progress * chunks.length));
    const line = chunks[idx].slice(0, 18);

    ctx.save();
    ctx.font = '600 13px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const tw = Math.min(w - 28, ctx.measureText(line).width + 22);
    const y = h * 0.875;
    ctx.fillStyle = 'rgba(8, 10, 24, 0.62)';
    ctx.beginPath();
    ctx.roundRect(w / 2 - tw / 2, y - 14, tw, 28, 14);
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.fillText(line, w / 2, y);
    ctx.restore();
  }

  drawSubtleAudioBars(ctx, cx, y, width, now) {
    const count = 9;
    const gap = 4;
    const bw = Math.max(3, (width - gap * (count - 1)) / count);
    const sx = cx - (count * bw + (count - 1) * gap) / 2;
    const level = Math.max(0.12, this.state.mouthOpen);

    for (let i = 0; i < count; i++) {
      const wave = 0.35 + 0.65 * Math.abs(Math.sin(now * 0.009 + i * 0.85));
      const bh = 4 + 14 * level * wave;
      ctx.fillStyle = `rgba(96, 165, 250, ${0.45 + 0.45 * level})`;
      ctx.beginPath();
      ctx.roundRect(sx + i * (bw + gap), y - bh / 2, bw, bh, bw / 2);
      ctx.fill();
    }
  }
}
