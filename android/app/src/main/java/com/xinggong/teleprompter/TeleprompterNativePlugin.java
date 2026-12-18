package com.xinggong.teleprompter;

import android.Manifest;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.provider.Settings;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.util.Base64;

import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

/**
 * 星宫提词器 Android 原生桥接插件：
 * 1. 真·系统级悬浮窗管理 (SYSTEM_ALERT_WINDOW)
 * 2. 第三方拍摄 App 拉起（抖音/快手/剪映/小红书/B站/系统相机）
 * 3. 原生连续语音识别（驱动 AI 语音跟随滚动 & 语音输入）
 * 4. 原生离线 TTS 合成真实音频文件（驱动数字人真实音频口型 + 有声视频导出）
 * 5. 保存录制视频到 Android 系统相册 (MediaStore)
 * 6. 实体音量键 / 蓝牙自拍杆遥控监听
 */
@CapacitorPlugin(name = "TeleprompterNative")
public class TeleprompterNativePlugin extends Plugin {

    private static volatile TeleprompterNativePlugin activeInstance;
    private static volatile boolean hardwareKeyEnabled = false;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private SpeechRecognizer speechRecognizer;
    private boolean speechActive = false;
    private String speechLang = "zh-CN";

    private TextToSpeech nativeTts;
    private boolean ttsReady = false;

    private static final Map<String, String[]> APP_PACKAGES = new HashMap<>();
    static {
        APP_PACKAGES.put("douyin", new String[]{"com.ss.android.ugc.aweme", "snssdk1128://"});
        APP_PACKAGES.put("kuaishou", new String[]{"com.smile.gifmaker", "kwai://"});
        APP_PACKAGES.put("cut", new String[]{"com.lemon.lv", "jianying://"});
        APP_PACKAGES.put("jianying", new String[]{"com.lemon.lv", "jianying://"});
        APP_PACKAGES.put("xhs", new String[]{"com.xingin.xhs", "xhsdiscover://"});
        APP_PACKAGES.put("bilibili", new String[]{"tv.danmaku.bili", "bilibili://"});
    }

    @Override
    public void load() {
        super.load();
        activeInstance = this;
        initNativeTts();
    }

    private void initNativeTts() {
        mainHandler.post(() -> {
            try {
                nativeTts = new TextToSpeech(getContext(), status -> {
                    if (status == TextToSpeech.SUCCESS) {
                        int res = nativeTts.setLanguage(Locale.SIMPLIFIED_CHINESE);
                        ttsReady = (res != TextToSpeech.LANG_MISSING_DATA && res != TextToSpeech.LANG_NOT_SUPPORTED);
                        if (!ttsReady) {
                            nativeTts.setLanguage(Locale.getDefault());
                            ttsReady = true;
                        }
                    }
                });
            } catch (Exception ignored) {}
        });
    }

    public static boolean isHardwareKeyEnabled() {
        return hardwareKeyEnabled;
    }

    public static void dispatchHardwareKey(String keyAction) {
        if (FloatingTeleprompterService.isRunning()) {
            FloatingTeleprompterService svc = FloatingTeleprompterService.getInstance();
            if (svc != null) {
                if ("toggle".equals(keyAction)) svc.togglePlay();
                else if ("next".equals(keyAction)) svc.scrollStep(160);
                else if ("prev".equals(keyAction)) svc.scrollStep(-160);
            }
        }
        if (activeInstance != null) {
            JSObject data = new JSObject();
            data.put("action", keyAction);
            activeInstance.notifyListeners("hardwareKey", data);
        }
    }

    // ==================== 1. 权限管理 ====================

    @PluginMethod
    public void requestMediaPermissions(PluginCall call) {
        String[] perms = new String[]{
            Manifest.permission.CAMERA,
            Manifest.permission.RECORD_AUDIO
        };
        boolean allGranted = true;
        for (String p : perms) {
            if (ContextCompat.checkSelfPermission(getContext(), p) != PackageManager.PERMISSION_GRANTED) {
                allGranted = false;
                break;
            }
        }
        if (!allGranted && getActivity() != null) {
            ActivityCompat.requestPermissions(getActivity(), perms, 2001);
        }
        JSObject ret = new JSObject();
        ret.put("granted", allGranted);
        call.resolve(ret);
    }

    @PluginMethod
    public void checkOverlayPermission(PluginCall call) {
        boolean granted = Build.VERSION.SDK_INT < Build.VERSION_CODES.M
            || Settings.canDrawOverlays(getContext());
        JSObject ret = new JSObject();
        ret.put("granted", granted);
        call.resolve(ret);
    }

    @PluginMethod
    public void requestOverlayPermission(PluginCall call) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(getContext())) {
            Intent intent = new Intent(
                Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                Uri.parse("package:" + getContext().getPackageName())
            );
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
        }
        JSObject ret = new JSObject();
        ret.put("opened", true);
        call.resolve(ret);
    }

    // ==================== 2. 系统级悬浮窗 ====================

    @PluginMethod
    public void startFloating(PluginCall call) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(getContext())) {
            JSObject ret = new JSObject();
            ret.put("started", false);
            ret.put("needPermission", true);
            call.resolve(ret);
            return;
        }

        Intent intent = new Intent(getContext(), FloatingTeleprompterService.class);
        intent.putExtra(FloatingTeleprompterService.EXTRA_TEXT, call.getString("text", ""));
        intent.putExtra(FloatingTeleprompterService.EXTRA_FONT_SIZE, call.getFloat("fontSize", 18f));
        intent.putExtra(FloatingTeleprompterService.EXTRA_SPEED, call.getFloat("speed", 1.5f));
        intent.putExtra(FloatingTeleprompterService.EXTRA_OPACITY, call.getInt("opacity", 78));
        intent.putExtra(FloatingTeleprompterService.EXTRA_WIDTH_DP, call.getInt("widthDp", 310));
        intent.putExtra(FloatingTeleprompterService.EXTRA_HEIGHT_DP, call.getInt("heightDp", 200));
        intent.putExtra(FloatingTeleprompterService.EXTRA_MIRROR, Boolean.TRUE.equals(call.getBoolean("mirror", false)));
        intent.putExtra(FloatingTeleprompterService.EXTRA_AUTO_PLAY, Boolean.TRUE.equals(call.getBoolean("autoPlay", true)));
        String textColor = call.getString("textColor", "#ffffff");
        intent.putExtra(FloatingTeleprompterService.EXTRA_TEXT_COLOR, textColor);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            getContext().startForegroundService(intent);
        } else {
            getContext().startService(intent);
        }

        JSObject ret = new JSObject();
        ret.put("started", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void updateFloating(PluginCall call) {
        FloatingTeleprompterService svc = FloatingTeleprompterService.getInstance();
        if (svc != null) {
            svc.updateParams(
                call.getString("text"),
                call.getFloat("fontSize"),
                call.getFloat("speed"),
                call.getInt("opacity"),
                call.getBoolean("mirror")
            );
        }
        call.resolve();
    }

    @PluginMethod
    public void controlFloating(PluginCall call) {
        FloatingTeleprompterService svc = FloatingTeleprompterService.getInstance();
        String action = call.getString("action", "");
        if (svc != null) {
            switch (action) {
                case "play": svc.setPlaying(true); break;
                case "pause": svc.setPlaying(false); break;
                case "toggle": svc.togglePlay(); break;
                case "reset": svc.resetScroll(); break;
                case "mirror": svc.toggleMirror(); break;
                case "faster": svc.adjustSpeed(0.2f); break;
                case "slower": svc.adjustSpeed(-0.2f); break;
                case "fontUp": svc.adjustFontSize(2f); break;
                case "fontDown": svc.adjustFontSize(-2f); break;
                case "next": svc.scrollStep(160); break;
                case "prev": svc.scrollStep(-160); break;
            }
        }
        call.resolve();
    }

    @PluginMethod
    public void stopFloating(PluginCall call) {
        Intent intent = new Intent(getContext(), FloatingTeleprompterService.class);
        getContext().stopService(intent);
        call.resolve();
    }

    @PluginMethod
    public void isFloatingRunning(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("running", FloatingTeleprompterService.isRunning());
        call.resolve(ret);
    }

    // ==================== 3. 拉起外部拍摄 App ====================

    @PluginMethod
    public void launchExternalApp(PluginCall call) {
        String appKey = call.getString("app", "");
        boolean launched = false;
        try {
            if ("camera".equals(appKey)) {
                Intent camIntent = new Intent(MediaStore.INTENT_ACTION_VIDEO_CAMERA);
                camIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(camIntent);
                launched = true;
            } else if (APP_PACKAGES.containsKey(appKey)) {
                String[] target = APP_PACKAGES.get(appKey);
                PackageManager pm = getContext().getPackageManager();
                Intent launchIntent = pm.getLaunchIntentForPackage(target[0]);
                if (launchIntent != null) {
                    launchIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    getContext().startActivity(launchIntent);
                    launched = true;
                } else {
                    Intent schemeIntent = new Intent(Intent.ACTION_VIEW, Uri.parse(target[1]));
                    schemeIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    getContext().startActivity(schemeIntent);
                    launched = true;
                }
            }
        } catch (Exception ignored) {}

        JSObject ret = new JSObject();
        ret.put("launched", launched);
        call.resolve(ret);
    }

    // ==================== 4. 原生连续语音识别（AI 语音跟读 & 听写） ====================

    @PluginMethod
    public void startSpeechRecognition(PluginCall call) {
        speechLang = call.getString("lang", "zh-CN");
        if (ContextCompat.checkSelfPermission(getContext(), Manifest.permission.RECORD_AUDIO)
            != PackageManager.PERMISSION_GRANTED) {
            if (getActivity() != null) {
                ActivityCompat.requestPermissions(getActivity(), new String[]{Manifest.permission.RECORD_AUDIO}, 2002);
            }
            JSObject ret = new JSObject();
            ret.put("started", false);
            ret.put("error", "请先授予麦克风权限");
            call.resolve(ret);
            return;
        }

        mainHandler.post(() -> {
            if (!SpeechRecognizer.isRecognitionAvailable(getContext())) {
                JSObject ret = new JSObject();
                ret.put("started", false);
                ret.put("error", "系统未安装语音识别服务");
                call.resolve(ret);
                return;
            }
            speechActive = true;
            startRecognizerLoop();
            JSObject ret = new JSObject();
            ret.put("started", true);
            call.resolve(ret);
        });
    }

    private void startRecognizerLoop() {
        if (!speechActive) return;
        try {
            if (speechRecognizer != null) {
                speechRecognizer.destroy();
                speechRecognizer = null;
            }
            speechRecognizer = SpeechRecognizer.createSpeechRecognizer(getContext());
            speechRecognizer.setRecognitionListener(new RecognitionListener() {
                @Override public void onReadyForSpeech(Bundle params) {
                    JSObject st = new JSObject();
                    st.put("state", "listening");
                    notifyListeners("speechState", st);
                }
                @Override public void onBeginningOfSpeech() {}
                @Override public void onRmsChanged(float rmsdB) {
                    JSObject lvl = new JSObject();
                    lvl.put("rms", rmsdB);
                    notifyListeners("speechVolume", lvl);
                }
                @Override public void onBufferReceived(byte[] buffer) {}
                @Override public void onEndOfSpeech() {}
                @Override public void onError(int error) {
                    if (speechActive) {
                        mainHandler.postDelayed(() -> startRecognizerLoop(), 350);
                    }
                }
                @Override public void onResults(Bundle results) {
                    emitSpeechBundle(results, true);
                    if (speechActive) {
                        mainHandler.postDelayed(() -> startRecognizerLoop(), 150);
                    }
                }
                @Override public void onPartialResults(Bundle partialResults) {
                    emitSpeechBundle(partialResults, false);
                }
                @Override public void onEvent(int eventType, Bundle params) {}
            });

            Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
            intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
            intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, speechLang);
            intent.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true);
            intent.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1);
            speechRecognizer.startListening(intent);
        } catch (Exception e) {
            JSObject st = new JSObject();
            st.put("state", "error");
            st.put("message", e.getMessage());
            notifyListeners("speechState", st);
        }
    }

    private void emitSpeechBundle(Bundle bundle, boolean isFinal) {
        if (bundle == null) return;
        ArrayList<String> matches = bundle.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
        if (matches != null && !matches.isEmpty()) {
            String text = matches.get(0);
            if (text != null && !text.trim().isEmpty()) {
                JSObject payload = new JSObject();
                payload.put("text", text);
                payload.put("isFinal", isFinal);
                notifyListeners("speechResult", payload);
            }
        }
    }

    @PluginMethod
    public void stopSpeechRecognition(PluginCall call) {
        speechActive = false;
        mainHandler.post(() -> {
            if (speechRecognizer != null) {
                try {
                    speechRecognizer.stopListening();
                    speechRecognizer.destroy();
                } catch (Exception ignored) {}
                speechRecognizer = null;
            }
            JSObject st = new JSObject();
            st.put("state", "stopped");
            notifyListeners("speechState", st);
        });
        call.resolve();
    }

    // ==================== 5. 原生离线 TTS 合成音频文件（数字人口播有声录制） ====================

    @PluginMethod
    public void synthesizeNativeTts(PluginCall call) {
        String text = call.getString("text", "");
        float rate = call.getFloat("rate", 1.0f);
        if (text == null || text.trim().isEmpty()) {
            call.reject("播报文案不能为空");
            return;
        }
        if (nativeTts == null || !ttsReady) {
            call.reject("系统语音引擎未就绪，请检查手机系统 TTS 设置或使用在线语音");
            return;
        }

        File outFile = new File(getContext().getCacheDir(), "tts_" + System.currentTimeMillis() + ".wav");
        String uttId = "xg_tts_" + System.currentTimeMillis();

        nativeTts.setSpeechRate(Math.max(0.5f, Math.min(2.0f, rate)));
        nativeTts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
            @Override public void onStart(String utteranceId) {}

            @Override public void onDone(String utteranceId) {
                if (!uttId.equals(utteranceId)) return;
                try {
                    byte[] bytes = readFileBytes(outFile);
                    outFile.delete();
                    String b64 = Base64.encodeToString(bytes, Base64.NO_WRAP);
                    JSObject ret = new JSObject();
                    ret.put("audioBase64", b64);
                    ret.put("mimeType", "audio/wav");
                    call.resolve(ret);
                } catch (Exception e) {
                    call.reject("读取合成音频失败: " + e.getMessage());
                }
            }

            @Override public void onError(String utteranceId) {
                if (!uttId.equals(utteranceId)) return;
                outFile.delete();
                call.reject("系统 TTS 合成失败");
            }
        });

        Bundle params = new Bundle();
        int status = nativeTts.synthesizeToFile(text, params, outFile, uttId);
        if (status != TextToSpeech.SUCCESS) {
            call.reject("启动系统 TTS 合成失败");
        }
    }

    private byte[] readFileBytes(File file) throws Exception {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        try (FileInputStream fis = new FileInputStream(file)) {
            byte[] buf = new byte[8192];
            int len;
            while ((len = fis.read(buf)) != -1) {
                bos.write(buf, 0, len);
            }
        }
        return bos.toByteArray();
    }

    // ==================== 6. 保存视频到 Android 系统相册 ====================

    @PluginMethod
    public void saveVideoToGallery(PluginCall call) {
        String base64 = call.getString("base64", "");
        String filename = call.getString("filename", "xinggong_" + System.currentTimeMillis() + ".webm");
        String mimeType = call.getString("mimeType", "video/webm");

        if (base64 == null || base64.isEmpty()) {
            call.reject("视频数据为空");
            return;
        }

        new Thread(() -> {
            try {
                byte[] videoBytes = Base64.decode(base64, Base64.DEFAULT);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.Video.Media.DISPLAY_NAME, filename);
                    values.put(MediaStore.Video.Media.MIME_TYPE, mimeType);
                    values.put(MediaStore.Video.Media.RELATIVE_PATH, Environment.DIRECTORY_MOVIES + "/XingGongTeleprompter");
                    values.put(MediaStore.Video.Media.IS_PENDING, 1);

                    ContentResolver resolver = getContext().getContentResolver();
                    Uri uri = resolver.insert(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, values);
                    if (uri == null) throw new Exception("MediaStore 插入失败");

                    try (OutputStream out = resolver.openOutputStream(uri)) {
                        if (out == null) throw new Exception("无法打开输出流");
                        out.write(videoBytes);
                    }
                    values.clear();
                    values.put(MediaStore.Video.Media.IS_PENDING, 0);
                    resolver.update(uri, values, null, null);

                    JSObject ret = new JSObject();
                    ret.put("saved", true);
                    ret.put("path", "Movies/XingGongTeleprompter/" + filename);
                    call.resolve(ret);
                } else {
                    File dir = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_MOVIES), "XingGongTeleprompter");
                    if (!dir.exists()) dir.mkdirs();
                    File outFile = new File(dir, filename);
                    try (FileOutputStream fos = new FileOutputStream(outFile)) {
                        fos.write(videoBytes);
                    }
                    Intent scan = new Intent(Intent.ACTION_MEDIA_SCANNER_SCAN_FILE, Uri.fromFile(outFile));
                    getContext().sendBroadcast(scan);

                    JSObject ret = new JSObject();
                    ret.put("saved", true);
                    ret.put("path", outFile.getAbsolutePath());
                    call.resolve(ret);
                }
            } catch (Exception e) {
                call.reject("保存到相册失败: " + e.getMessage());
            }
        }).start();
    }

    // ==================== 7. 硬件按键遥控（音量键/蓝牙自拍杆） ====================

    @PluginMethod
    public void setHardwareKeyControl(PluginCall call) {
        hardwareKeyEnabled = Boolean.TRUE.equals(call.getBoolean("enabled", false));
        JSObject ret = new JSObject();
        ret.put("enabled", hardwareKeyEnabled);
        call.resolve(ret);
    }

    @Override
    protected void handleOnDestroy() {
        speechActive = false;
        if (speechRecognizer != null) {
            try { speechRecognizer.destroy(); } catch (Exception ignored) {}
        }
        if (nativeTts != null) {
            try { nativeTts.shutdown(); } catch (Exception ignored) {}
        }
        activeInstance = null;
        super.handleOnDestroy();
    }
}
