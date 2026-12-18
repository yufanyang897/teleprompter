package com.xinggong.teleprompter;

import android.Manifest;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.view.KeyEvent;
import android.webkit.PermissionRequest;

import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;

import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebChromeClient;

import java.util.ArrayList;
import java.util.List;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(TeleprompterNativePlugin.class);
        registerPlugin(RemoteServerPlugin.class);
        super.onCreate(savedInstanceState);

        // 让 WebView 内的 getUserMedia（相机/麦克风）自动获得权限桥接
        if (this.bridge != null && this.bridge.getWebView() != null) {
            this.bridge.getWebView().setWebChromeClient(new BridgeWebChromeClient(this.bridge) {
                @Override
                public void onPermissionRequest(final PermissionRequest request) {
                    runOnUiThread(() -> {
                        List<String> needed = new ArrayList<>();
                        for (String res : request.getResources()) {
                            if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(res)
                                && ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
                                needed.add(Manifest.permission.CAMERA);
                            }
                            if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(res)
                                && ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                                needed.add(Manifest.permission.RECORD_AUDIO);
                            }
                        }
                        if (!needed.isEmpty()) {
                            ActivityCompat.requestPermissions(MainActivity.this, needed.toArray(new String[0]), 2005);
                        }
                        request.grant(request.getResources());
                    });
                }
            });
        }
    }

    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        if (TeleprompterNativePlugin.isHardwareKeyEnabled() && event.getAction() == KeyEvent.ACTION_DOWN) {
            int code = event.getKeyCode();
            if (code == KeyEvent.KEYCODE_VOLUME_UP) {
                TeleprompterNativePlugin.dispatchHardwareKey("toggle");
                return true;
            } else if (code == KeyEvent.KEYCODE_VOLUME_DOWN) {
                TeleprompterNativePlugin.dispatchHardwareKey("next");
                return true;
            } else if (code == KeyEvent.KEYCODE_HEADSETHOOK || code == KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE) {
                TeleprompterNativePlugin.dispatchHardwareKey("toggle");
                return true;
            }
        }
        return super.dispatchKeyEvent(event);
    }
}
