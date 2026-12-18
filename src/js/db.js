/**
 * 本地持久化层：
 * - IndexedDB：真正持久保存录制的视频 Blob 与缩略图（刷新/重启 App 不丢失）
 * - localStorage：保存台词库、AI 配置、偏好设置、生成历史
 */

const DB_NAME = 'xinggong_teleprompter_db';
const DB_VERSION = 1;
const STORE_WORKS = 'works';

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_WORKS)) {
        db.createObjectStore(STORE_WORKS, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

export const WorksDB = {
  async list() {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_WORKS, 'readonly');
      const req = tx.objectStore(STORE_WORKS).getAll();
      req.onsuccess = () => {
        const items = req.result || [];
        items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
        resolve(items);
      };
      req.onerror = () => reject(req.error);
    });
  },

  async save(work) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_WORKS, 'readwrite');
      tx.objectStore(STORE_WORKS).put(work);
      tx.oncomplete = () => resolve(work);
      tx.onerror = () => reject(tx.error);
    });
  },

  async get(id) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_WORKS, 'readonly');
      const req = tx.objectStore(STORE_WORKS).get(id);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  },

  async remove(id) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_WORKS, 'readwrite');
      tx.objectStore(STORE_WORKS).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  },

  async clear() {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_WORKS, 'readwrite');
      tx.objectStore(STORE_WORKS).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  },
};

// ==================== 默认台词 & 热门台词库 ====================

const DEFAULT_SCRIPTS = [
  {
    id: 's_demo_1',
    title: '口播开场示范稿',
    date: new Date().toISOString().slice(0, 10),
    content:
      '大家好，欢迎来到今天的口播分享。\n\n以前录一条一分钟的短视频，经常因为忘词卡壳重录十几遍，特别消耗状态。\n\n现在打开星宫提词器，你可以直接把悬浮窗浮在抖音或系统相机上方，或者开启语音跟随模式——你说得快它就滚得快，你停顿它就自动停下来。\n\n眼神自然盯着镜头，一条就能顺畅录完！赶紧试试看吧。',
  },
  {
    id: 's_demo_2',
    title: '直播带货限时福利',
    date: new Date().toISOString().slice(0, 10),
    content:
      '家人们，今天这场福利真的别错过！\n\n平时日常价 199 的爆款好物，今天直播间直接给到限时补贴价，前一百单还额外加赠便携礼盒。\n\n库存就剩最后几十单，点击左下角一号链接，先拍先发，支持七天无理由，放心冲！',
  },
];

export const HOT_SCRIPTS = [
  { id: 'h1', tag: '带货', title: '直播带货·限时福利', stats: '🔥 3.2万赞', date: '热门', author: '@带货一哥', content: '家人们！今天的福利来了！原价199，今天只要99！前100名下单还送精美礼品一份。数量有限，先到先得！赶紧点击下方小黄车下单吧！错过今天再等一年！库存就剩最后50单了，拼手速的时候到了！' },
  { id: 'h2', tag: '口播', title: '口播提效·告别忘词', stats: '🔥 8.6万赞', date: '热门', author: '@科技小明', content: '你还在为录视频忘词而烦恼吗？分享我拍口播一遍过的秘密武器！第一，把台词拆成短句，每行不超过十五个字；第二，提词窗尽量贴近手机摄像头，这样眼神不会飘；第三，打开语音跟随模式，按自己的节奏自然讲。三秒上手，效率翻倍！' },
  { id: 'h3', tag: '知识', title: '认知提升·复利思维', stats: '🔥 15.2万赞', date: '热门', author: '@思维研究所', content: '你知道为什么高手进步越来越快吗？因为他们懂得复利的力量。每天只进步百分之一，一年后你会比现在强三十七倍。但大多数人都在期待一夜逆袭，却对每天的微小积累视而不见。改变，从今天这一小步开始。' },
  { id: 'h4', tag: '搞笑', title: '搞笑段子·打工人日常', stats: '🔥 22.1万赞', date: '热门', author: '@欢乐职场', content: '领导说：小张啊，这个方案今天下班前给我。我看了一眼时间，现在下午五点五十九。我说：好的老板，马上！然后我打开电脑，开始敲字。五分钟后，领导走了。我又关了电脑。这就是打工人的时间管理。点赞的明天都准时下班！' },
  { id: 'h5', tag: 'Vlog', title: '旅行Vlog·三天攻略', stats: '🔥 6.8万赞', date: '热门', author: '@背包旅行家', content: '如果你只有三天假期，那我一定会推荐你来这里。第一天从海边日出开始，顺路吃一碗藏在老巷子里的地道早餐；第二天打卡拍照机位，随手一拍都是大片；第三天留给自由散步，你会看到这座城市最松弛的样子。关注我，解锁更多攻略！' },
  { id: 'h6', tag: '剧情', title: '反转剧情·面试奇遇', stats: '🔥 11.5万赞', date: '热门', author: '@剧说人生', content: '今天去面试，面试官问我最大的缺点是什么。我说：我太诚实了。面试官说：我觉得诚实不算缺点啊。我说：我压根不在乎你怎么觉得。全场沉默了三秒，然后老板笑着鼓掌说：就你了，公关部正缺敢讲真话的人。' },
  { id: 'h7', tag: '带货', title: '美妆测评·持妆实测', stats: '🔥 5.3万赞', date: '热门', author: '@美妆达人CC', content: '姐妹们！今天实测一款号称全天不暗沉的底妆。你们看我脸颊这块的泛红对不对？只取黄豆大小，用湿粉扑轻轻拍开，遮瑕力直接拉满而且完全不假面。带妆八小时后依然清透服帖，链接放在购物车里，干皮油皮都可以冲！' },
  { id: 'h8', tag: '口播', title: '创业感悟·先干再说', stats: '🔥 18.7万赞', date: '热门', author: '@创富笔记', content: '很多人问我做成一件事最关键的是什么？就两个字：行动。一个完美的想法如果不落地，价值就是零；一个只有六十分的想法只要先跑起来，你在过程中就能把它改到九十分。别再等准备好了，今天就开始发第一条内容！' },
  { id: 'h9', tag: '知识', title: '心理学·高情商沟通', stats: '🔥 9.4万赞', date: '热门', author: '@心理研究所', content: '跟人沟通时，如果你想让对方更容易接受你的建议，记住一个技巧：先肯定，再补充。把「但是」换成「同时」。比如「你这个方案很有创意，同时如果预算能压缩一成就更稳妥了」。同样一句话，听感完全不一样，你学会了吗？' },
  { id: 'h10', tag: 'Vlog', title: '探店Vlog·老巷美食', stats: '🔥 4.7万赞', date: '热门', author: '@吃货探店', content: '今天带你们挖一家藏在居民楼底下的宝藏小馆。没有花哨装修，全靠老板一口铁锅撑起二十年口碑。回锅肉肥而不腻，配上一碗刚出锅的白米饭，香到停不下来。地址我放评论区，想吃的记得错峰来，饭点肯定排队！' },
];

export const Storage = {
  getScripts() {
    try {
      const raw = localStorage.getItem('xg_scripts_v2') || localStorage.getItem('tp_scripts');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch {}
    return [...DEFAULT_SCRIPTS];
  },
  saveScripts(list) {
    localStorage.setItem('xg_scripts_v2', JSON.stringify(list));
  },

  getPrefs() {
    const def = {
      fontSize: 22,
      speed: 1.5,
      opacity: 70,
      textColor: '#ffffff',
      mirror: false,
      countdown: 3,
      hardwareKey: true,
    };
    try {
      return { ...def, ...(JSON.parse(localStorage.getItem('xg_prefs_v2')) || {}) };
    } catch {
      return def;
    }
  },
  savePrefs(prefs) {
    localStorage.setItem('xg_prefs_v2', JSON.stringify(prefs));
  },

  getAiHistory() {
    try {
      return JSON.parse(localStorage.getItem('xg_ai_history_v2')) || [];
    } catch {
      return [];
    }
  },
  saveAiHistory(list) {
    localStorage.setItem('xg_ai_history_v2', JSON.stringify(list.slice(0, 50)));
  },

  getFeedbacks() {
    try {
      return JSON.parse(localStorage.getItem('xg_feedback_v2')) || [];
    } catch {
      return [];
    }
  },
  saveFeedbacks(list) {
    localStorage.setItem('xg_feedback_v2', JSON.stringify(list.slice(0, 30)));
  },
};
