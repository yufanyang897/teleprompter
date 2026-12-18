package com.xinggong.teleprompter;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.Map;

/**
 * 真·跨设备无线遥控内嵌局域网 HTTP 服务器
 * 另一部手机/平板/电脑连同一 Wi-Fi 或热点，扫码即可打开遥控页实时控制提词器（零外网服务器依赖）
 */
@CapacitorPlugin(name = "RemoteServer")
public class RemoteServerPlugin extends Plugin {

    private ServerSocket serverSocket;
    private Thread acceptThread;
    private volatile boolean running = false;
    private int currentPort = 8765;

    // 由 JS 同步的最新状态，供遥控手机实时显示
    private volatile boolean statusPlaying = false;
    private volatile boolean statusRecording = false;
    private volatile String statusSpeed = "1.5x";
    private volatile String statusScriptTitle = "星宫提词器";
    private volatile String statusPage = "shoot";

    @PluginMethod
    public void startServer(PluginCall call) {
        if (running && serverSocket != null && !serverSocket.isClosed()) {
            JSObject ret = new JSObject();
            String ip = getLocalIpAddress();
            ret.put("running", true);
            ret.put("ip", ip);
            ret.put("port", currentPort);
            ret.put("url", "http://" + ip + ":" + currentPort);
            call.resolve(ret);
            return;
        }

        int preferredPort = call.getInt("port", 8765);
        ServerSocket sock = null;
        for (int p = preferredPort; p < preferredPort + 15; p++) {
            try {
                sock = new ServerSocket(p);
                currentPort = p;
                break;
            } catch (Exception ignored) {}
        }

        if (sock == null) {
            call.reject("无法启动局域网遥控服务（端口被占用）");
            return;
        }

        serverSocket = sock;
        running = true;

        acceptThread = new Thread(() -> {
            while (running && serverSocket != null && !serverSocket.isClosed()) {
                try {
                    Socket client = serverSocket.accept();
                    new Thread(() -> handleClient(client)).start();
                } catch (Exception ignored) {
                    if (!running) break;
                }
            }
        });
        acceptThread.setDaemon(true);
        acceptThread.start();

        String ip = getLocalIpAddress();
        JSObject ret = new JSObject();
        ret.put("running", true);
        ret.put("ip", ip);
        ret.put("port", currentPort);
        ret.put("url", "http://" + ip + ":" + currentPort);
        call.resolve(ret);
    }

    @PluginMethod
    public void stopServer(PluginCall call) {
        stopInternal();
        JSObject ret = new JSObject();
        ret.put("running", false);
        call.resolve(ret);
    }

    @PluginMethod
    public void updateStatus(PluginCall call) {
        statusPlaying = Boolean.TRUE.equals(call.getBoolean("playing", statusPlaying));
        statusRecording = Boolean.TRUE.equals(call.getBoolean("recording", statusRecording));
        statusSpeed = call.getString("speed", statusSpeed);
        statusScriptTitle = call.getString("title", statusScriptTitle);
        statusPage = call.getString("page", statusPage);
        call.resolve();
    }

    private void stopInternal() {
        running = false;
        if (serverSocket != null) {
            try { serverSocket.close(); } catch (Exception ignored) {}
            serverSocket = null;
        }
    }

    private void handleClient(Socket client) {
        try {
            client.setSoTimeout(5000);
            BufferedReader reader = new BufferedReader(new InputStreamReader(client.getInputStream(), StandardCharsets.UTF_8));
            String requestLine = reader.readLine();
            if (requestLine == null || requestLine.isEmpty()) {
                client.close();
                return;
            }
            // 读取并消耗 HTTP 头
            String line;
            while ((line = reader.readLine()) != null && !line.isEmpty()) {}

            String[] parts = requestLine.split(" ");
            String fullPath = parts.length >= 2 ? parts[1] : "/";
            String path = fullPath;
            String query = "";
            int qIdx = fullPath.indexOf('?');
            if (qIdx >= 0) {
                path = fullPath.substring(0, qIdx);
                query = fullPath.substring(qIdx + 1);
            }

            OutputStream out = client.getOutputStream();

            if ("/api/cmd".equals(path)) {
                Map<String, String> params = parseQuery(query);
                String action = params.get("action");
                if (action != null && !action.isEmpty()) {
                    dispatchRemoteAction(action);
                }
                sendJson(out, "{\"ok\":true,\"action\":\"" + safeJson(action) + "\"}");
            } else if ("/api/status".equals(path)) {
                String json = "{"
                    + "\"playing\":" + statusPlaying + ","
                    + "\"recording\":" + statusRecording + ","
                    + "\"speed\":\"" + safeJson(statusSpeed) + "\","
                    + "\"title\":\"" + safeJson(statusScriptTitle) + "\","
                    + "\"floating\":" + FloatingTeleprompterService.isRunning()
                    + "}";
                sendJson(out, json);
            } else {
                sendHtml(out, buildRemoteHtml());
            }

            out.flush();
            client.close();
        } catch (Exception ignored) {
            try { client.close(); } catch (Exception ignored2) {}
        }
    }

    private void dispatchRemoteAction(String action) {
        // 如果系统悬浮窗正在运行，直接实时同步控制悬浮窗！
        FloatingTeleprompterService svc = FloatingTeleprompterService.getInstance();
        if (svc != null) {
            switch (action) {
                case "play": svc.setPlaying(true); break;
                case "pause": svc.setPlaying(false); break;
                case "toggle": svc.togglePlay(); break;
                case "faster": svc.adjustSpeed(0.2f); break;
                case "slower": svc.adjustSpeed(-0.2f); break;
                case "fontUp": svc.adjustFontSize(2f); break;
                case "fontDown": svc.adjustFontSize(-2f); break;
                case "prev": svc.scrollStep(-180); break;
                case "next": svc.scrollStep(180); break;
                case "reset": svc.resetScroll(); break;
                case "mirror": svc.toggleMirror(); break;
            }
        }
        // 同时广播给前端页面（拍摄提词 / 全屏提词）
        JSObject data = new JSObject();
        data.put("action", action);
        notifyListeners("remoteCommand", data);
    }

    private void sendHtml(OutputStream out, String html) throws Exception {
        byte[] body = html.getBytes(StandardCharsets.UTF_8);
        String header = "HTTP/1.1 200 OK\r\n"
            + "Content-Type: text/html; charset=utf-8\r\n"
            + "Cache-Control: no-cache\r\n"
            + "Content-Length: " + body.length + "\r\n"
            + "Connection: close\r\n\r\n";
        out.write(header.getBytes(StandardCharsets.UTF_8));
        out.write(body);
    }

    private void sendJson(OutputStream out, String json) throws Exception {
        byte[] body = json.getBytes(StandardCharsets.UTF_8);
        String header = "HTTP/1.1 200 OK\r\n"
            + "Content-Type: application/json; charset=utf-8\r\n"
            + "Access-Control-Allow-Origin: *\r\n"
            + "Cache-Control: no-cache\r\n"
            + "Content-Length: " + body.length + "\r\n"
            + "Connection: close\r\n\r\n";
        out.write(header.getBytes(StandardCharsets.UTF_8));
        out.write(body);
    }

    private Map<String, String> parseQuery(String q) {
        Map<String, String> map = new HashMap<>();
        if (q == null || q.isEmpty()) return map;
        for (String pair : q.split("&")) {
            int idx = pair.indexOf('=');
            if (idx > 0) {
                try {
                    String k = URLDecoder.decode(pair.substring(0, idx), "UTF-8");
                    String v = URLDecoder.decode(pair.substring(idx + 1), "UTF-8");
                    map.put(k, v);
                } catch (Exception ignored) {}
            }
        }
        return map;
    }

    private String safeJson(String s) {
        if (s == null) return "";
        return s.replace("\\", "\\\\").replace("\"", "\\\"").replace("\n", " ");
    }

    private String getLocalIpAddress() {
        try {
            String fallback = null;
            Enumeration<NetworkInterface> ifaces = NetworkInterface.getNetworkInterfaces();
            while (ifaces != null && ifaces.hasMoreElements()) {
                NetworkInterface iface = ifaces.nextElement();
                if (!iface.isUp() || iface.isLoopback()) continue;
                String name = iface.getName().toLowerCase();
                Enumeration<InetAddress> addrs = iface.getInetAddresses();
                while (addrs.hasMoreElements()) {
                    InetAddress addr = addrs.nextElement();
                    if (addr instanceof Inet4Address && !addr.isLoopbackAddress()) {
                        String ip = addr.getHostAddress();
                        if (name.contains("wlan") || name.contains("ap") || name.contains("wifi")) {
                            return ip;
                        }
                        if (fallback == null) fallback = ip;
                    }
                }
            }
            if (fallback != null) return fallback;
        } catch (Exception ignored) {}
        return "127.0.0.1";
    }

    private String buildRemoteHtml() {
        return "<!DOCTYPE html><html lang='zh-CN'><head><meta charset='UTF-8'>"
            + "<meta name='viewport' content='width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no'>"
            + "<title>星宫提词器 · 无线遥控</title>"
            + "<style>"
            + "*{margin:0;padding:0;box-sizing:border-box;-webkit-tap-highlight-color:transparent}"
            + "body{background:linear-gradient(180deg,#08081a,#0c0c1d);color:#fff;font-family:-apple-system,sans-serif;min-height:100vh;padding:20px;display:flex;flex-direction:column;align-items:center}"
            + ".wrap{width:100%;max-width:380px}"
            + ".hdr{text-align:center;margin-bottom:18px}"
            + ".hdr h1{font-size:20px;font-weight:700;margin-bottom:6px}"
            + ".status{display:inline-flex;align-items:center;gap:6px;background:#1a1a32;border:1px solid rgba(255,255,255,.08);padding:6px 14px;border-radius:999px;font-size:12px;color:#a0a0b8}"
            + ".dot{width:8px;height:8px;border-radius:50%;background:#22c55e}"
            + ".big-btn{width:100%;padding:22px;border-radius:20px;border:none;font-size:20px;font-weight:700;color:#fff;background:linear-gradient(135deg,#447cff,#6366f1);box-shadow:0 8px 24px rgba(68,124,255,.35);margin-bottom:14px;cursor:pointer}"
            + ".big-btn:active,.btn:active{transform:scale(.96);opacity:.88}"
            + ".grid{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:12px}"
            + ".btn{padding:18px 12px;border-radius:16px;border:1px solid rgba(255,255,255,.08);background:#1a1a32;color:#fff;font-size:16px;font-weight:600;cursor:pointer}"
            + ".btn.red{background:rgba(239,68,68,.18);border-color:rgba(239,68,68,.4);color:#f87171}"
            + ".toast{position:fixed;top:16px;left:50%;transform:translateX(-50%);background:rgba(0,0,0,.85);color:#fff;padding:8px 18px;border-radius:20px;font-size:13px;opacity:0;transition:opacity .2s;pointer-events:none}"
            + ".toast.show{opacity:1}"
            + "</style></head><body><div class='wrap'>"
            + "<div class='hdr'><h1>🎮 星宫提词器遥控</h1>"
            + "<div class='status'><span class='dot'></span><span id='stText'>已连接</span></div></div>"
            + "<button id='playBtn' class='big-btn' onclick=\"cmd('toggle')\">▶ 播放 / ⏸ 暂停</button>"
            + "<div class='grid'>"
            + "<button class='btn' onclick=\"cmd('prev')\">⬆ 上翻一句</button>"
            + "<button class='btn' onclick=\"cmd('next')\">⬇ 下翻一句</button>"
            + "<button class='btn' onclick=\"cmd('slower')\">🐢 减慢语速</button>"
            + "<button class='btn' onclick=\"cmd('faster')\">🚀 加快语速</button>"
            + "<button class='btn' onclick=\"cmd('fontDown')\">A- 缩小字号</button>"
            + "<button class='btn' onclick=\"cmd('fontUp')\">A+ 放大字号</button>"
            + "<button class='btn' onclick=\"cmd('reset')\">↺ 回到开头</button>"
            + "<button class='btn' onclick=\"cmd('mirror')\">🪞 镜像翻转</button>"
            + "</div>"
            + "<button class='btn red' style='width:100%' onclick=\"cmd('recordToggle')\">🔴 开始 / 停止录制视频</button>"
            + "</div><div id='toast' class='toast'></div>"
            + "<script>"
            + "function showT(m){const t=document.getElementById('toast');t.textContent=m;t.classList.add('show');clearTimeout(window._tt);window._tt=setTimeout(()=>t.classList.remove('show'),1000)}"
            + "function cmd(a){fetch('/api/cmd?action='+encodeURIComponent(a)).then(()=>{showT('已发送');poll();}).catch(()=>showT('连接断开'))}"
            + "function poll(){fetch('/api/status').then(r=>r.json()).then(d=>{"
            + "document.getElementById('stText').textContent=(d.title||'提词器')+' · '+(d.playing?'滚动中':'已暂停')+' · '+d.speed;"
            + "document.getElementById('playBtn').textContent=d.playing?'⏸ 暂停滚动':'▶ 开始滚动';"
            + "}).catch(()=>{document.getElementById('stText').textContent='连接中断，请检查同一Wi-Fi';})}"
            + "poll();setInterval(poll,1500);"
            + "</script></body></html>";
    }

    @Override
    protected void handleOnDestroy() {
        stopInternal();
        super.handleOnDestroy();
    }
}
