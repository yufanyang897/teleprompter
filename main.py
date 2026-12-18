import threading
import tkinter as tk
from tkinter import filedialog, scrolledtext, messagebox
import os
from processor import run_pipeline
from queue import Queue

def select_file(var, filetypes):
    path = filedialog.askopenfilename(filetypes=filetypes)
    if path:
        var.set(path)

def select_folder(var):
    path = filedialog.askdirectory()
    if path:
        var.set(path)

def run_task():
    cfg = {
        "video": video_path.get(),
        "audio": audio_path.get(),
        "text": text_input.get("1.0", "end").strip(),
        "wav2lip_checkpoint": wav2lip_var.get(),
        "tts_model": tts_var.get(),
        "output_dir": out_var.get()
    }
    if not cfg["video"]:
        messagebox.showerror("错误", "请选择视频文件")
        return
    if not cfg["wav2lip_checkpoint"]:
        messagebox.showerror("错误", "请选择 Wav2Lip checkpoint")
        return
    if not cfg["audio"] and not cfg["text"]:
        messagebox.showerror("错误", "请输入文本或选择音频")
        return
    btn_run.config(state="disabled")
    log_box.delete("1.0", "end")

    def target():
        try:
            for _ in run_pipeline(cfg, log_callback):
                pass
            # 在主线程显示完成提示
            root.after(0, lambda: messagebox.showinfo("完成", "生成完成，检查输出目录"))
        except Exception as e:
            root.after(0, lambda: messagebox.showerror("运行出错", str(e)))
        finally:
            # 恢复按钮状态需在主线程执行
            root.after(0, lambda: btn_run.config(state="normal"))

    threading.Thread(target=target, daemon=True).start()

# 线程间安全的日志队列（由后台线程写入，由主线程定期取出显示）
log_queue = Queue()

def log_callback(msg):
    try:
        log_queue.put_nowait(msg)
    except Exception:
        pass

def _process_log_queue():
    try:
        while True:
            msg = log_queue.get_nowait()
            log_box.insert("end", msg + "\n")
            log_box.see("end")
    except Exception:
        # queue.Empty 或其他异常都忽略
        pass
    root.after(100, _process_log_queue)

root = tk.Tk()
root.title("一键对口型 - 题词器")

video_path = tk.StringVar()
audio_path = tk.StringVar()
wav2lip_var = tk.StringVar()
tts_var = tk.StringVar()
out_var = tk.StringVar()

frm = tk.Frame(root)
frm.pack(padx=10, pady=10, fill="x")

tk.Label(frm, text="视频文件:").grid(row=0, column=0, sticky="w")
tk.Entry(frm, textvariable=video_path, width=50).grid(row=0, column=1, padx=5)
tk.Button(frm, text="选择", command=lambda: select_file(video_path, [("Video", "*.mp4;*.mov;*.avi"), ("All","*.*")])).grid(row=0, column=2)

tk.Label(frm, text="音频文件(可选):").grid(row=1, column=0, sticky="w")
tk.Entry(frm, textvariable=audio_path, width=50).grid(row=1, column=1, padx=5)
tk.Button(frm, text="选择", command=lambda: select_file(audio_path, [("Audio", "*.wav;*.mp3"), ("All","*.*")])).grid(row=1, column=2)

tk.Label(frm, text="或 输入文本:").grid(row=2, column=0, sticky="nw")
text_input = tk.Text(frm, width=50, height=4)
text_input.grid(row=2, column=1, padx=5, pady=5, columnspan=2)

tk.Label(frm, text="Wav2Lip checkpoint:").grid(row=3, column=0, sticky="w")
tk.Entry(frm, textvariable=wav2lip_var, width=50).grid(row=3, column=1, padx=5)
tk.Button(frm, text="选择", command=lambda: select_file(wav2lip_var, [("PyTorch","*.pth;*.pt"), ("All","*.*")])).grid(row=3, column=2)

tk.Label(frm, text="TTS 模型/命令路径:").grid(row=4, column=0, sticky="w")
tk.Entry(frm, textvariable=tts_var, width=50).grid(row=4, column=1, padx=5)
tk.Button(frm, text="选择文件/文件夹", command=lambda: select_file(tts_var, [("All","*.*")])).grid(row=4, column=2)

tk.Label(frm, text="输出目录:").grid(row=5, column=0, sticky="w")
tk.Entry(frm, textvariable=out_var, width=50).grid(row=5, column=1, padx=5)
tk.Button(frm, text="选择", command=lambda: select_folder(out_var)).grid(row=5, column=2)

btn_run = tk.Button(root, text="一键成片", command=run_task, bg="#4caf50", fg="white")
btn_run.pack(pady=8)

log_box = scrolledtext.ScrolledText(root, width=80, height=15)
log_box.pack(padx=10, pady=5)

# 启动周期性日志处理（将后台线程的日志安全地投递到 GUI）
root.after(100, _process_log_queue)

root.mainloop()
