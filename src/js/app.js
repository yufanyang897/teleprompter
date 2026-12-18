/**
 * 星宫提词器 v2.0 — 主程序入口
 * 模块化整合：路由、台词库、IndexedDB 成片库、拍摄/悬浮/全屏/遥控/AI写稿/提取洗稿/数字人
 */
import '../styles/main.css';
import { NativeBridge, isAndroidNative } from './bridge.js';
import { WorksDB, HOT_SCRIPTS, Storage } from './db.js';
import { AI_PROVIDERS, loadAiConfig, saveAiConfig, callLLM, testAiConnection } from './ai.js';
import { ShootController } from './shoot.js';
import { FullscreenController } from './fullscreen.js';
import { FloatingController } from './floating.js';
import { DigitalHumanController } from './digitalHuman.js';
import { RemoteController, maybeRenderWebRemoteClient } from './remote.js';
import { VoiceDictation } from './voiceFollow.js';
import { extractFromLink, extractFromMediaFile, rewriteScriptWithAI, createLiveTranscriber } from './extract.js';

// 如果是 Web 端独立遥控页面，直接渲染遥控界面并退出主初始化
if (!maybeRenderWebRemoteClient()) {
  initApp();
}

function esc(str) {
  const d = document.createElement('div');
  d.textContent = String(str ?? '');
  return d.innerHTML;
}

/** 按正常中文口播语速（约 220 字/分钟）估算朗读时长 */
function formatSpeakDuration(text) {
  const clean = String(text || '').replace(/\s+/g, '');
  const len = clean.length;
  if (len === 0) return '0 字 · 0 秒';
  const sec = Math.max(1, Math.round((len / 220) * 60));
  if (sec < 60) return `${len} 字 · 约 ${sec} 秒`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${len} 字 · 约 ${m}分${s > 0 ? s + '秒' : ''}`;
}

let toastTimer = null;
function showToast(msg) {
  const el = document.getElementById('toastBox');
  if (!el) return;
  clearTimeout(toastTimer);
  el.textContent = msg;
  el.classList.add('show');
  toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
}

function initApp() {
  let scripts = Storage.getScripts();
  let prefs = Storage.getPrefs();
  let currentScript = scripts[0] || null;
  let currentPage = 'create';
  let pageHistory = [];
  let pendingFeature = 'shoot';
  let editingScriptId = null;
  let activeWorkId = null;
  let activeWorkUrl = null;
  let worksCache = [];

  const NAV_PAGES = new Set(['lipsync', 'shoot', 'float', 'fullscreen', 'remote']);

  // ==================== 初始化各功能控制器 ====================

  async function saveNewWork({ title, script, duration, blob, thumbnail }) {
    const work = {
      id: 'w_' + Date.now(),
      title: title || '未命名成片',
      script: script || '',
      duration: duration || 1,
      sizeMB: (blob.size / 1024 / 1024).toFixed(1) + 'MB',
      date: new Date().toLocaleDateString('zh-CN'),
      createdAt: Date.now(),
      thumbnail: thumbnail || null,
      blob,
    };
    await WorksDB.save(work);
    await renderWorks();
  }

  const remoteCtrl = new RemoteController({
    onCommand: (action) => handleRemoteCommand(action),
    onToast: showToast,
  });

  const shootCtrl = new ShootController({
    onToast: showToast,
    onWorkSaved: saveNewWork,
    onStatusChange: (st) => remoteCtrl.syncStatus(st),
    esc,
  });

  const fullCtrl = new FullscreenController({
    onToast: showToast,
    onStatusChange: (st) => remoteCtrl.syncStatus(st),
    esc,
  });

  const floatCtrl = new FloatingController({
    onToast: showToast,
  });

  const dhCtrl = new DigitalHumanController({
    onToast: showToast,
    onWorkSaved: saveNewWork,
  });

  // ==================== 统一遥控指令分发 ====================

  function handleRemoteCommand(action) {
    if (currentPage === 'shoot') {
      if (action === 'toggle') shootCtrl.togglePlayPause();
      else if (action === 'play') shootCtrl.togglePlayPause(true);
      else if (action === 'pause') shootCtrl.togglePlayPause(false);
      else if (action === 'prev') shootCtrl.stepScroll(-140);
      else if (action === 'next') shootCtrl.stepScroll(140);
      else if (action === 'faster') shootCtrl.adjustSpeed(0.2);
      else if (action === 'slower') shootCtrl.adjustSpeed(-0.2);
      else if (action === 'fontUp') shootCtrl.adjustFontSize(2);
      else if (action === 'fontDown') shootCtrl.adjustFontSize(-2);
      else if (action === 'reset') shootCtrl.resetScroll();
      else if (action === 'mirror') shootCtrl.toggleMirror();
      else if (action === 'recordToggle') shootCtrl.toggleRecording(prefs.countdown);
      return;
    }

    if (currentPage === 'fullscreen') {
      if (action === 'toggle') fullCtrl.togglePlay();
      else if (action === 'play') fullCtrl.togglePlay(true);
      else if (action === 'pause') fullCtrl.togglePlay(false);
      else if (action === 'prev') fullCtrl.stepScroll(-160);
      else if (action === 'next') fullCtrl.stepScroll(160);
      else if (action === 'faster') fullCtrl.adjustSpeed(0.2);
      else if (action === 'slower') fullCtrl.adjustSpeed(-0.2);
      else if (action === 'fontUp') fullCtrl.adjustFontSize(2);
      else if (action === 'fontDown') fullCtrl.adjustFontSize(-2);
      else if (action === 'reset') fullCtrl.reset();
      else if (action === 'mirror') fullCtrl.toggleMirror();
      return;
    }

    // 在其他页面时，若悬浮窗开着（含 Android 原生悬浮窗 & iPhone 画中画悬浮窗），直接转发控制
    if (floatCtrl.isRunning) {
      floatCtrl.handleRemoteAction(action);
    }
  }

  // ==================== 页面导航 ====================

  function goPage(name, pushHistory = true) {
    if (currentPage === 'shoot' && name !== 'shoot') shootCtrl.stopCamera();
    if (currentPage === 'fullscreen' && name !== 'fullscreen') fullCtrl.exit();

    if (pushHistory && currentPage && currentPage !== name) {
      pageHistory.push(currentPage);
      if (pageHistory.length > 20) pageHistory.shift();
    }

    document.querySelectorAll('.page').forEach((p) => p.classList.remove('active'));
    const target = document.getElementById('page-' + name);
    if (!target) return;
    target.classList.add('active');
    currentPage = name;

    const nav = document.getElementById('bottomNav');
    if (nav) {
      nav.classList.toggle('show', NAV_PAGES.has(name));
      nav.querySelectorAll('.nav-item').forEach((item) => {
        item.classList.toggle('active', item.getAttribute('data-nav') === name);
      });
    }

    // 进入各页面时的生命周期钩子
    if (name === 'create') {
      renderCreateScripts();
      updateAiBadges();
    } else if (name === 'select') {
      renderSelectScripts();
    } else if (name === 'shoot') {
      applyCurrentScriptToEditors();
      shootCtrl.startCamera();
    } else if (name === 'float') {
      applyCurrentScriptToEditors();
      floatCtrl.refreshPermissionBadge();
    } else if (name === 'fullscreen') {
      applyCurrentScriptToEditors();
    } else if (name === 'lipsync') {
      applyCurrentScriptToEditors();
      setTimeout(() => dhCtrl.init(), 60);
    } else if (name === 'hotlines') {
      renderHotScripts('all');
    } else if (name === 'aisettings') {
      loadAiSettingsForm();
    } else if (name === 'mine') {
      updateAiBadges();
    } else if (name === 'preferences') {
      loadPrefsForm();
    } else if (name === 'feedback') {
      renderFeedbacks();
    }
  }

  function goBack() {
    const prev = pageHistory.pop() || 'create';
    goPage(prev, false);
  }

  function applyCurrentScriptToEditors() {
    const s = currentScript || scripts[0];
    if (!s) return;
    shootCtrl.setScript(s.title, s.content);
    fullCtrl.setScript(s.title, s.content);
    floatCtrl.setScript(s.content);
    const dhText = document.getElementById('dhText');
    if (dhText && !dhText.value.trim()) dhText.value = s.content;
  }

  // ==================== 台词库 CRUD ====================

  function renderScriptCardHtml(s, mode) {
    return `
      <div class="script-card p-3 flex flex-col justify-between min-h-[126px] cursor-pointer" data-script-id="${s.id}" data-mode="${mode}">
        <div>
          <div class="flex items-start justify-between gap-1 mb-1.5">
            <div class="text-white text-[13px] font-semibold line1">${esc(s.title)}</div>
            ${mode === 'home' ? `
              <div class="flex gap-1 shrink-0">
                <button class="btn-edit-script text-white/40 text-xs px-1" data-id="${s.id}" title="编辑">✏️</button>
                <button class="btn-del-script text-white/35 text-xs px-1" data-id="${s.id}" title="删除">🗑️</button>
              </div>` : ''}
          </div>
          <div class="text-white/45 text-[11px] leading-relaxed line3">${esc(s.content)}</div>
        </div>
        <div class="flex items-center justify-between mt-2 pt-2 border-t border-white/[0.05] text-[10px] text-white/35">
          <span>${esc(s.date || '')}</span>
          <span class="text-[#60a5fa]/85">${formatSpeakDuration(s.content)}</span>
        </div>
      </div>`;
  }

  function renderCreateScripts() {
    const grid = document.getElementById('scriptGrid');
    const empty = document.getElementById('emptyState');
    const kw = (document.getElementById('searchInput')?.value || '').trim().toLowerCase();
    const list = kw
      ? scripts.filter((s) => (s.title + s.content).toLowerCase().includes(kw))
      : scripts;

    if (!grid) return;
    if (list.length === 0) {
      grid.innerHTML = '';
      empty?.classList.remove('hidden');
      empty?.classList.add('flex');
      return;
    }
    empty?.classList.add('hidden');
    grid.innerHTML = list.map((s) => renderScriptCardHtml(s, 'home')).join('');
  }

  function renderSelectScripts() {
    const grid = document.getElementById('selectGrid');
    if (!grid) return;
    const names = { shoot: '拍摄提词', float: '悬浮提词', fullscreen: '全屏提词', lipsync: 'AI数字人播报' };
    const hint = document.getElementById('selectTargetHint');
    if (hint) hint.textContent = `点击一条台词，立即进入「${names[pendingFeature] || '提词'}」`;
    grid.innerHTML = scripts.map((s) => renderScriptCardHtml(s, 'select')).join('');
  }

  function openScriptModal(scriptObj = null) {
    editingScriptId = scriptObj ? scriptObj.id : null;
    document.getElementById('scriptModalTitle').textContent = scriptObj ? '编辑台词' : '新建台词';
    document.getElementById('editScriptTitle').value = scriptObj ? scriptObj.title : '';
    const content = scriptObj ? scriptObj.content : '';
    document.getElementById('editScriptContent').value = content;
    const metaEl = document.getElementById('editScriptMeta');
    if (metaEl) metaEl.textContent = formatSpeakDuration(content);
    document.getElementById('scriptModal').classList.add('show');
  }

  function closeScriptModal() {
    document.getElementById('scriptModal').classList.remove('show');
    editingScriptId = null;
  }

  function addOrUpdateScript(title, content) {
    const cleanContent = content.trim();
    const cleanTitle = title.trim() || cleanContent.slice(0, 14) || '未命名台词';
    if (!cleanContent) {
      showToast('⚠️ 台词内容不能为空');
      return null;
    }
    const today = new Date().toISOString().slice(0, 10);
    let saved = null;
    if (editingScriptId) {
      const idx = scripts.findIndex((s) => s.id === editingScriptId);
      if (idx >= 0) {
        scripts[idx] = { ...scripts[idx], title: cleanTitle, content: cleanContent, date: today };
        saved = scripts[idx];
      }
    }
    if (!saved) {
      saved = { id: 's_' + Date.now(), title: cleanTitle, content: cleanContent, date: today };
      scripts.unshift(saved);
    }
    currentScript = saved;
    Storage.saveScripts(scripts);
    renderCreateScripts();
    renderSelectScripts();
    return saved;
  }

  // ==================== 成片库 (IndexedDB 持久化) ====================

  async function renderWorks() {
    worksCache = await WorksDB.list();
    const grid = document.getElementById('worksGrid');
    const empty = document.getElementById('worksEmpty');
    const actions = document.getElementById('worksActions');
    const today = new Date().toLocaleDateString('zh-CN');

    const totalEl = document.getElementById('wsTotal');
    const todayEl = document.getElementById('wsToday');
    if (totalEl) totalEl.textContent = String(worksCache.length);
    if (todayEl) todayEl.textContent = String(worksCache.filter((w) => w.date === today).length);

    if (!grid) return;
    if (worksCache.length === 0) {
      grid.innerHTML = '';
      empty?.classList.remove('hidden');
      actions?.classList.add('hidden');
      return;
    }
    empty?.classList.add('hidden');
    actions?.classList.remove('hidden');

    grid.innerHTML = worksCache
      .map((w) => {
        const dur = `${String(Math.floor((w.duration || 0) / 60)).padStart(2, '0')}:${String((w.duration || 0) % 60).padStart(2, '0')}`;
        return `
        <div class="card-dark rounded-2xl overflow-hidden cursor-pointer btn-press work-card" data-wid="${w.id}">
          <div class="relative aspect-[9/14] bg-black flex items-center justify-center">
            ${w.thumbnail ? `<img src="${w.thumbnail}" class="w-full h-full object-cover" />` : '<span class="text-4xl opacity-30">🎬</span>'}
            <div class="absolute inset-0 flex items-center justify-center">
              <div class="w-10 h-10 rounded-full bg-black/55 border border-white/25 flex items-center justify-center text-white text-sm">▶</div>
            </div>
            <span class="absolute bottom-2 right-2 bg-black/70 text-white text-[10px] px-1.5 py-0.5 rounded">${dur}</span>
          </div>
          <div class="p-2.5">
            <div class="text-white text-[12px] font-semibold line1">${esc(w.title)}</div>
            <div class="flex justify-between text-[10px] text-white/40 mt-1">
              <span>${esc(w.date)}</span>
              <span>${esc(w.sizeMB || '')}</span>
            </div>
          </div>
        </div>`;
      })
      .join('');
  }

  async function openWorkPlayer(id) {
    const work = await WorksDB.get(id);
    if (!work || !work.blob) {
      showToast('⚠️ 未找到视频文件');
      return;
    }
    activeWorkId = id;
    if (activeWorkUrl) URL.revokeObjectURL(activeWorkUrl);
    activeWorkUrl = URL.createObjectURL(work.blob);
    document.getElementById('wpTitle').textContent = work.title || '成片预览';
    const video = document.getElementById('wpVideo');
    video.src = activeWorkUrl;
    document.getElementById('worksPlayerModal').classList.add('show');
    video.play().catch(() => {});
  }

  function closeWorkPlayer() {
    const video = document.getElementById('wpVideo');
    if (video) {
      video.pause();
      video.src = '';
    }
    if (activeWorkUrl) {
      URL.revokeObjectURL(activeWorkUrl);
      activeWorkUrl = null;
    }
    activeWorkId = null;
    document.getElementById('worksPlayerModal').classList.remove('show');
  }

  // ==================== AI 模型设置 ====================

  function updateAiBadges() {
    const cfg = loadAiConfig();
    const ok = Boolean(cfg.apiKey?.trim());
    const pName = AI_PROVIDERS[cfg.provider]?.name || cfg.provider;
    const homeBadge = document.getElementById('homeAiBadge');
    const mineBrief = document.getElementById('mineAiBrief');
    if (homeBadge) homeBadge.textContent = ok ? `🤖 ${pName.split(' ')[0]}` : '🤖 配置AI';
    if (mineBrief) mineBrief.textContent = ok ? `已配 ${pName.split(' ')[0]} ›` : '未配置 ›';
  }

  function loadAiSettingsForm() {
    const cfg = loadAiConfig();
    const sel = document.getElementById('aiProviderSelect');
    if (sel) {
      sel.innerHTML = Object.entries(AI_PROVIDERS)
        .map(([k, v]) => `<option value="${k}" ${k === cfg.provider ? 'selected' : ''}>${v.name}</option>`)
        .join('');
    }
    document.getElementById('aiProviderTip').textContent = AI_PROVIDERS[cfg.provider]?.tip || '';
    document.getElementById('aiApiKeyInput').value = cfg.apiKey || '';
    document.getElementById('aiEndpointInput').value = cfg.endpoint || '';
    document.getElementById('aiModelInput').value = cfg.model || '';
    document.getElementById('sttEndpointInput').value = cfg.sttEndpoint || 'https://api.siliconflow.cn/v1';
    document.getElementById('sttApiKeyInput').value = cfg.sttApiKey || '';
    document.getElementById('sttModelInput').value = cfg.sttModel || 'FunAudioLLM/SenseVoiceSmall';
  }

  function collectAiSettingsForm() {
    const prev = loadAiConfig();
    const provider = document.getElementById('aiProviderSelect').value;
    const pInfo = AI_PROVIDERS[provider] || {};
    return {
      ...prev,
      provider,
      apiKey: document.getElementById('aiApiKeyInput').value.trim(),
      endpoint: document.getElementById('aiEndpointInput').value.trim(),
      model: document.getElementById('aiModelInput').value.trim(),
      sttEndpoint: document.getElementById('sttEndpointInput').value.trim() || pInfo.endpoint || prev.sttEndpoint,
      sttApiKey: document.getElementById('sttApiKeyInput').value.trim(),
      sttModel: document.getElementById('sttModelInput').value.trim() || 'FunAudioLLM/SenseVoiceSmall',
      ttsEndpoint: document.getElementById('sttEndpointInput').value.trim() || pInfo.endpoint || prev.ttsEndpoint,
      ttsApiKey: document.getElementById('sttApiKeyInput').value.trim(),
    };
  }

  // ==================== 热门台词 ====================

  function renderHotScripts(tag) {
    const list = document.getElementById('hotScriptList');
    if (!list) return;
    const filtered = tag === 'all' ? HOT_SCRIPTS : HOT_SCRIPTS.filter((h) => h.tag === tag);
    list.innerHTML = filtered
      .map(
        (h) => `
      <div class="card-dark rounded-2xl p-4 space-y-2">
        <div class="flex items-center justify-between text-[11px]">
          <span class="px-2 py-0.5 rounded bg-[#447cff]/20 text-[#60a5fa]">${esc(h.tag)} · ${esc(h.author)}</span>
          <span class="text-amber-400">${esc(h.stats)}</span>
        </div>
        <div class="text-white text-[14px] font-semibold">${esc(h.title)}</div>
        <div class="text-white/55 text-[12px] leading-relaxed line3">${esc(h.content)}</div>
        <div class="flex gap-2 pt-1">
          <button class="btn-hot-use flex-1 py-2 rounded-xl glass-sm text-[#60a5fa] text-[12px] font-medium btn-press" data-hid="${h.id}">📋 导入台词</button>
          <button class="btn-hot-rewrite flex-1 py-2 rounded-xl bg-[#447cff]/20 text-white text-[12px] font-medium btn-press" data-hid="${h.id}">✨ AI洗稿</button>
        </div>
      </div>`
      )
      .join('');
  }

  // ==================== 偏好设置 & 意见记录 ====================

  function loadPrefsForm() {
    document.getElementById('prefCountdown').value = String(prefs.countdown ?? 3);
    document.getElementById('prefFontSize').value = String(prefs.fontSize ?? 20);
    document.getElementById('prefFontVal').textContent = `${prefs.fontSize ?? 20}px`;
    document.getElementById('prefSpeed').value = String(prefs.speed ?? 1.5);
    document.getElementById('prefSpeedVal').textContent = `${prefs.speed ?? 1.5}x`;
  }

  function applyTextColorEverywhere(colorHex) {
    prefs.textColor = colorHex || '#ffffff';
    Storage.savePrefs(prefs);
    shootCtrl.setTextColor(prefs.textColor);
    fullCtrl.setTextColor(prefs.textColor);
    floatCtrl.setTextColor(prefs.textColor);
    document.querySelectorAll('.text-color-dot').forEach((btn) => {
      const isActive = btn.getAttribute('data-color') === prefs.textColor;
      btn.classList.toggle('border-[#447cff]', isActive);
      btn.classList.toggle('border-white/20', !isActive);
    });
  }

  function applyPrefsToControls() {
    const fs = prefs.fontSize ?? 20;
    const sp = prefs.speed ?? 1.5;
    const sf = document.getElementById('shootFontSize');
    const ss = document.getElementById('shootSpeed');
    const flf = document.getElementById('floatFontSize');
    const fls = document.getElementById('floatSpeed');
    const fus = document.getElementById('fullSpeed');
    if (sf) sf.value = String(fs);
    if (ss) ss.value = String(sp);
    if (flf) flf.value = String(fs);
    if (fls) fls.value = String(sp);
    if (fus) fus.value = String(sp);
    applyTextColorEverywhere(prefs.textColor || '#ffffff');
    shootCtrl.updateStyle();
    fullCtrl.updateStyle();
    floatCtrl.syncLiveConfig();
  }

  function renderFeedbacks() {
    const box = document.getElementById('fbList');
    const items = Storage.getFeedbacks();
    if (!box) return;
    if (items.length === 0) {
      box.innerHTML = '<div class="text-center text-white/30 text-xs py-6">暂无记录</div>';
      return;
    }
    box.innerHTML = items
      .map(
        (it) => `<div class="card-dark rounded-xl p-3 text-xs space-y-1">
          <div class="text-white/85 whitespace-pre-wrap">${esc(it.text)}</div>
          <div class="text-white/30 text-[10px]">${esc(it.time)}</div>
        </div>`
      )
      .join('');
  }

  // ==================== 绑定全部交互事件 ====================

  // 1. 通用跳转 & 返回 & 底部导航
  document.addEventListener('click', (e) => {
    const goEl = e.target.closest('[data-go]');
    if (goEl) {
      goPage(goEl.getAttribute('data-go'));
      return;
    }
    const backEl = e.target.closest('[data-back]');
    if (backEl) {
      goBack();
      return;
    }
    const navEl = e.target.closest('[data-nav]');
    if (navEl) {
      goPage(navEl.getAttribute('data-nav'));
      return;
    }
    const featEl = e.target.closest('[data-feature]');
    if (featEl) {
      pendingFeature = featEl.getAttribute('data-feature');
      if (scripts.length === 1) {
        currentScript = scripts[0];
        goPage(pendingFeature);
      } else {
        goPage('select');
      }
      return;
    }
    const closeSheet = e.target.closest('[data-close-sheet]');
    if (closeSheet) {
      document.querySelectorAll('.sheet-overlay').forEach((s) => s.classList.remove('show'));
      return;
    }
  });

  // 遮罩空白点击关闭抽屉
  document.querySelectorAll('.sheet-overlay').forEach((ov) => {
    ov.addEventListener('click', (e) => {
      if (e.target === ov) ov.classList.remove('show');
    });
  });

  // 2. 首页 Tab（创作 / 成片）
  const tabCreate = document.getElementById('tabCreate');
  const tabWorks = document.getElementById('tabWorks');
  tabCreate.onclick = () => {
    document.getElementById('homeCreateView').classList.remove('hidden');
    document.getElementById('homeWorksView').classList.add('hidden');
    tabCreate.className = 'text-white text-[15px] font-semibold pb-1 border-b-2 border-[#447cff] btn-press';
    tabWorks.className = 'text-white/40 text-[15px] font-medium pb-1 border-b-2 border-transparent btn-press';
  };
  tabWorks.onclick = () => {
    document.getElementById('homeCreateView').classList.add('hidden');
    document.getElementById('homeWorksView').classList.remove('hidden');
    document.getElementById('homeWorksView').classList.add('flex');
    tabWorks.className = 'text-white text-[15px] font-semibold pb-1 border-b-2 border-[#447cff] btn-press';
    tabCreate.className = 'text-white/40 text-[15px] font-medium pb-1 border-b-2 border-transparent btn-press';
    renderWorks();
  };

  // 3. 台词列表点击（委托）
  document.getElementById('scriptGrid').addEventListener('click', (e) => {
    const delBtn = e.target.closest('.btn-del-script');
    if (delBtn) {
      e.stopPropagation();
      const id = delBtn.getAttribute('data-id');
      if (confirm('确定删除这条台词吗？')) {
        scripts = scripts.filter((s) => s.id !== id);
        Storage.saveScripts(scripts);
        renderCreateScripts();
        showToast('🗑️ 已删除台词');
      }
      return;
    }
    const editBtn = e.target.closest('.btn-edit-script');
    if (editBtn) {
      e.stopPropagation();
      const s = scripts.find((x) => x.id === editBtn.getAttribute('data-id'));
      if (s) openScriptModal(s);
      return;
    }
    const card = e.target.closest('.script-card');
    if (card) {
      const s = scripts.find((x) => x.id === card.getAttribute('data-script-id'));
      if (s) {
        currentScript = s;
        goPage('shoot');
      }
    }
  });

  document.getElementById('selectGrid').addEventListener('click', (e) => {
    const card = e.target.closest('.script-card');
    if (!card) return;
    const s = scripts.find((x) => x.id === card.getAttribute('data-script-id'));
    if (s) {
      currentScript = s;
      goPage(pendingFeature || 'shoot');
    }
  });

  document.getElementById('btnNewScriptHome').onclick = () => openScriptModal(null);
  document.getElementById('btnPasteScript').onclick = async () => {
    try {
      const clip = (await navigator.clipboard.readText()).trim();
      if (!clip) return showToast('⚠️ 剪贴板为空');
      const saved = addOrUpdateScript(clip.slice(0, 14), clip);
      if (saved) showToast(`📋 已从剪贴板新建台词（${formatSpeakDuration(clip)}）`);
    } catch {
      showToast('⚠️ 无法读取剪贴板，请点「＋ 新建」手动粘贴');
      openScriptModal(null);
    }
  };
  document.getElementById('btnImportTxt').onclick = () => document.getElementById('txtImportInput').click();
  document.getElementById('txtImportInput').onchange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const content = (await file.text()).trim();
      const title = file.name.replace(/\.[^.]+$/, '');
      if (addOrUpdateScript(title, content)) {
        showToast(`📄 已导入「${title}」（${formatSpeakDuration(content)}）`);
      }
    } catch {
      showToast('❌ 读取文本文件失败');
    }
    e.target.value = '';
  };
  document.getElementById('editScriptContent').oninput = (e) => {
    const metaEl = document.getElementById('editScriptMeta');
    if (metaEl) metaEl.textContent = formatSpeakDuration(e.target.value);
  };
  document.getElementById('btnNewScriptSelect').onclick = () => openScriptModal(null);
  document.getElementById('btnCloseScriptModal').onclick = closeScriptModal;
  document.getElementById('btnCancelScript').onclick = closeScriptModal;
  document.getElementById('btnSaveScript').onclick = () => {
    const saved = addOrUpdateScript(
      document.getElementById('editScriptTitle').value,
      document.getElementById('editScriptContent').value
    );
    if (saved) {
      closeScriptModal();
      showToast('✅ 台词已保存');
    }
  };
  document.getElementById('btnToggleSearch').onclick = () => {
    const box = document.getElementById('searchBox');
    box.classList.toggle('hidden');
    if (!box.classList.contains('hidden')) document.getElementById('searchInput').focus();
  };
  document.getElementById('searchInput').oninput = renderCreateScripts;

  // 4. 成片库交互
  document.getElementById('worksGrid').addEventListener('click', (e) => {
    const card = e.target.closest('.work-card');
    if (card) openWorkPlayer(card.getAttribute('data-wid'));
  });
  document.getElementById('btnCloseWp').onclick = closeWorkPlayer;
  document.getElementById('btnWpSaveGallery').onclick = async () => {
    if (!activeWorkId) return;
    const w = await WorksDB.get(activeWorkId);
    if (!w?.blob) return;
    try {
      const ext = (w.blob.type || '').includes('mp4') ? 'mp4' : 'webm';
      const res = await NativeBridge.saveVideoToGallery(w.blob, `xinggong_${Date.now()}.${ext}`);
      showToast(`✅ 已保存到手机相册：${res?.path || ''}`);
    } catch (err) {
      showToast(`❌ 保存失败：${err.message}`);
    }
  };
  document.getElementById('btnWpDelete').onclick = async () => {
    if (!activeWorkId) return;
    if (!confirm('确定删除这条成片视频吗？')) return;
    await WorksDB.remove(activeWorkId);
    closeWorkPlayer();
    await renderWorks();
    showToast('🗑️ 成片已删除');
  };
  document.getElementById('btnClearAllWorks').onclick = async () => {
    if (!confirm('确定清空全部已保存的视频吗？')) return;
    await WorksDB.clear();
    await renderWorks();
    showToast('✅ 已清空全部成片');
  };

  // 5. 拍摄提词交互
  document.getElementById('btnShootBack').onclick = () => {
    shootCtrl.stopCamera();
    goBack();
  };
  document.getElementById('shootVoiceBtn').onclick = () => shootCtrl.toggleVoiceFollow();
  document.getElementById('btnShootFilter').onclick = () => shootCtrl.cycleFilter();
  document.getElementById('btnShootPickScript').onclick = () => {
    pendingFeature = 'shoot';
    goPage('select');
  };
  document.getElementById('shootRecordBtn').onclick = () => shootCtrl.toggleRecording(prefs.countdown ?? 3);
  document.getElementById('btnShootSettings').onclick = () => {
    document.getElementById('shootSettings').classList.toggle('hidden');
  };
  document.getElementById('btnShootFlip').onclick = () => shootCtrl.flipCamera();
  document.getElementById('playPauseBtn').onclick = () => shootCtrl.togglePlayPause();
  document.getElementById('btnShootReset').onclick = () => shootCtrl.resetScroll();
  document.getElementById('btnShootMirror').onclick = () => shootCtrl.toggleMirror();
  ['shootFontSize', 'shootSpeed', 'shootOpacity', 'shootBoxHeight'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.oninput = () => shootCtrl.updateStyle();
  });
  document.querySelectorAll('.text-color-dot').forEach((btn) => {
    btn.onclick = () => {
      applyTextColorEverywhere(btn.getAttribute('data-color'));
      showToast('🎨 已切换提词文字颜色');
    };
  });

  // 6. 悬浮提词交互
  document.getElementById('btnFloatPickScript').onclick = () => {
    pendingFeature = 'float';
    goPage('select');
  };
  document.getElementById('btnRequestOverlay').onclick = async () => {
    await NativeBridge.requestOverlayPermission();
    setTimeout(() => floatCtrl.refreshPermissionBadge(), 800);
  };
  document.getElementById('floatStartBtn').onclick = () => floatCtrl.toggleStartStop();
  document.getElementById('btnCloseWebFloat').onclick = () => floatCtrl.stop();
  document.getElementById('btnFloatApps').onclick = () => document.getElementById('softSheet').classList.add('show');
  document.getElementById('btnFloatSize').onclick = () => document.getElementById('sizeSheet').classList.add('show');
  ['floatSpeed', 'floatFontSize', 'floatOpacity', 'floatMirrorChk'].forEach((id) => {
    document.getElementById(id).oninput = () => floatCtrl.syncLiveConfig();
  });
  document.querySelectorAll('.companion-btn').forEach((btn) => {
    btn.onclick = () => {
      document.getElementById('softSheet').classList.remove('show');
      floatCtrl.launchCompanionApp(btn.getAttribute('data-app'));
    };
  });
  document.querySelectorAll('.float-size-btn').forEach((btn) => {
    btn.onclick = () => {
      floatCtrl.setSizePreset(btn.getAttribute('data-size'));
      document.getElementById('sizeSheet').classList.remove('show');
    };
  });

  // 7. 全屏提词交互
  document.getElementById('btnFullBack').onclick = async () => {
    await fullCtrl.exit();
    goBack();
  };
  document.getElementById('fullVoiceBtn').onclick = () => fullCtrl.toggleVoiceFollow();
  document.getElementById('btnFullRotate').onclick = () => fullCtrl.toggleLandscape();
  document.getElementById('btnFullBrowserMode').onclick = () => fullCtrl.toggleBrowserFullscreen();
  document.getElementById('fullStartBtn').onclick = () => fullCtrl.togglePlay();
  document.getElementById('btnFullReset').onclick = () => fullCtrl.reset();
  document.getElementById('btnFullMirror').onclick = () => fullCtrl.toggleMirror();
  ['fullSpeed', 'fullFontSize'].forEach((id) => {
    document.getElementById(id).oninput = () => fullCtrl.updateStyle();
  });

  // 8. 遥控器交互
  const btnToggleRemote = document.getElementById('btnToggleRemote');
  btnToggleRemote.onclick = async () => {
    const dot = document.getElementById('remoteSwitchDot');
    const info = document.getElementById('remoteQRInfo');
    if (!remoteCtrl.serverRunning) {
      try {
        const res = await remoteCtrl.start(document.getElementById('remoteQrCanvas'));
        if (res.running) {
          btnToggleRemote.classList.replace('bg-white/15', 'bg-[#447cff]');
          dot.classList.replace('translate-x-0', 'translate-x-5');
          info.classList.remove('hidden');
          document.getElementById('remoteUrl').textContent = res.url;
          showToast('✅ 无线遥控服务已启动，另一部手机扫码即可控制');
        }
      } catch (err) {
        showToast(`❌ 启动失败：${err.message}`);
      }
    } else {
      await remoteCtrl.stop();
      btnToggleRemote.classList.replace('bg-[#447cff]', 'bg-white/15');
      dot.classList.replace('translate-x-5', 'translate-x-0');
      info.classList.add('hidden');
      showToast('已关闭无线遥控服务');
    }
  };
  document.getElementById('btnCopyRemoteUrl').onclick = () => {
    const url = document.getElementById('remoteUrl').textContent;
    navigator.clipboard?.writeText(url).then(() => showToast('📋 遥控地址已复制'));
  };
  const chkHwKey = document.getElementById('chkHardwareKey');
  chkHwKey.checked = prefs.hardwareKey !== false;
  chkHwKey.onchange = () => {
    prefs.hardwareKey = chkHwKey.checked;
    Storage.savePrefs(prefs);
    remoteCtrl.setHardwareKeys(prefs.hardwareKey);
    showToast(prefs.hardwareKey ? '🔊 已开启音量键/蓝牙自拍杆遥控' : '已关闭硬件按键遥控');
  };

  // 9. 数字人播报交互
  let dhTtsMode = isAndroidNative() ? 'native' : 'online';
  document.querySelectorAll('.dh-tab').forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll('.dh-tab').forEach((b) => {
        b.classList.remove('bg-[#447cff]/25', 'text-white');
        b.classList.add('text-white/45');
      });
      btn.classList.add('bg-[#447cff]/25', 'text-white');
      btn.classList.remove('text-white/45');
      document.querySelectorAll('.dh-panel').forEach((p) => p.classList.add('hidden'));
      document.getElementById(btn.getAttribute('data-dhtab'))?.classList.remove('hidden');
    };
  });
  function syncDhCalibSliders() {
    const lm = dhCtrl.landmarks;
    const my = document.getElementById('dhMouthY');
    const mw = document.getElementById('dhMouthScale');
    const ey = document.getElementById('dhEyeY');
    if (my) my.value = String(lm.mouthY);
    if (mw) mw.value = String(lm.mouthW);
    if (ey) ey.value = String(lm.eyeY);
  }

  document.querySelectorAll('.dh-style-btn').forEach((btn) => {
    btn.onclick = async () => {
      document.querySelectorAll('.dh-style-btn').forEach((b) => {
        b.classList.remove('border-[#447cff]');
        b.classList.add('border-transparent');
      });
      btn.classList.add('border-[#447cff]');
      btn.classList.remove('border-transparent');
      await dhCtrl.selectPreset(btn.getAttribute('data-style'));
      syncDhCalibSliders();
      document.getElementById('dhPhotoControls').classList.add('hidden');
    };
  });
  document.getElementById('dhSubToggle').onchange = (e) => {
    dhCtrl.setShowSubtitle(e.target.checked);
  };
  document.getElementById('btnDhToggleCalib').onclick = () => {
    syncDhCalibSliders();
    document.getElementById('dhPhotoControls').classList.toggle('hidden');
  };
  document.getElementById('btnDhPhoto').onclick = () => document.getElementById('dhPhotoInput').click();
  document.getElementById('btnDhVideo').onclick = () => document.getElementById('dhVideoInput').click();
  document.getElementById('dhPhotoInput').onchange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      await dhCtrl.loadPhotoFile(file);
      syncDhCalibSliders();
      document.getElementById('dhPhotoControls').classList.remove('hidden');
      showToast('✅ 照片已加载，请用下方滑块对齐嘴部和眼部虚线');
    } catch (err) {
      showToast(`❌ ${err.message}`);
    }
  };
  document.getElementById('dhVideoInput').onchange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      showToast('⏳ 正在提取视频画面...');
      await dhCtrl.loadVideoFrameFile(file);
      syncDhCalibSliders();
      document.getElementById('dhPhotoControls').classList.remove('hidden');
      showToast('✅ 视频画面已提取，请用下方滑块对齐五官');
    } catch (err) {
      showToast(`❌ ${err.message}`);
    }
  };
  document.getElementById('dhMouthY').oninput = (e) => dhCtrl.setLandmarks({ mouthY: e.target.value });
  document.getElementById('dhMouthScale').oninput = (e) => dhCtrl.setLandmarks({ mouthW: e.target.value });
  document.getElementById('dhEyeY').oninput = (e) => dhCtrl.setLandmarks({ eyeY: e.target.value });

  document.getElementById('btnDhTtsNative').onclick = () => {
    dhTtsMode = 'native';
    document.getElementById('btnDhTtsNative').className = 'flex-1 py-2 rounded-lg text-[11px] bg-[#447cff]/25 border border-[#447cff]/50 text-white btn-press';
    document.getElementById('btnDhTtsOnline').className = 'flex-1 py-2 rounded-lg text-[11px] border border-white/15 text-white/60 btn-press';
  };
  document.getElementById('btnDhTtsOnline').onclick = () => {
    dhTtsMode = 'online';
    document.getElementById('btnDhTtsOnline').className = 'flex-1 py-2 rounded-lg text-[11px] bg-[#447cff]/25 border border-[#447cff]/50 text-white btn-press';
    document.getElementById('btnDhTtsNative').className = 'flex-1 py-2 rounded-lg text-[11px] border border-white/15 text-white/60 btn-press';
  };
  document.getElementById('dhRate').oninput = (e) => {
    document.getElementById('dhRateVal').textContent = `${e.target.value}x`;
  };
  document.getElementById('btnDhAiGen').onclick = async () => {
    const btn = document.getElementById('btnDhAiGen');
    btn.disabled = true;
    btn.textContent = '⏳ 生成中...';
    try {
      const text = await dhCtrl.generateScriptWithAI(
        document.getElementById('dhTopic').value,
        document.getElementById('dhAiLen').value
      );
      document.getElementById('dhText').value = text;
      showToast('✅ AI 口播文案已生成并填入');
    } catch (err) {
      showToast(`❌ ${err.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = '✨ 真AI生成口播稿';
    }
  };
  document.getElementById('dhSpeakBtn').onclick = async () => {
    if (dhCtrl.state.speaking) {
      dhCtrl.stop();
      return;
    }
    try {
      await dhCtrl.speak({
        text: document.getElementById('dhText').value,
        rate: parseFloat(document.getElementById('dhRate').value),
        engine: dhTtsMode,
        autoRecord: false,
      });
    } catch (err) {
      showToast(`❌ ${err.message}`);
    }
  };
  document.getElementById('dhRecordBtn').onclick = async () => {
    if (dhCtrl.state.recording) {
      dhCtrl.stopRecording();
      dhCtrl.stop();
      return;
    }
    try {
      await dhCtrl.speak({
        text: document.getElementById('dhText').value,
        rate: parseFloat(document.getElementById('dhRate').value),
        engine: dhTtsMode,
        autoRecord: true,
      });
    } catch (err) {
      showToast(`❌ ${err.message}`);
    }
  };
  document.getElementById('btnDhSaveGallery').onclick = async () => {
    try {
      const res = await dhCtrl.saveRecordedToGallery();
      showToast(`✅ 已保存到手机相册：${res?.path || ''}`);
    } catch (err) {
      showToast(`❌ ${err.message}`);
    }
  };
  document.getElementById('btnDhClearRes').onclick = () => {
    document.getElementById('dhResult').classList.add('hidden');
    document.getElementById('dhResultVideo').src = '';
    dhCtrl.recordedBlob = null;
  };

  // 10. AI 写台词（真 LLM + 真语音输入）
  const awDictation = new VoiceDictation({
    onText: (txt, isFinal) => {
      if (isFinal) {
        const kwEl = document.getElementById('awKeywords');
        kwEl.value = kwEl.value ? `${kwEl.value}，${txt}` : txt;
      }
    },
    onState: (st, msg) => {
      const btn = document.getElementById('btnAwVoice');
      if (st === 'listening') {
        btn.textContent = '⏹ 停止聆听';
        btn.classList.add('bg-red-500/30', 'text-red-300');
      } else {
        btn.textContent = '🎤 语音输入';
        btn.classList.remove('bg-red-500/30', 'text-red-300');
        if (st === 'error' && msg) showToast(`⚠️ ${msg}`);
      }
    },
  });
  document.getElementById('btnAwVoice').onclick = () => {
    if (awDictation.running) awDictation.stop();
    else awDictation.start('zh-CN');
  };
  document.getElementById('btnAwExample').onclick = () => {
    const demos = [
      ['知识口播', '早起效率翻倍的3个反常识习惯', '开头前3秒抓人眼球，短句有力'],
      ['直播带货', '便携挂脖小风扇，冰敷降温，续航12小时', '突出夏日痛点与限时福利价'],
      ['好物种草', '平价控油定妆喷雾，油皮实测8小时不脱妆', '姐妹聊天口吻，真诚分享'],
    ];
    const pick = demos[Math.floor(Math.random() * demos.length)];
    document.getElementById('awType').value = pick[0];
    document.getElementById('awKeywords').value = pick[1];
    document.getElementById('awReq').value = pick[2];
  };
  document.getElementById('btnAwGenerate').onclick = async () => {
    const type = document.getElementById('awType').value.trim();
    const keywords = document.getElementById('awKeywords').value.trim();
    const req = document.getElementById('awReq').value.trim();
    const platform = document.getElementById('awPlatform').value;
    const length = document.getElementById('awLength').value;
    if (!type && !keywords) {
      showToast('⚠️ 请至少填写台词类型或关键词');
      return;
    }
    const btn = document.getElementById('btnAwGenerate');
    btn.disabled = true;
    btn.textContent = '⏳ 正在调用 AI 创作中...';
    try {
      const prompt = `请为「${platform}」平台创作一段口播视频台词。\n- 台词类型：${type || '短视频口播'}\n- 核心主题/关键词：${keywords || type}\n- 目标字数：约 ${length} 字\n${req ? `- 特殊要求：${req}\n` : ''}\n要求：直接输出适合对着提词器朗读的口语化纯文本，有强开场钩子、分段清晰、结尾自然互动，不要加标题和多余说明。`;
      const content = await callLLM({ userPrompt: prompt, temperature: 0.85, maxTokens: 2048 });
      document.getElementById('awResultText').value = content;
      document.getElementById('awResultBox').classList.remove('hidden');

      const hist = Storage.getAiHistory();
      hist.unshift({
        id: 'aw_' + Date.now(),
        title: `${type || platform} · ${keywords.slice(0, 12)}`,
        platform,
        content,
        time: new Date().toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }),
      });
      Storage.saveAiHistory(hist);
      showToast('✅ AI 台词创作完成！');
    } catch (err) {
      showToast(`❌ ${err.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = '✨ AI 生成爆款台词';
    }
  };
  document.getElementById('btnAwCopy').onclick = () => {
    const t = document.getElementById('awResultText').value;
    navigator.clipboard?.writeText(t).then(() => showToast('📋 已复制台词'));
  };
  document.getElementById('btnAwSaveScript').onclick = () => {
    const content = document.getElementById('awResultText').value;
    const title = document.getElementById('awType').value.trim() || document.getElementById('awKeywords').value.trim().slice(0, 14);
    if (addOrUpdateScript(title, content)) showToast('💾 已保存到「我的台词」');
  };
  document.getElementById('btnAwUseShoot').onclick = () => {
    const content = document.getElementById('awResultText').value;
    const title = document.getElementById('awType').value.trim() || 'AI创作台词';
    if (addOrUpdateScript(title, content)) goPage('shoot');
  };
  document.getElementById('btnAwHistory').onclick = () => {
    const list = Storage.getAiHistory();
    const box = document.getElementById('awHistoryList');
    box.innerHTML =
      list.length === 0
        ? '<div class="text-center text-white/35 text-xs py-8">暂无生成历史</div>'
        : list
            .map(
              (h, i) => `
          <div class="card-dark rounded-xl p-3 space-y-1.5 cursor-pointer aw-hist-item" data-idx="${i}">
            <div class="flex justify-between text-[11px] text-[#60a5fa]"><span>${esc(h.title)}</span><span class="text-white/30">${esc(h.time)}</span></div>
            <div class="text-white/70 text-[12px] line3">${esc(h.content)}</div>
          </div>`
            )
            .join('');
    document.getElementById('awHistorySheet').classList.add('show');
  };
  document.getElementById('awHistoryList').addEventListener('click', (e) => {
    const item = e.target.closest('.aw-hist-item');
    if (!item) return;
    const h = Storage.getAiHistory()[Number(item.getAttribute('data-idx'))];
    if (h) {
      document.getElementById('awResultText').value = h.content;
      document.getElementById('awResultBox').classList.remove('hidden');
      document.getElementById('awHistorySheet').classList.remove('show');
    }
  });

  // 11. 提取文字 + AI 洗稿
  function showExtractedResult({ title, author, stats, text }) {
    document.getElementById('extractVideoTitle').textContent = title || '提取结果';
    document.getElementById('extractVideoMeta').textContent = [author, stats].filter(Boolean).join(' · ');
    document.getElementById('extractedText').value = text || '';
    document.getElementById('extractResult').classList.remove('hidden');
    document.getElementById('rewriteResultBox').classList.add('hidden');
  }

  document.querySelectorAll('.ext-tab').forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll('.ext-tab').forEach((b) => {
        b.classList.remove('bg-[#447cff]/25', 'text-white');
        b.classList.add('text-white/45');
      });
      btn.classList.add('bg-[#447cff]/25', 'text-white');
      btn.classList.remove('text-white/45');
      document.querySelectorAll('.ext-panel').forEach((p) => p.classList.add('hidden'));
      document.getElementById(btn.getAttribute('data-exttab'))?.classList.remove('hidden');
    };
  });

  document.getElementById('btnDoExtractLink').onclick = async () => {
    const btn = document.getElementById('btnDoExtractLink');
    btn.disabled = true;
    btn.textContent = '⏳ 正在解析...';
    try {
      const res = await extractFromLink(document.getElementById('extractUrl').value);
      showExtractedResult(res);
      showToast('✅ 提取成功');
    } catch (err) {
      showToast(`⚠️ ${err.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = '🔍 解析提取文案';
    }
  };

  document.getElementById('btnPickMediaFile').onclick = () => document.getElementById('extractMediaInput').click();
  document.getElementById('extractMediaInput').onchange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const st = document.getElementById('extractFileStatus');
    st.classList.remove('hidden');
    try {
      const res = await extractFromMediaFile(file);
      showExtractedResult(res);
      showToast('✅ 音视频转文字完成');
    } catch (err) {
      showToast(`❌ ${err.message}`);
    } finally {
      st.classList.add('hidden');
      e.target.value = '';
    }
  };

  let liveBuffer = '';
  const liveTranscriber = createLiveTranscriber({
    onText: (txt, isFinal) => {
      const preview = isFinal ? ((liveBuffer += (liveBuffer ? '\n' : '') + txt), liveBuffer) : `${liveBuffer}${liveBuffer ? '\n' : ''}${txt}`;
      showExtractedResult({ title: '实时听写台词', author: '语音转写', stats: `${preview.length} 字`, text: preview });
    },
    onState: (st, msg) => {
      const btn = document.getElementById('btnLiveTranscribe');
      const lab = document.getElementById('liveTranscribeStatus');
      if (st === 'listening') {
        btn.textContent = '⏹ 停止实时听写';
        lab.textContent = '🔴 正在实时听写，直接说话即可...';
      } else {
        btn.textContent = '🎤 开始实时听写';
        lab.textContent = msg || '已停止';
      }
    },
  });
  document.getElementById('btnLiveTranscribe').onclick = () => {
    if (liveTranscriber.running) {
      liveTranscriber.stop();
    } else {
      liveBuffer = document.getElementById('extractedText').value.trim();
      liveTranscriber.start('zh-CN');
    }
  };

  document.getElementById('btnCopyExtracted').onclick = () => {
    navigator.clipboard?.writeText(document.getElementById('extractedText').value).then(() => showToast('📋 已复制文案'));
  };
  document.getElementById('btnSaveExtracted').onclick = () => {
    const title = document.getElementById('extractVideoTitle').textContent || '提取文案';
    const content = document.getElementById('extractedText').value;
    if (addOrUpdateScript(title, content)) showToast('💾 已保存为台词');
  };
  document.getElementById('btnAiRewrite').onclick = async () => {
    const btn = document.getElementById('btnAiRewrite');
    btn.disabled = true;
    btn.textContent = '⏳...';
    try {
      const rewritten = await rewriteScriptWithAI(
        document.getElementById('extractedText').value,
        document.getElementById('rewriteStyle').value
      );
      document.getElementById('rewriteResultText').value = rewritten;
      document.getElementById('rewriteResultBox').classList.remove('hidden');
      showToast('✅ AI 洗稿改写完成');
    } catch (err) {
      showToast(`❌ ${err.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = '✨ 改写';
    }
  };
  document.getElementById('btnUseRewrite').onclick = () => {
    document.getElementById('extractedText').value = document.getElementById('rewriteResultText').value;
    showToast('✅ 已替换为改写版本');
  };
  document.getElementById('btnSaveRewrite').onclick = () => {
    const title = (document.getElementById('extractVideoTitle').textContent || 'AI改写') + ' (改写)';
    if (addOrUpdateScript(title, document.getElementById('rewriteResultText').value)) {
      showToast('💾 改写版已存入台词库');
    }
  };

  // 12. 热门台词交互
  document.querySelectorAll('.hot-tag').forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll('.hot-tag').forEach((b) => {
        b.classList.remove('bg-[#447cff]', 'text-white');
        b.classList.add('bg-[#1a1a32]', 'text-white/60');
      });
      btn.classList.add('bg-[#447cff]', 'text-white');
      btn.classList.remove('bg-[#1a1a32]', 'text-white/60');
      renderHotScripts(btn.getAttribute('data-tag'));
    };
  });
  document.getElementById('hotScriptList').addEventListener('click', (e) => {
    const useBtn = e.target.closest('.btn-hot-use');
    if (useBtn) {
      const h = HOT_SCRIPTS.find((x) => x.id === useBtn.getAttribute('data-hid'));
      if (h && addOrUpdateScript(h.title, h.content)) showToast(`✅ 已导入：${h.title}`);
      return;
    }
    const rwBtn = e.target.closest('.btn-hot-rewrite');
    if (rwBtn) {
      const h = HOT_SCRIPTS.find((x) => x.id === rwBtn.getAttribute('data-hid'));
      if (h) {
        goPage('extract');
        showExtractedResult({ title: h.title, author: h.author, stats: h.stats, text: h.content });
        showToast('💡 已载入热门台词，点击下方「✨ 改写」即可AI洗稿');
      }
    }
  });

  // 13. AI 模型设置交互
  document.getElementById('aiProviderSelect').onchange = (e) => {
    const p = AI_PROVIDERS[e.target.value];
    if (!p) return;
    document.getElementById('aiProviderTip').textContent = p.tip || '';
    document.getElementById('aiEndpointInput').value = p.endpoint || '';
    document.getElementById('aiModelInput').value = p.model || '';
    if (p.sttModel) {
      document.getElementById('sttEndpointInput').value = p.endpoint;
      document.getElementById('sttModelInput').value = p.sttModel;
    }
  };
  document.getElementById('btnSaveAiCfg').onclick = () => {
    const cfg = collectAiSettingsForm();
    saveAiConfig(cfg);
    updateAiBadges();
    showToast('💾 AI 模型配置已保存');
  };
  document.getElementById('btnTestAiCfg').onclick = async () => {
    const cfg = collectAiSettingsForm();
    saveAiConfig(cfg);
    const resEl = document.getElementById('aiTestResult');
    resEl.classList.remove('hidden');
    resEl.className = 'text-[11px] text-center py-1 text-amber-400';
    resEl.textContent = '⏳ 正在测试 API 连接...';
    try {
      const reply = await testAiConnection(cfg);
      resEl.className = 'text-[11px] text-center py-1 text-emerald-400';
      resEl.textContent = `✅ 连接成功！模型回复：${reply}`;
      updateAiBadges();
      showToast('✅ API 连接正常');
    } catch (err) {
      resEl.className = 'text-[11px] text-center py-1 text-red-400';
      resEl.textContent = `❌ 连接失败：${err.message}`;
    }
  };

  // 14. 偏好设置 & 意见记录
  document.getElementById('prefFontSize').oninput = (e) => {
    document.getElementById('prefFontVal').textContent = `${e.target.value}px`;
  };
  document.getElementById('prefSpeed').oninput = (e) => {
    document.getElementById('prefSpeedVal').textContent = `${e.target.value}x`;
  };
  document.getElementById('btnSavePrefs').onclick = () => {
    prefs.countdown = parseInt(document.getElementById('prefCountdown').value, 10);
    prefs.fontSize = parseInt(document.getElementById('prefFontSize').value, 10);
    prefs.speed = parseFloat(document.getElementById('prefSpeed').value);
    Storage.savePrefs(prefs);
    applyPrefsToControls();
    showToast('✅ 偏好设置已保存');
  };
  document.getElementById('btnSubmitFb').onclick = () => {
    const txt = document.getElementById('fbText').value.trim();
    if (!txt) return showToast('⚠️ 请输入内容');
    const items = Storage.getFeedbacks();
    items.unshift({ text: txt, time: new Date().toLocaleString('zh-CN') });
    Storage.saveFeedbacks(items);
    document.getElementById('fbText').value = '';
    renderFeedbacks();
    showToast('✅ 已保存');
  };

  // ==================== 启动初始化 ====================
  renderCreateScripts();
  renderWorks();
  updateAiBadges();
  applyPrefsToControls();
  remoteCtrl.initListeners();
  remoteCtrl.setHardwareKeys(prefs.hardwareKey !== false);

  // 注册 Service Worker，支持添加到 iPhone/Android 主屏幕后离线秒开
  if ('serviceWorker' in navigator && !isAndroidNative()) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}
