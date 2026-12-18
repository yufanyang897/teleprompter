/**
 * 统一 AI 服务引擎：
 * - LLM 写台词 / 改写洗稿（DeepSeek / 阿里云百炼 / 硅基流动 / 智谱 / Kimi / OpenAI / 自定义）
 * - STT 音视频转文字（OpenAI Whisper / 硅基流动免费 SenseVoice / 自定义）
 * - TTS 语音合成（OpenAI 兼容 /audio/speech 接口）
 * 在 Android Capacitor 环境下，CapacitorHttp 自动接管 fetch，无 CORS 跨域限制。
 */

export const AI_PROVIDERS = {
  deepseek: {
    name: 'DeepSeek',
    endpoint: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    tip: '性价比高、中文口播自然',
  },
  siliconflow: {
    name: '硅基流动 (推荐)',
    endpoint: 'https://api.siliconflow.cn/v1',
    model: 'Qwen/Qwen2.5-7B-Instruct',
    sttModel: 'FunAudioLLM/SenseVoiceSmall',
    ttsModel: 'FunAudioLLM/CosyVoice2-0.5B',
    tip: '一个 Key 同时支持大模型写稿 + 免费语音转文字 + 语音合成',
  },
  alibaba: {
    name: '阿里云百炼',
    endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-plus',
    tip: '通义千问兼容 OpenAI 协议',
  },
  zhipu: {
    name: '智谱 AI',
    endpoint: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-4-flash',
    tip: 'glm-4-flash 免费高速',
  },
  moonshot: {
    name: 'Kimi (Moonshot)',
    endpoint: 'https://api.moonshot.cn/v1',
    model: 'moonshot-v1-8k',
    tip: '长文本润色强',
  },
  openai: {
    name: 'OpenAI',
    endpoint: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    sttModel: 'whisper-1',
    ttsModel: 'tts-1',
    tip: '支持 Chat + Whisper + TTS',
  },
  custom: {
    name: '自定义接口',
    endpoint: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    tip: '支持任意 OpenAI 兼容中转站或本地 Ollama',
  },
};

const AI_CFG_KEY = 'xg_ai_config_v2';

export function loadAiConfig() {
  const defaults = {
    provider: 'deepseek',
    endpoint: AI_PROVIDERS.deepseek.endpoint,
    apiKey: '',
    model: AI_PROVIDERS.deepseek.model,
    sttEndpoint: 'https://api.siliconflow.cn/v1',
    sttApiKey: '',
    sttModel: 'FunAudioLLM/SenseVoiceSmall',
    ttsEndpoint: 'https://api.siliconflow.cn/v1',
    ttsApiKey: '',
    ttsModel: 'FunAudioLLM/CosyVoice2-0.5B',
    ttsVoice: 'FunAudioLLM/CosyVoice2-0.5B:alex',
    systemPrompt: '你是一位资深短视频编导与口播文案专家。输出直接可用的口播台词，语言自然口语化、有节奏感、适合对着镜头直接朗读，不要输出多余的解释或 Markdown 标题符号。',
  };
  try {
    const saved = JSON.parse(localStorage.getItem(AI_CFG_KEY) || 'null');
    if (saved) return { ...defaults, ...saved };
    // 兼容迁移旧版 localStorage 里的 Key
    const oldCfg = JSON.parse(localStorage.getItem('tp_ai_config') || 'null');
    if (oldCfg && oldCfg.apiKey) {
      return {
        ...defaults,
        provider: oldCfg.provider || 'deepseek',
        endpoint: oldCfg.endpoint || defaults.endpoint,
        apiKey: oldCfg.apiKey,
        model: oldCfg.model || defaults.model,
      };
    }
  } catch {}
  return defaults;
}

export function saveAiConfig(cfg) {
  localStorage.setItem(AI_CFG_KEY, JSON.stringify(cfg));
}

function cleanEndpoint(ep) {
  return String(ep || '').trim().replace(/\/+$/, '');
}

/**
 * 调用大模型对话补全（真 API 请求，绝不使用假模板）
 */
export async function callLLM({ systemPrompt, userPrompt, temperature = 0.8, maxTokens = 2048 }) {
  const cfg = loadAiConfig();
  if (!cfg.apiKey) {
    throw new Error('请先在「我的 → AI模型设置」中填写 API Key');
  }
  const url = `${cleanEndpoint(cfg.endpoint)}/chat/completions`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.apiKey.trim()}`,
    },
    body: JSON.stringify({
      model: cfg.model.trim(),
      messages: [
        { role: 'system', content: systemPrompt || cfg.systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      temperature,
      max_tokens: maxTokens,
    }),
  });

  const text = await resp.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`接口返回非 JSON (HTTP ${resp.status}): ${text.slice(0, 120)}`);
  }

  if (!resp.ok) {
    const msg = data?.error?.message || data?.message || `HTTP ${resp.status}`;
    throw new Error(msg);
  }

  const content = data?.choices?.[0]?.message?.content?.trim();
  if (!content) {
    throw new Error('模型返回内容为空，请检查模型名称是否正确');
  }
  return content;
}

/**
 * 测试 AI 接口连通性
 */
export async function testAiConnection(overrideCfg = null) {
  const cfg = overrideCfg || loadAiConfig();
  if (!cfg.apiKey?.trim()) {
    throw new Error('请先填写 API Key');
  }
  const url = `${cleanEndpoint(cfg.endpoint)}/chat/completions`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.apiKey.trim()}`,
    },
    body: JSON.stringify({
      model: cfg.model.trim(),
      messages: [{ role: 'user', content: '回复OK' }],
      max_tokens: 8,
    }),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data?.error?.message || data?.message || `HTTP ${resp.status}`);
  }
  return data?.choices?.[0]?.message?.content || 'OK';
}

/**
 * 调用 Whisper / SenseVoice 兼容接口进行真实音视频转文字
 */
export async function transcribeAudioFile(file) {
  const cfg = loadAiConfig();
  const key = (cfg.sttApiKey || cfg.apiKey || '').trim();
  const endpoint = cleanEndpoint(cfg.sttEndpoint || cfg.endpoint);
  const model = (cfg.sttModel || 'FunAudioLLM/SenseVoiceSmall').trim();

  if (!key) {
    throw new Error('请先在「AI模型设置」配置 API Key（推荐硅基流动，支持免费 SenseVoice 语音转文字）');
  }

  const form = new FormData();
  form.append('file', file, file.name || 'audio.mp3');
  form.append('model', model);

  const resp = await fetch(`${endpoint}/audio/transcriptions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
    },
    body: form,
  });

  const raw = await resp.text();
  let data = null;
  try {
    data = JSON.parse(raw);
  } catch {
    if (resp.ok && raw.trim()) return raw.trim();
    throw new Error(`转写失败 (HTTP ${resp.status}): ${raw.slice(0, 120)}`);
  }

  if (!resp.ok) {
    throw new Error(data?.error?.message || data?.message || `HTTP ${resp.status}`);
  }
  const result = (data?.text || '').trim();
  if (!result) throw new Error('未识别到有效语音内容');
  return result;
}

/**
 * 调用 OpenAI 兼容 TTS 接口生成真实语音音频 Blob
 */
export async function synthesizeOnlineTts({ text, voice, rate = 1.0 }) {
  const cfg = loadAiConfig();
  const key = (cfg.ttsApiKey || cfg.apiKey || '').trim();
  const endpoint = cleanEndpoint(cfg.ttsEndpoint || cfg.endpoint);
  const model = (cfg.ttsModel || 'FunAudioLLM/CosyVoice2-0.5B').trim();
  const useVoice = voice || cfg.ttsVoice || 'FunAudioLLM/CosyVoice2-0.5B:alex';

  if (!key) {
    throw new Error('请先在「AI模型设置」配置支持 TTS 的 API Key（如硅基流动或 OpenAI），或切换到「系统语音引擎」');
  }

  const resp = await fetch(`${endpoint}/audio/speech`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({
      model,
      input: text,
      voice: useVoice,
      speed: Math.max(0.5, Math.min(2.0, Number(rate) || 1.0)),
      response_format: 'mp3',
    }),
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`在线语音合成失败 (HTTP ${resp.status}): ${errText.slice(0, 120)}`);
  }

  const blob = await resp.blob();
  if (!blob || blob.size < 100) {
    throw new Error('在线语音返回的音频为空');
  }
  return blob;
}
