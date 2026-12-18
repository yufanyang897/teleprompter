/**
 * 真·视频文案提取 + 音视频转文字 + 实时语音转台词 + AI 洗稿改写
 * 彻底移除旧版假数据，全部走真实解析 / 真实 Whisper·SenseVoice / 真实 LLM 接口
 */
import { callLLM, transcribeAudioFile } from './ai.js';
import { VoiceDictation } from './voiceFollow.js';

function extractUrlFromShareText(raw) {
  const match = String(raw || '').match(/https?:\/\/[^\s"'<>]+/i);
  return match ? match[0] : '';
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function detectPlatform(url) {
  const u = url.toLowerCase();
  if (u.includes('bilibili.com') || u.includes('b23.tv')) return 'bilibili';
  if (u.includes('douyin.com') || u.includes('iesdouyin.com')) return 'douyin';
  if (u.includes('xiaohongshu.com') || u.includes('xhslink.com')) return 'xhs';
  if (u.includes('kuaishou.com') || u.includes('chenzhongtech.com')) return 'kuaishou';
  return 'other';
}

async function extractBilibili(url) {
  let finalUrl = url;
  if (url.includes('b23.tv')) {
    const res = await fetch(url, { redirect: 'follow' });
    finalUrl = res.url || url;
    const html = await res.text().catch(() => '');
    const bvInHtml = html.match(/BV[0-9A-Za-z]{10}/);
    if (bvInHtml && !finalUrl.includes('BV')) {
      finalUrl = `https://www.bilibili.com/video/${bvInHtml[0]}`;
    }
  }

  const bvMatch = finalUrl.match(/BV[0-9A-Za-z]{10}/);
  const avMatch = finalUrl.match(/av(\d+)/i);
  let apiUrl = '';
  if (bvMatch) apiUrl = `https://api.bilibili.com/x/web-interface/view?bvid=${bvMatch[0]}`;
  else if (avMatch) apiUrl = `https://api.bilibili.com/x/web-interface/view?aid=${avMatch[1]}`;
  else throw new Error('未能从链接中识别 B站 BV/AV 号');

  const resp = await fetch(apiUrl);
  const json = await resp.json();
  if (json.code !== 0 || !json.data) {
    throw new Error(json.message || 'B站视频信息获取失败');
  }
  const d = json.data;
  const parts = [];
  if (d.title) parts.push(d.title);
  if (d.desc && d.desc.trim() && d.desc.trim() !== '-') {
    parts.push('\n' + d.desc.trim());
  }

  // 尝试拉取公开 CC 字幕
  if (d.subtitle?.list?.length > 0) {
    const subUrl = d.subtitle.list[0].subtitle_url;
    if (subUrl) {
      try {
        const fullSub = subUrl.startsWith('//') ? 'https:' + subUrl : subUrl;
        const sResp = await fetch(fullSub);
        const sJson = await sResp.json();
        if (Array.isArray(sJson?.body) && sJson.body.length > 0) {
          const caption = sJson.body.map((item) => item.content).join('\n');
          parts.push('\n【视频字幕】\n' + caption);
        }
      } catch {}
    }
  }

  return {
    platform: '哔哩哔哩',
    title: d.title || 'B站视频',
    author: d.owner?.name ? '@' + d.owner.name : '',
    stats: `▶ ${formatNum(d.stat?.view)} · 👍 ${formatNum(d.stat?.like)} · ⭐ ${formatNum(d.stat?.favorite)}`,
    text: parts.join('\n').trim(),
  };
}

async function extractGenericSharePage(url, platform) {
  const resp = await fetch(url, {
    redirect: 'follow',
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    },
  });
  const html = await resp.text();
  if (!html || html.length < 100) {
    throw new Error('目标页面未返回有效内容');
  }

  const getMeta = (prop) => {
    const re = new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]+content=["']([^"']+)["']`, 'i');
    const m = html.match(re);
    return m ? decodeHtmlEntities(m[1]).trim() : '';
  };

  let title = getMeta('og:title') || getMeta('twitter:title') || '';
  if (!title) {
    const tm = html.match(/<title[^>]*>([^<]+)<\/title>/i);
    if (tm) title = decodeHtmlEntities(tm[1]).trim();
  }
  let desc = getMeta('og:description') || getMeta('description') || '';

  // 针对抖音/小红书页面内嵌 JSON 进一步抓取正文描述
  if (platform === 'douyin') {
    const descMatch = html.match(/"desc"\s*:\s*"([^"]{4,800})"/);
    if (descMatch) desc = decodeHtmlEntities(descMatch[1]);
  } else if (platform === 'xhs') {
    const noteMatch = html.match(/"desc"\s*:\s*"([^"]{4,1500})"/);
    if (noteMatch) desc = decodeHtmlEntities(noteMatch[1]).replace(/\\n/g, '\n');
  } else if (platform === 'kuaishou') {
    const capMatch = html.match(/"caption"\s*:\s*"([^"]{4,800})"/);
    if (capMatch) desc = decodeHtmlEntities(capMatch[1]).replace(/\\n/g, '\n');
  }

  const combined = [title, desc && desc !== title ? desc : ''].filter(Boolean).join('\n\n').trim();
  if (!combined || combined.includes('验证') || combined.includes('登录') || combined.length < 6) {
    throw new Error(
      '该平台对直连网页开启了登录/人机风控，无法直接抓取口播正文。建议保存视频后切换到上方「音视频转文字」，或直接粘贴分享文案用 AI 改写。'
    );
  }

  const platNames = { douyin: '抖音', kuaishou: '快手', xhs: '小红书', other: '网页' };
  return {
    platform: platNames[platform] || '网页',
    title: title || '提取的文案',
    author: platNames[platform] || '',
    stats: '已从真实链接解析页面文案',
    text: combined,
  };
}

function formatNum(n) {
  const num = Number(n) || 0;
  if (num >= 10000) return (num / 10000).toFixed(1) + '万';
  return String(num);
}

/**
 * 解析分享链接（抖音/快手/小红书/B站/通用网页）
 */
export async function extractFromLink(rawInput) {
  const url = extractUrlFromShareText(rawInput);
  if (!url) {
    const clean = String(rawInput || '').trim();
    if (!clean) throw new Error('请粘贴视频链接或文字');
    return {
      platform: '文本导入',
      title: clean.slice(0, 18),
      author: '手动粘贴',
      stats: `${clean.length} 字`,
      text: clean,
    };
  }

  const platform = detectPlatform(url);
  try {
    if (platform === 'bilibili') {
      return await extractBilibili(url);
    }
    return await extractGenericSharePage(url, platform);
  } catch (err) {
    const msg = String(err?.message || '');
    if (msg.includes('Failed to fetch') || msg.includes('Load failed') || msg.includes('NetworkError')) {
      throw new Error(
        '浏览器安全策略(CORS)阻止了直接抓取该视频平台网页。建议：① 直接切到「🎧 音视频转字」上传视频/音频转文字；② 或在原App复制文案后粘贴到这里直接做 AI 洗稿改写。'
      );
    }
    throw err;
  }
}

/**
 * 音视频文件转文字（调用 Whisper / 硅基流动 SenseVoice）
 */
export async function extractFromMediaFile(file) {
  if (!file) throw new Error('请选择视频或音频文件');
  const maxMB = 25;
  if (file.size > maxMB * 1024 * 1024) {
    throw new Error(`文件超过 ${maxMB}MB，建议先提取音频或剪短片段再转写`);
  }
  const text = await transcribeAudioFile(file);
  return {
    platform: 'AI 语音转写',
    title: file.name.replace(/\.[^.]+$/, ''),
    author: '本地媒体文件',
    stats: `${(file.size / 1024 / 1024).toFixed(1)} MB · ${text.length} 字`,
    text,
  };
}

/**
 * 调用真实大模型改写文案
 */
export async function rewriteScriptWithAI(sourceText, styleKey) {
  if (!sourceText || !sourceText.trim()) {
    throw new Error('请先提取或输入原始文案');
  }
  const stylePrompts = {
    '': '请对以下文案进行智能润色，保持核心意思不变，让它更口语化、更适合对着提词器自然朗读。',
    dy: '请将以下文案改写成抖音爆款口播风格：前3秒强痛点/反常识钩子，短句节奏紧凑，结尾自然引导点赞评论。',
    ks: '请将以下文案改写成快手接地气口播风格：称呼亲切（如老铁们/家人们），真诚实在、有互动感。',
    xhs: '请将以下文案改写成小红书种草口播风格：真实分享语气、突出核心亮点与使用感受、亲切自然。',
    bili: '请将以下文案改写成B站知识/测评UP主口播风格：逻辑清晰、分点表达、专业有干货，结尾自然引导三连。',
    short: '请将以下文案精炼压缩为 120~180 字左右的快节奏口播稿，只保留最有吸引力的核心信息。',
    expand: '请将以下文案扩写成 350~500 字的完整深度口播稿，补充具体场景细节和情绪共鸣。',
  };

  const userPrompt = `${stylePrompts[styleKey] || stylePrompts['']}\n\n请直接输出改写后的纯台词正文，不要加标题或解释。\n\n原文案：\n${sourceText}`;
  return await callLLM({ userPrompt, temperature: 0.85, maxTokens: 2048 });
}

export function createLiveTranscriber({ onText, onState }) {
  return new VoiceDictation({ onText, onState });
}
