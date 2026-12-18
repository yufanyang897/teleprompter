package com.xinggong.teleprompter;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.util.DisplayMetrics;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import androidx.core.app.NotificationCompat;

/**
 * 真·Android 系统级悬浮提词窗服务
 * 可悬浮于抖音、快手、剪映、系统相机等任意第三方 APP 上方
 */
public class FloatingTeleprompterService extends Service {

    private static final String CHANNEL_ID = "xinggong_floating_channel";
    private static final int NOTIFICATION_ID = 10086;

    public static final String EXTRA_TEXT = "text";
    public static final String EXTRA_FONT_SIZE = "fontSize";
    public static final String EXTRA_SPEED = "speed";
    public static final String EXTRA_OPACITY = "opacity";
    public static final String EXTRA_WIDTH_DP = "widthDp";
    public static final String EXTRA_HEIGHT_DP = "heightDp";
    public static final String EXTRA_MIRROR = "mirror";
    public static final String EXTRA_AUTO_PLAY = "autoPlay";
    public static final String EXTRA_TEXT_COLOR = "textColor";

    private static volatile FloatingTeleprompterService instance;

    private WindowManager windowManager;
    private WindowManager.LayoutParams params;
    private FrameLayout rootContainer;
    private LinearLayout expandedView;
    private TextView minimizedBubble;
    private ScrollView scrollView;
    private TextView scriptTextView;
    private TextView playPauseBtn;
    private TextView speedLabel;
    private View guideLine;

    private final Handler handler = new Handler(Looper.getMainLooper());
    private boolean isPlaying = false;
    private boolean isMirrored = false;
    private boolean isMinimized = false;
    private float speed = 1.5f;         // 0.3 ~ 5.0
    private float fontSizeSp = 18f;     // 12 ~ 36
    private int opacityPct = 78;        // 25 ~ 95
    private float scrollPos = 0f;
    private int textColor = Color.WHITE;
    private String currentText = "";
    private int expandedWidthPx;
    private int expandedHeightPx;
    private long lastTickMs = 0L;

    private final Runnable scrollRunnable = new Runnable() {
        @Override
        public void run() {
            if (!isPlaying || scrollView == null || scriptTextView == null) return;
            long now = System.currentTimeMillis();
            float dt = lastTickMs > 0 ? Math.min(0.1f, (now - lastTickMs) / 1000f) : 0.016f;
            lastTickMs = now;

            // 像素/秒：speed 1.0 约等于 36 dp/s
            float pxPerSec = dpToPx(36f) * speed;
            scrollPos += pxPerSec * dt;

            int maxScroll = Math.max(0, scriptTextView.getHeight() - scrollView.getHeight());
            if (maxScroll > 0 && scrollPos >= maxScroll) {
                scrollPos = maxScroll;
                scrollView.scrollTo(0, (int) scrollPos);
                setPlaying(false);
                return;
            }
            scrollView.scrollTo(0, (int) scrollPos);
            handler.postDelayed(this, 16);
        }
    };

    public static boolean isRunning() {
        return instance != null;
    }

    public static FloatingTeleprompterService getInstance() {
        return instance;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
        windowManager = (WindowManager) getSystemService(WINDOW_SERVICE);
        startAsForeground();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null) {
            if (intent.hasExtra(EXTRA_TEXT)) {
                currentText = intent.getStringExtra(EXTRA_TEXT);
                if (currentText == null) currentText = "";
            }
            fontSizeSp = intent.getFloatExtra(EXTRA_FONT_SIZE, fontSizeSp);
            speed = intent.getFloatExtra(EXTRA_SPEED, speed);
            opacityPct = intent.getIntExtra(EXTRA_OPACITY, opacityPct);
            isMirrored = intent.getBooleanExtra(EXTRA_MIRROR, isMirrored);
            int widthDp = intent.getIntExtra(EXTRA_WIDTH_DP, 310);
            int heightDp = intent.getIntExtra(EXTRA_HEIGHT_DP, 200);
            String colorHex = intent.getStringExtra(EXTRA_TEXT_COLOR);
            if (colorHex != null && !colorHex.isEmpty()) {
                try {
                    textColor = Color.parseColor(colorHex);
                } catch (Exception ignored) {}
            }
            boolean autoPlay = intent.getBooleanExtra(EXTRA_AUTO_PLAY, true);

            if (rootContainer == null) {
                buildOverlayWindow(widthDp, heightDp);
            } else {
                applyConfigToViews();
            }
            setPlaying(autoPlay);
        }
        return START_STICKY;
    }

    private void startAsForeground() {
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = new NotificationChannel(
                CHANNEL_ID,
                "星宫提词器悬浮窗",
                NotificationManager.IMPORTANCE_LOW
            );
            ch.setDescription("保持提词悬浮窗在其他应用上方稳定运行");
            if (nm != null) nm.createNotificationChannel(ch);
        }

        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent pi = PendingIntent.getActivity(
            this, 0, openIntent,
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.M
                ? PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT
                : PendingIntent.FLAG_UPDATE_CURRENT
        );

        Notification notification = new NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("星宫提词器正在运行")
            .setContentText("悬浮提词窗已开启，点击返回应用")
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentIntent(pi)
            .setOngoing(true)
            .build();

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }
    }

    private void buildOverlayWindow(int widthDp, int heightDp) {
        DisplayMetrics dm = getResources().getDisplayMetrics();
        expandedWidthPx = Math.min((int) (dm.widthPixels * 0.94f), dpToPx(widthDp));
        expandedHeightPx = Math.min((int) (dm.heightPixels * 0.65f), dpToPx(heightDp));

        int layoutType = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
            ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
            : WindowManager.LayoutParams.TYPE_PHONE;

        params = new WindowManager.LayoutParams(
            expandedWidthPx,
            expandedHeightPx,
            layoutType,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                | WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
                | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT
        );
        params.gravity = Gravity.TOP | Gravity.START;
        params.x = Math.max(0, (dm.widthPixels - expandedWidthPx) / 2);
        params.y = dpToPx(64);

        rootContainer = new FrameLayout(this);

        // === 展开态主窗口 ===
        expandedView = new LinearLayout(this);
        expandedView.setOrientation(LinearLayout.VERTICAL);
        expandedView.setLayoutParams(new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        ));
        applyContainerBackground();

        // 1. 顶部拖拽栏
        LinearLayout topBar = new LinearLayout(this);
        topBar.setOrientation(LinearLayout.HORIZONTAL);
        topBar.setGravity(Gravity.CENTER_VERTICAL);
        topBar.setPadding(dpToPx(10), dpToPx(6), dpToPx(8), dpToPx(6));
        GradientDrawable topBg = new GradientDrawable();
        topBg.setColor(Color.argb(190, 22, 22, 46));
        topBg.setCornerRadii(new float[]{dpToPx(14), dpToPx(14), dpToPx(14), dpToPx(14), 0, 0, 0, 0});
        topBar.setBackground(topBg);

        TextView titleView = new TextView(this);
        titleView.setText("⠿ 星宫提词器");
        titleView.setTextColor(Color.argb(215, 255, 255, 255));
        titleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        titleView.setTypeface(Typeface.DEFAULT_BOLD);
        LinearLayout.LayoutParams titleLp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        titleView.setLayoutParams(titleLp);
        topBar.addView(titleView);

        TextView mirrorBtn = createTopActionBtn("镜像");
        mirrorBtn.setOnClickListener(v -> toggleMirror());
        topBar.addView(mirrorBtn);

        TextView minBtn = createTopActionBtn("收起");
        minBtn.setOnClickListener(v -> toggleMinimized(true));
        topBar.addView(minBtn);

        TextView closeBtn = createTopActionBtn("✕");
        closeBtn.setTextColor(Color.parseColor("#ff6b6b"));
        closeBtn.setOnClickListener(v -> stopSelf());
        topBar.addView(closeBtn);

        attachDragListener(topBar);
        expandedView.addView(topBar, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.WRAP_CONTENT
        ));

        // 2. 中间提词滚动区 + 阅读参考线
        FrameLayout scrollContainer = new FrameLayout(this);
        scrollView = new ScrollView(this);
        scrollView.setVerticalScrollBarEnabled(false);
        scrollView.setOverScrollMode(View.OVER_SCROLL_NEVER);

        scriptTextView = new TextView(this);
        scriptTextView.setTextColor(textColor);
        scriptTextView.setTextSize(TypedValue.COMPLEX_UNIT_SP, fontSizeSp);
        scriptTextView.setLineSpacing(dpToPx(5), 1.18f);
        scriptTextView.setPadding(dpToPx(14), dpToPx(24), dpToPx(14), dpToPx(80));
        scriptTextView.setText(currentText.isEmpty() ? "请先在星宫提词器中选择台词" : currentText);
        scriptTextView.setOnClickListener(v -> setPlaying(!isPlaying));
        scrollView.addView(scriptTextView, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.WRAP_CONTENT
        ));

        // 用户手动滑动后同步 scrollPos，避免跳回
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            scrollView.setOnScrollChangeListener((v, sx, sy, osx, osy) -> {
                if (!isPlaying) {
                    scrollPos = sy;
                }
            });
        }

        scrollContainer.addView(scrollView, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        ));

        guideLine = new View(this);
        guideLine.setBackgroundColor(Color.argb(120, 68, 124, 255));
        FrameLayout.LayoutParams guideLp = new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, dpToPx(1.5f)
        );
        guideLp.topMargin = dpToPx(34);
        scrollContainer.addView(guideLine, guideLp);

        expandedView.addView(scrollContainer, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f
        ));

        // 3. 底部快捷控制栏 + 右下角缩放手柄
        LinearLayout bottomBar = new LinearLayout(this);
        bottomBar.setOrientation(LinearLayout.HORIZONTAL);
        bottomBar.setGravity(Gravity.CENTER_VERTICAL);
        bottomBar.setPadding(dpToPx(6), dpToPx(5), dpToPx(4), dpToPx(5));
        GradientDrawable botBg = new GradientDrawable();
        botBg.setColor(Color.argb(195, 16, 16, 36));
        botBg.setCornerRadii(new float[]{0, 0, 0, 0, dpToPx(14), dpToPx(14), dpToPx(14), dpToPx(14)});
        bottomBar.setBackground(botBg);

        playPauseBtn = createControlBtn("▶");
        playPauseBtn.setTextColor(Color.parseColor("#60a5fa"));
        playPauseBtn.setOnClickListener(v -> setPlaying(!isPlaying));
        bottomBar.addView(playPauseBtn);

        TextView speedDownBtn = createControlBtn("慢");
        speedDownBtn.setOnClickListener(v -> adjustSpeed(-0.2f));
        bottomBar.addView(speedDownBtn);

        speedLabel = new TextView(this);
        speedLabel.setTextColor(Color.argb(180, 255, 255, 255));
        speedLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 10);
        speedLabel.setGravity(Gravity.CENTER);
        speedLabel.setPadding(dpToPx(2), 0, dpToPx(2), 0);
        bottomBar.addView(speedLabel);

        TextView speedUpBtn = createControlBtn("快");
        speedUpBtn.setOnClickListener(v -> adjustSpeed(0.2f));
        bottomBar.addView(speedUpBtn);

        TextView fontDownBtn = createControlBtn("A-");
        fontDownBtn.setOnClickListener(v -> adjustFontSize(-2f));
        bottomBar.addView(fontDownBtn);

        TextView fontUpBtn = createControlBtn("A+");
        fontUpBtn.setOnClickListener(v -> adjustFontSize(2f));
        bottomBar.addView(fontUpBtn);

        TextView opacityBtn = createControlBtn("透");
        opacityBtn.setOnClickListener(v -> cycleOpacity());
        bottomBar.addView(opacityBtn);

        TextView resetBtn = createControlBtn("↺");
        resetBtn.setOnClickListener(v -> resetScroll());
        bottomBar.addView(resetBtn);

        // 右下角缩放拖拽手柄
        TextView resizeHandle = new TextView(this);
        resizeHandle.setText("◢");
        resizeHandle.setTextColor(Color.argb(170, 68, 124, 255));
        resizeHandle.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        resizeHandle.setGravity(Gravity.CENTER);
        resizeHandle.setPadding(dpToPx(6), dpToPx(2), dpToPx(6), dpToPx(2));
        attachResizeListener(resizeHandle);
        bottomBar.addView(resizeHandle);

        expandedView.addView(bottomBar, new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.WRAP_CONTENT
        ));

        // === 折叠态迷你悬浮球 ===
        minimizedBubble = new TextView(this);
        minimizedBubble.setText("🫧 提词");
        minimizedBubble.setTextColor(Color.WHITE);
        minimizedBubble.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        minimizedBubble.setTypeface(Typeface.DEFAULT_BOLD);
        minimizedBubble.setGravity(Gravity.CENTER);
        GradientDrawable bubbleBg = new GradientDrawable(
            GradientDrawable.Orientation.TL_BR,
            new int[]{Color.parseColor("#447cff"), Color.parseColor("#6366f1")}
        );
        bubbleBg.setCornerRadius(dpToPx(24));
        bubbleBg.setStroke(dpToPx(1), Color.argb(140, 255, 255, 255));
        minimizedBubble.setBackground(bubbleBg);
        minimizedBubble.setVisibility(View.GONE);
        attachBubbleDragAndClick(minimizedBubble);

        rootContainer.addView(expandedView);
        rootContainer.addView(minimizedBubble, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        ));

        applyConfigToViews();
        windowManager.addView(rootContainer, params);
    }

    private TextView createTopActionBtn(String label) {
        TextView tv = new TextView(this);
        tv.setText(label);
        tv.setTextColor(Color.argb(200, 255, 255, 255));
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        tv.setPadding(dpToPx(8), dpToPx(2), dpToPx(8), dpToPx(2));
        return tv;
    }

    private TextView createControlBtn(String label) {
        TextView tv = new TextView(this);
        tv.setText(label);
        tv.setTextColor(Color.WHITE);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        tv.setTypeface(Typeface.DEFAULT_BOLD);
        tv.setGravity(Gravity.CENTER);
        tv.setPadding(dpToPx(5), dpToPx(4), dpToPx(5), dpToPx(4));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        tv.setLayoutParams(lp);
        return tv;
    }

    private void attachDragListener(View handle) {
        handle.setOnTouchListener(new View.OnTouchListener() {
            int initX, initY;
            float touchX, touchY;

            @Override
            public boolean onTouch(View v, MotionEvent e) {
                switch (e.getAction()) {
                    case MotionEvent.ACTION_DOWN:
                        initX = params.x;
                        initY = params.y;
                        touchX = e.getRawX();
                        touchY = e.getRawY();
                        return true;
                    case MotionEvent.ACTION_MOVE:
                        params.x = initX + (int) (e.getRawX() - touchX);
                        params.y = Math.max(0, initY + (int) (e.getRawY() - touchY));
                        safeUpdateLayout();
                        return true;
                }
                return false;
            }
        });
    }

    private void attachResizeListener(View handle) {
        handle.setOnTouchListener(new View.OnTouchListener() {
            int initW, initH;
            float touchX, touchY;

            @Override
            public boolean onTouch(View v, MotionEvent e) {
                switch (e.getAction()) {
                    case MotionEvent.ACTION_DOWN:
                        initW = params.width;
                        initH = params.height;
                        touchX = e.getRawX();
                        touchY = e.getRawY();
                        return true;
                    case MotionEvent.ACTION_MOVE:
                        DisplayMetrics dm = getResources().getDisplayMetrics();
                        int newW = Math.max(dpToPx(220), Math.min(dm.widthPixels - dpToPx(8), initW + (int) (e.getRawX() - touchX)));
                        int newH = Math.max(dpToPx(130), Math.min((int) (dm.heightPixels * 0.78f), initH + (int) (e.getRawY() - touchY)));
                        params.width = newW;
                        params.height = newH;
                        expandedWidthPx = newW;
                        expandedHeightPx = newH;
                        safeUpdateLayout();
                        return true;
                }
                return false;
            }
        });
    }

    private void attachBubbleDragAndClick(View bubble) {
        bubble.setOnTouchListener(new View.OnTouchListener() {
            int initX, initY;
            float touchX, touchY;
            boolean moved;

            @Override
            public boolean onTouch(View v, MotionEvent e) {
                switch (e.getAction()) {
                    case MotionEvent.ACTION_DOWN:
                        initX = params.x;
                        initY = params.y;
                        touchX = e.getRawX();
                        touchY = e.getRawY();
                        moved = false;
                        return true;
                    case MotionEvent.ACTION_MOVE:
                        float dx = e.getRawX() - touchX;
                        float dy = e.getRawY() - touchY;
                        if (Math.abs(dx) > 10 || Math.abs(dy) > 10) moved = true;
                        params.x = initX + (int) dx;
                        params.y = Math.max(0, initY + (int) dy);
                        safeUpdateLayout();
                        return true;
                    case MotionEvent.ACTION_UP:
                        if (!moved) toggleMinimized(false);
                        return true;
                }
                return false;
            }
        });
    }

    private void toggleMinimized(boolean minimize) {
        isMinimized = minimize;
        if (minimize) {
            setPlaying(false);
            expandedView.setVisibility(View.GONE);
            minimizedBubble.setVisibility(View.VISIBLE);
            params.width = dpToPx(86);
            params.height = dpToPx(42);
        } else {
            minimizedBubble.setVisibility(View.GONE);
            expandedView.setVisibility(View.VISIBLE);
            params.width = expandedWidthPx;
            params.height = expandedHeightPx;
        }
        safeUpdateLayout();
    }

    private void applyContainerBackground() {
        if (expandedView == null) return;
        int alpha = Math.max(50, Math.min(245, Math.round(opacityPct * 2.55f)));
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(Color.argb(alpha, 10, 10, 28));
        bg.setCornerRadius(dpToPx(14));
        bg.setStroke(dpToPx(1), Color.argb(140, 68, 124, 255));
        expandedView.setBackground(bg);
    }

    private void applyConfigToViews() {
        handler.post(() -> {
            if (scriptTextView != null) {
                scriptTextView.setText(currentText.isEmpty() ? "请先选择台词" : currentText);
                scriptTextView.setTextSize(TypedValue.COMPLEX_UNIT_SP, fontSizeSp);
                scriptTextView.setTextColor(textColor);
                scriptTextView.setScaleX(isMirrored ? -1f : 1f);
            }
            if (speedLabel != null) {
                speedLabel.setText(String.format("%.1fx", speed));
            }
            applyContainerBackground();
        });
    }

    // === 外部实时控制 API（供 JS 插件 & 局域网遥控器调用）===

    public void setPlaying(boolean play) {
        handler.post(() -> {
            isPlaying = play;
            handler.removeCallbacks(scrollRunnable);
            if (playPauseBtn != null) {
                playPauseBtn.setText(isPlaying ? "⏸" : "▶");
            }
            if (isPlaying) {
                if (scrollView != null) scrollPos = scrollView.getScrollY();
                lastTickMs = System.currentTimeMillis();
                handler.post(scrollRunnable);
            }
        });
    }

    public void togglePlay() {
        setPlaying(!isPlaying);
    }

    public void adjustSpeed(float delta) {
        speed = Math.max(0.3f, Math.min(5.0f, Math.round((speed + delta) * 10f) / 10f));
        applyConfigToViews();
    }

    public void adjustFontSize(float delta) {
        fontSizeSp = Math.max(12f, Math.min(36f, fontSizeSp + delta));
        applyConfigToViews();
    }

    public void cycleOpacity() {
        if (opacityPct >= 85) opacityPct = 35;
        else if (opacityPct >= 60) opacityPct = 90;
        else opacityPct = 70;
        applyConfigToViews();
    }

    public void toggleMirror() {
        isMirrored = !isMirrored;
        applyConfigToViews();
    }

    public void resetScroll() {
        handler.post(() -> {
            scrollPos = 0f;
            if (scrollView != null) scrollView.scrollTo(0, 0);
        });
    }

    public void scrollStep(int deltaPx) {
        handler.post(() -> {
            if (scrollView == null || scriptTextView == null) return;
            int maxScroll = Math.max(0, scriptTextView.getHeight() - scrollView.getHeight());
            scrollPos = Math.max(0, Math.min(maxScroll, scrollView.getScrollY() + deltaPx));
            scrollView.smoothScrollTo(0, (int) scrollPos);
        });
    }

    public void updateParams(String text, Float newFontSize, Float newSpeed, Integer newOpacity, Boolean mirror) {
        if (text != null) currentText = text;
        if (newFontSize != null) fontSizeSp = newFontSize;
        if (newSpeed != null) speed = newSpeed;
        if (newOpacity != null) opacityPct = newOpacity;
        if (mirror != null) isMirrored = mirror;
        applyConfigToViews();
    }

    private void safeUpdateLayout() {
        if (windowManager != null && rootContainer != null && params != null) {
            try {
                windowManager.updateViewLayout(rootContainer, params);
            } catch (Exception ignored) {}
        }
    }

    private int dpToPx(float dp) {
        return Math.round(TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_DIP, dp, getResources().getDisplayMetrics()
        ));
    }

    @Override
    public void onDestroy() {
        super.onDestroy();
        isPlaying = false;
        handler.removeCallbacks(scrollRunnable);
        if (windowManager != null && rootContainer != null) {
            try {
                windowManager.removeView(rootContainer);
            } catch (Exception ignored) {}
        }
        rootContainer = null;
        instance = null;
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
