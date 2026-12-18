/**
 * 屏幕常亮管理器 (Screen Wake Lock API)
 * 防止在拍摄提词 / 全屏提词读长稿时手机自动变暗锁屏
 */
let wakeLockSentinel = null;
let wantWakeLock = false;

async function requestLock() {
  if (!wantWakeLock || !('wakeLock' in navigator)) return;
  try {
    wakeLockSentinel = await navigator.wakeLock.request('screen');
    wakeLockSentinel.addEventListener('release', () => {
      wakeLockSentinel = null;
    });
  } catch {}
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && wantWakeLock && !wakeLockSentinel) {
    requestLock();
  }
});

export const WakeLock = {
  async enable() {
    wantWakeLock = true;
    await requestLock();
  },
  async disable() {
    wantWakeLock = false;
    if (wakeLockSentinel) {
      try {
        await wakeLockSentinel.release();
      } catch {}
      wakeLockSentinel = null;
    }
  },
};
