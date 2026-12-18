import subprocess
import os
import shlex
import uuid
import shutil
from collections import deque


def _run(cmd, cwd=None, log_callback=None, timeout=None):
    """Run a command and yield stdout lines.

    - `cmd` may be a list/tuple of args or a shell-like string.
    - Streams stdout line-by-line and forwards to log_callback when provided.
    - On non-zero exit, raises RuntimeError with the recent output for easier debugging.
    """
    if isinstance(cmd, (list, tuple)):
        args = list(cmd)
    else:
        # shlex.split is safer than shell=True; on Windows this still works for typical commands
        args = shlex.split(cmd)

    try:
        proc = subprocess.Popen(
            args,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            cwd=cwd,
            text=True,
            bufsize=1,
        )
    except FileNotFoundError as e:
        raise RuntimeError(f"无法启动命令: {e}")

    last_lines = deque(maxlen=200)
    try:
        # Stream lines from the process stdout
        for raw in proc.stdout:
            if raw is None:
                continue
            line = raw.rstrip('\n')
            last_lines.append(line)
            if log_callback:
                try:
                    log_callback(line)
                except Exception:
                    # logging should not break the pipeline
                    pass
            yield line
        retcode = proc.wait(timeout=timeout)
    except Exception:
        # Ensure process is terminated on unexpected errors
        try:
            proc.kill()
        except Exception:
            pass
        raise

    if retcode != 0:
        snippet = '\n'.join(list(last_lines)[-50:])
        raise RuntimeError(
            f"命令失败 (exit {retcode}): {' '.join(args)}\n最近输出:\n{snippet}"
        )


def _ensure_dir(path):
    os.makedirs(path, exist_ok=True)


def _ffmpeg_available():
    return shutil.which("ffmpeg") is not None


def _ffprobe_get_fps(video, log_callback=None):
    if shutil.which("ffprobe") is None:
        return None
    try:
        args = [
            "ffprobe",
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=r_frame_rate",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
            video,
        ]
        lines = []
        for line in _run(args, log_callback=log_callback):
            lines.append(line)
        if not lines:
            return None
        frac = lines[-1].strip()
        if "/" in frac:
            a, b = frac.split("/")
            try:
                return float(a) / float(b)
            except Exception:
                return None
        try:
            return float(frac)
        except Exception:
            return None
    except Exception:
        return None


def run_pipeline(cfg, log_callback=None):
    out_dir = cfg.get("output_dir") or os.path.join(os.getcwd(), "output")
    _ensure_dir(out_dir)
    video = cfg["video"]
    audio = cfg.get("audio")
    text = cfg.get("text", "").strip()
    wav2lip_ckpt = cfg["wav2lip_checkpoint"]
    tts_model = cfg.get("tts_model")

    # 可配置项：采样率、是否去静默、resize_factor、fps、pads、device、nosmooth、额外参数
    sample_rate = int(cfg.get("sample_rate", 16000))
    remove_silence = bool(cfg.get("remove_silence", True))
    resize_factor = cfg.get("resize_factor")
    fps_cfg = cfg.get("fps")
    pads = cfg.get("pads")
    device = cfg.get("device")
    nosmooth = cfg.get("nosmooth")
    wav2lip_extra_args = cfg.get("wav2lip_extra_args") or []

    # 1. 如果提供文本，先用本地 TTS 生成音频（示例命令，可根据本地 TTS 调整）
    if not audio and text:
        out_wav = os.path.join(out_dir, f"tts_{uuid.uuid4().hex[:8]}.wav")
        # 构造命令为列表以避免在 shell 中解析问题
        if tts_model:
            if not os.path.exists(tts_model):
                if log_callback:
                    log_callback(f"警告: 指定的 tts_model 路径不存在: {tts_model}")
            cmd = ["python", "-m", "TTS", "--model_path", tts_model, "--text", text, "--out_path", out_wav]
        else:
            # 如果没有指定模型路径，尝试使用系统命令 tts（需用户自行配置）
            cmd = ["tts", "--text", text, "--out_path", out_wav]

        if log_callback:
            log_callback(f"生成音频：{out_wav}")
        for _ in _run(cmd, log_callback=log_callback):
            # 已由 _run 将输出转发给 log_callback
            pass
        audio = out_wav

    # 音频预处理：统一采样率、单声道、动态归一化、可选去静默
    if audio:
        pre_audio = os.path.join(out_dir, f"audio_pre_{uuid.uuid4().hex[:8]}.wav")
        if _ffmpeg_available():
            filters = [f"dynaudnorm=f=150"]
            if remove_silence:
                filters.append("silenceremove=1:0:-50dB")
            filter_chain = ",".join(filters)
            ff_cmd = [
                "ffmpeg",
                "-y",
                "-i",
                audio,
                "-ar",
                str(sample_rate),
                "-ac",
                "1",
                "-af",
                filter_chain,
                pre_audio,
            ]
            if log_callback:
                log_callback(f"音频预处理（ffmpeg）生成: {pre_audio}")
            for _ in _run(ff_cmd, log_callback=log_callback):
                pass
            audio = pre_audio
        else:
            if log_callback:
                log_callback("警告: 未检测到 ffmpeg，跳过音频预处理（建议安装 ffmpeg 以提高唇形对齐质量）")

    # 2. 调用 Wav2Lip 进行对口型（假设本地有 Wav2Lip 仓库，且 inference.py 可用）
    out_video = os.path.join(out_dir, f"result_{uuid.uuid4().hex[:8]}.mp4")
    wav2lip_repo_dir = os.path.join(os.getcwd(), "Wav2Lip")

    if not os.path.isdir(wav2lip_repo_dir):
        raise RuntimeError(f"未找到 Wav2Lip 仓库: {wav2lip_repo_dir}. 请将 Wav2Lip 克隆到此目录，或调整配置。")

    inference_script = os.path.join(wav2lip_repo_dir, "inference.py")
    if not os.path.exists(inference_script):
        raise RuntimeError(f"在 {wav2lip_repo_dir} 中未找到 inference.py，请确认 Wav2Lip 仓库完整。")

    cmd_wav2lip = [
        "python",
        "inference.py",
        "--checkpoint_path",
        wav2lip_ckpt,
        "--face",
        video,
        "--audio",
        audio,
        "--outfile",
        out_video,
    ]

    # 自动检测 fps（优先使用用户配置）
    fps = None
    if fps_cfg:
        try:
            fps = float(fps_cfg)
        except Exception:
            fps = None
    if fps is None:
        fps = _ffprobe_get_fps(video, log_callback=log_callback)
    if fps is not None:
        cmd_wav2lip.extend(["--fps", str(int(round(fps)))])

    if resize_factor:
        cmd_wav2lip.extend(["--resize_factor", str(resize_factor)])
    if pads:
        # pads expected as iterable of 4 numbers
        try:
            pads_list = list(map(str, pads))
            cmd_wav2lip.append("--pads")
            cmd_wav2lip.extend(pads_list)
        except Exception:
            # if pads is a string, append as-is
            cmd_wav2lip.extend(["--pads", str(pads)])
    if device:
        cmd_wav2lip.extend(["--device", str(device)])
    if nosmooth:
        cmd_wav2lip.append("--nosmooth")

    # 额外参数
    if wav2lip_extra_args:
        if isinstance(wav2lip_extra_args, (list, tuple)):
            cmd_wav2lip.extend(map(str, wav2lip_extra_args))
        else:
            cmd_wav2lip.extend(shlex.split(str(wav2lip_extra_args)))

    if log_callback:
        log_callback("开始运行 Wav2Lip，生成视频中...")
        log_callback(f"Wav2Lip 参数: {' '.join(map(str, cmd_wav2lip))}")

    for _ in _run(cmd_wav2lip, cwd=wav2lip_repo_dir, log_callback=log_callback):
        pass

    if log_callback:
        log_callback(f"输出文件：{out_video}")

    yield out_video
