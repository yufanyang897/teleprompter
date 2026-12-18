/**
 * 极速硬编真 MP4 画中画视频生成器 (WebCodecs H.264 + mp4-muxer)
 * 彻底解决 iPhone Safari 切后台后 canvas.captureStream() 画中画黑屏/无画面问题：
 * 将整篇滚动台词在约 0.5~1.5 秒内硬编为标准 H.264 MP4 视频，交由 iOS 系统媒体进程解码播放，
 * 切到桌面/抖音/快手/小红书等任意支持画中画的 App 后 100% 保持清晰画面与丝滑滚动，
 * 且支持 iOS 原生画中画播放/暂停/快退10秒按键和实时 playbackRate 调速！
 */
import { Muxer, ArrayBufferTarget } from 'mp4-muxer';

export function supportsWebCodecsMp4() {
  return typeof window !== 'undefined' &&
    typeof window.VideoEncoder === 'function' &&
    typeof window.VideoFrame === 'function';
}

function wrapLines(ctx, text, maxW) {
  const paragraphs = String(text || '请先选择台词').split('\n');
  const lines = [];
  for (const para of paragraphs) {
    if (!para) {
      lines.push('');
      continue;
    }
    let cur = '';
    for (const ch of para) {
      const next = cur + ch;
      if (ctx.measureText(next).width > maxW && cur) {
        lines.push(cur);
        cur = ch;
      } else {
        cur = next;
      }
    }
    if (cur) lines.push(cur);
  }
  return lines;
}

/**
 * 将台词硬编为标准 H.264 MP4 Blob
 * 基准滚速 = 1.0x（后续播放时直接通过 video.playbackRate 0.4x~3.5x 无损实时调速）
 */
export async function encodeTeleprompterMp4({
  text,
  fontSize = 18,
  textColor = '#ffffff',
  mirror = false,
  onProgress,
}) {
  if (!supportsWebCodecsMp4()) {
    throw new Error('当前设备不支持 WebCodecs 硬编');
  }

  // 480x272（均为 16 的倍数，H.264 硬件编码最省内存、画中画下清晰锐利）
  const W = 480;
  const H = 272;
  const FPS = 18;
  const frameDurUs = Math.round(1_000_000 / FPS);

  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d', { alpha: false });

  const fontPx = Math.max(20, Math.min(44, Math.round(fontSize * 1.45)));
  const lineH = Math.round(fontPx * 1.48);
  ctx.font = `600 ${fontPx}px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif`;

  const lines = wrapLines(ctx, text, W - 44);
  const guideY = Math.round(H * 0.34);
  const totalScrollPx = Math.max(H * 0.6, lines.length * lineH + H * 0.55);

  // 基准 1.0x 速度：每秒滚 34px（最长限制 180 秒，确保极速出片且低内存）
  const basePxPerSec = 34;
  const durationSec = Math.max(6, Math.min(180, Math.ceil(totalScrollPx / basePxPerSec)));
  const totalFrames = durationSec * FPS;

  const muxer = new Muxer({
    target: new ArrayBufferTarget(),
    video: {
      codec: 'avc',
      width: W,
      height: H,
    },
    fastStart: 'in-memory',
  });

  let encodeError = null;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: (err) => { encodeError = err; },
  });

  // 优先测试 Baseline Level 3.1，不兼容时降级
  const codecCandidates = ['avc1.42001f', 'avc1.42E01E', 'avc1.4d001f'];
  let chosenCodec = null;
  for (const c of codecCandidates) {
    try {
      const sup = await VideoEncoder.isConfigSupported({
        codec: c,
        width: W,
        height: H,
        bitrate: 550_000,
        framerate: FPS,
      });
      if (sup?.supported) {
        chosenCodec = c;
        break;
      }
    } catch {}
  }
  if (!chosenCodec) {
    throw new Error('未找到可用的 H.264 硬件编码器');
  }

  encoder.configure({
    codec: chosenCodec,
    width: W,
    height: H,
    bitrate: 550_000,
    framerate: FPS,
    hardwareAcceleration: 'prefer-hardware',
  });

  const topGrad = ctx.createLinearGradient(0, 0, 0, 38);
  topGrad.addColorStop(0, 'rgba(9,11,26,0.96)');
  topGrad.addColorStop(1, 'rgba(9,11,26,0)');

  const botGrad = ctx.createLinearGradient(0, H - 38, 0, H);
  botGrad.addColorStop(0, 'rgba(9,11,26,0)');
  botGrad.addColorStop(1, 'rgba(9,11,26,0.96)');

  for (let i = 0; i < totalFrames; i++) {
    if (encodeError) throw encodeError;

    // 控制编码队列防爆内存
    while (encoder.encodeQueueSize > 8) {
      await new Promise((r) => setTimeout(r, 8));
    }

    const offset = (i / FPS) * basePxPerSec;

    // 绘制一帧清晰高对比提词画面
    ctx.fillStyle = '#090b1a';
    ctx.fillRect(0, 0, W, H);

    // 蓝紫阅读参考线
    ctx.fillStyle = 'rgba(68, 124, 255, 0.58)';
    ctx.fillRect(14, guideY, W - 28, 2);

    ctx.save();
    if (mirror) {
      ctx.translate(W, 0);
      ctx.scale(-1, 1);
    }
    ctx.font = `600 ${fontPx}px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';

    const startY = guideY + 10 - offset;
    for (let li = 0; li < lines.length; li++) {
      const y = startY + li * lineH;
      if (y < -lineH || y > H + lineH) continue;
      const dist = Math.abs(y - guideY);
      ctx.globalAlpha = dist < lineH * 0.9 ? 1 : 0.68;
      ctx.fillStyle = textColor || '#ffffff';
      ctx.fillText(lines[li], W / 2, y);
    }
    ctx.globalAlpha = 1;
    ctx.restore();

    ctx.fillStyle = topGrad;
    ctx.fillRect(0, 0, W, 38);
    ctx.fillStyle = botGrad;
    ctx.fillRect(0, H - 38, W, 38);

    const frame = new VideoFrame(canvas, {
      timestamp: i * frameDurUs,
      duration: frameDurUs,
    });
    encoder.encode(frame, { keyFrame: i % (FPS * 2) === 0 });
    frame.close();

    if (i % 15 === 0) {
      onProgress?.(Math.min(99, Math.round((i / totalFrames) * 100)));
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  await encoder.flush();
  encoder.close();
  muxer.finalize();
  onProgress?.(100);

  return new Blob([muxer.target.buffer], { type: 'video/mp4' });
}
