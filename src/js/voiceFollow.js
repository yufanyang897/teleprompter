/**
 * 真·AI 语音跟随语速引擎（Voice-Follow Teleprompter）
 * - Android App 优先调用原生 SpeechRecognizer（稳定、持续、不依赖 WebView Speech API）
 * - 浏览器环境自动回退到 Web Speech API (SpeechRecognition / webkitSpeechRecognition)
 * - 中文口播滑动窗口模糊匹配算法：支持停顿自动停、跳词/口误容错、已读灰显与当前高亮
 */
import { NativeBridge, isAndroidNative } from './bridge.js';

const CLEAN_REGEX = /[\s\p{P}\p{S}]/gu;

function normalizeText(str) {
  return String(str || '').toLowerCase().replace(CLEAN_REGEX, '');
}

export class VoiceFollowEngine {
  constructor({ onMatch, onStateChange, onHeard }) {
    this.onMatch = onMatch;
    this.onStateChange = onStateChange;
    this.onHeard = onHeard;

    this.rawText = '';
    this.cleanChars = [];
    this.cleanToRaw = [];
    this.cursor = 0; // clean index
    this.running = false;

    this.webRec = null;
    this.nativeResultSub = null;
    this.nativeStateSub = null;
  }

  setScript(text) {
    this.rawText = String(text || '');
    this.cleanChars = [];
    this.cleanToRaw = [];
    this.cursor = 0;

    for (let i = 0; i < this.rawText.length; i++) {
      const ch = this.rawText[i];
      if (!CLEAN_REGEX.test(ch)) {
        this.cleanChars.push(ch.toLowerCase());
        this.cleanToRaw.push(i);
      }
      CLEAN_REGEX.lastIndex = 0;
    }
  }

  reset() {
    this.cursor = 0;
    this.onMatch?.(0, 0);
  }

  async start(lang = 'zh-CN') {
    if (this.running) return true;
    this.running = true;

    if (isAndroidNative()) {
      const res = await NativeBridge.startSpeechRecognition(lang);
      if (res && res.started) {
        this.nativeResultSub = await NativeBridge.addSpeechListener('speechResult', (ev) => {
          if (this.running && ev?.text) this.processSpoken(ev.text);
        });
        this.nativeStateSub = await NativeBridge.addSpeechListener('speechState', (ev) => {
          this.onStateChange?.(ev?.state || 'listening', ev?.message || '');
        });
        this.onStateChange?.('listening', 'Android 语音跟读中');
        return true;
      }
      // 如果系统没有安装原生语音引擎，尝试回退 Web Speech
    }

    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) {
      this.running = false;
      this.onStateChange?.('error', '当前设备不支持离线语音识别，请使用自动匀速滚动');
      return false;
    }

    try {
      this.webRec = new SpeechRec();
      this.webRec.lang = lang;
      this.webRec.continuous = true;
      this.webRec.interimResults = true;
      this.webRec.maxAlternatives = 1;

      this.webRec.onstart = () => this.onStateChange?.('listening', '正在聆听你的声音...');
      this.webRec.onresult = (event) => {
        if (!this.running) return;
        let latest = '';
        for (let i = event.resultIndex; i < event.results.length; i++) {
          latest += event.results[i][0].transcript;
        }
        if (latest.trim()) this.processSpoken(latest);
      };
      this.webRec.onerror = (ev) => {
        if (ev.error === 'not-allowed') {
          this.stop();
          this.onStateChange?.('error', '未授予麦克风权限');
        }
      };
      this.webRec.onend = () => {
        if (this.running) {
          setTimeout(() => {
            try {
              this.webRec?.start();
            } catch {}
          }, 250);
        }
      };
      this.webRec.start();
      return true;
    } catch (err) {
      this.running = false;
      this.onStateChange?.('error', err.message || '启动语音识别失败');
      return false;
    }
  }

  async stop() {
    this.running = false;
    if (this.webRec) {
      try { this.webRec.stop(); } catch {}
      this.webRec = null;
    }
    if (this.nativeResultSub) {
      try { this.nativeResultSub.remove(); } catch {}
      this.nativeResultSub = null;
    }
    if (this.nativeStateSub) {
      try { this.nativeStateSub.remove(); } catch {}
      this.nativeStateSub = null;
    }
    if (isAndroidNative()) {
      await NativeBridge.stopSpeechRecognition();
    }
    this.onStateChange?.('stopped', '');
  }

  /**
   * 核心滑动窗口模糊匹配：
   * 取最近说出的 2~14 个字，在当前游标前方 [cursor - 3, cursor + 48] 窗口内找最高匹配结束位置
   */
  processSpoken(spokenText) {
    this.onHeard?.(spokenText);
    const cleanSpoken = normalizeText(spokenText);
    if (cleanSpoken.length < 2 || this.cleanChars.length === 0) return;

    const tail = cleanSpoken.slice(-12);
    const n = this.cleanChars.length;
    const winStart = Math.max(0, this.cursor - 2);
    const winEnd = Math.min(n, this.cursor + 50);

    let bestEnd = -1;
    let bestScore = 0;

    // 1. 优先找尾部的 2~4 字精准连续锚点（抗口误极强）
    for (let anchorLen = Math.min(4, tail.length); anchorLen >= 2; anchorLen--) {
      const anchor = tail.slice(-anchorLen);
      for (let pos = winStart; pos <= winEnd - anchorLen; pos++) {
        let match = true;
        for (let k = 0; k < anchorLen; k++) {
          if (this.cleanChars[pos + k] !== anchor[k]) {
            match = false;
            break;
          }
        }
        if (match) {
          const endIdx = pos + anchorLen;
          // 优先更接近当前游标的前向匹配，避免跳过整段重复词
          const distPenalty = Math.max(0, pos - this.cursor) * 0.04;
          const score = anchorLen * 2 - distPenalty;
          if (score > bestScore) {
            bestScore = score;
            bestEnd = endIdx;
          }
        }
      }
      if (bestEnd > this.cursor) break;
    }

    // 2. 模糊子序列匹配（处理同音错别字）
    if (bestEnd <= this.cursor && tail.length >= 3) {
      for (let pos = this.cursor; pos < winEnd; pos++) {
        let matched = 0;
        let p = pos;
        for (let i = 0; i < tail.length && p < Math.min(n, pos + tail.length + 5); i++) {
          for (let look = 0; look < 3 && p + look < n; look++) {
            if (this.cleanChars[p + look] === tail[i]) {
              matched++;
              p = p + look + 1;
              break;
            }
          }
        }
        const ratio = matched / tail.length;
        if (ratio >= 0.6 && p > this.cursor && matched > bestScore) {
          bestScore = matched;
          bestEnd = p;
        }
      }
    }

    if (bestEnd > this.cursor) {
      // 限制单次最大跳跃，防止误匹配直接跳到文章末尾
      this.cursor = Math.min(bestEnd, this.cursor + 28, n);
      const rawIdx = this.cursor >= n ? this.rawText.length : (this.cleanToRaw[this.cursor] || 0);
      const progress = n > 0 ? this.cursor / n : 0;
      this.onMatch?.(rawIdx, progress);
    }
  }
}

/**
 * 通用单次/持续语音听写器（用于「AI写台词」语音输入与「提取文字」实时语音转台词）
 */
export class VoiceDictation {
  constructor({ onText, onState }) {
    this.onText = onText;
    this.onState = onState;
    this.running = false;
    this.webRec = null;
    this.nativeResultSub = null;
    this.nativeStateSub = null;
  }

  async start(lang = 'zh-CN') {
    if (this.running) return;
    this.running = true;

    if (isAndroidNative()) {
      const res = await NativeBridge.startSpeechRecognition(lang);
      if (res && res.started) {
        this.nativeResultSub = await NativeBridge.addSpeechListener('speechResult', (ev) => {
          if (this.running && ev?.text) this.onText?.(ev.text, Boolean(ev.isFinal));
        });
        this.nativeStateSub = await NativeBridge.addSpeechListener('speechState', (ev) => {
          this.onState?.(ev?.state || 'listening', ev?.message || '');
        });
        this.onState?.('listening', '正在聆听...');
        return true;
      }
    }

    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) {
      this.running = false;
      this.onState?.('error', '当前浏览器不支持语音输入');
      return false;
    }

    this.webRec = new SpeechRec();
    this.webRec.lang = lang;
    this.webRec.continuous = true;
    this.webRec.interimResults = true;
    this.webRec.onstart = () => this.onState?.('listening', '正在聆听...');
    this.webRec.onresult = (ev) => {
      if (!this.running) return;
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const res = ev.results[i];
        this.onText?.(res[0].transcript, res.isFinal);
      }
    };
    this.webRec.onerror = (ev) => {
      this.onState?.('error', ev.error === 'not-allowed' ? '请允许麦克风权限' : `识别中断: ${ev.error}`);
    };
    this.webRec.onend = () => {
      if (this.running) {
        try { this.webRec.start(); } catch {}
      }
    };
    this.webRec.start();
    return true;
  }

  async stop() {
    this.running = false;
    if (this.webRec) {
      try { this.webRec.stop(); } catch {}
      this.webRec = null;
    }
    if (this.nativeResultSub) {
      try { this.nativeResultSub.remove(); } catch {}
      this.nativeResultSub = null;
    }
    if (this.nativeStateSub) {
      try { this.nativeStateSub.remove(); } catch {}
      this.nativeStateSub = null;
    }
    if (isAndroidNative()) {
      await NativeBridge.stopSpeechRecognition();
    }
    this.onState?.('stopped', '');
  }
}

/**
 * 将台词渲染为带已读/当前高亮的 HTML
 */
export function renderHighlightedScript(text, rawIndex, escFn) {
  if (!text) return '';
  if (rawIndex <= 0) return escFn(text);
  const splitPos = Math.min(text.length, rawIndex);
  const spoken = text.slice(0, splitPos);
  const curEnd = Math.min(text.length, splitPos + 8);
  const current = text.slice(splitPos, curEnd);
  const upcoming = text.slice(curEnd);
  return (
    `<span class="vf-spoken">${escFn(spoken)}</span>` +
    `<span id="vfActiveMark" class="vf-current">${escFn(current)}</span>` +
    `<span class="vf-upcoming">${escFn(upcoming)}</span>`
  );
}
