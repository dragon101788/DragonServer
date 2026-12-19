package top.dragon101788.files;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.PictureInPictureParams;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.util.Log;
import android.util.Rational;
import android.webkit.CookieManager;
import android.widget.Toast;
import android.webkit.JavascriptInterface;
import android.webkit.SslErrorHandler;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;

import androidx.activity.OnBackPressedCallback;
import androidx.core.content.ContextCompat;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MediaMetadata;
import androidx.media3.common.Player;
import androidx.media3.session.MediaController;
import androidx.media3.session.SessionToken;

import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;
import com.google.common.util.concurrent.ListenableFuture;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.IOException;
import java.util.ArrayList;
import java.util.List;

import fi.iki.elonen.NanoHTTPD;

public class MainActivity extends BridgeActivity {
    private static final int REQUEST_STORAGE = 1001;
    private static final int REQUEST_NOTIFICATIONS = 1002;
    /** 通知点击后要打开的应用内虚拟路径（上传目标目录/下载文件夹）。 */
    static final String EXTRA_OPEN_PATH = "dragon_open_path";

    private static MainActivity activeInstance;
    // 进程级单例：Activity 被销毁（切后台/划掉任务）时，音乐服务仍能读本机文件。
    private static LocalFsServer localServer;

    private String loadedUrl;
    private Boolean lastStorageAccess;

    private ListenableFuture<MediaController> musicControllerFuture;
    private MediaController musicController;
    private String pendingMusicLoad;
    private volatile String lastMusicStateJson = "{}";
    private boolean notificationAsked;
    private final Handler musicHandler = new Handler(Looper.getMainLooper());
    private final Runnable musicTick = new Runnable() {
        @Override
        public void run() {
            captureMusicState();
            musicHandler.postDelayed(this, 500);
        }
    };
    private String pendingOpenPath;
    private int openPathAttempts;
    /** 消息通知点击 / 通知栏直接回复的待处理 JS 调用。 */
    private String pendingInboxOpen;
    private String pendingInboxReplyThread;
    private int pendingInboxReplyMessageId;
    private String pendingInboxReplyKind = "text";
    private String pendingInboxReplyText;
    private int pendingCalendarItemId;
    private String pendingCalendarAction;
    private int inboxTaskAttempts;
    private final Runnable inboxTask = new Runnable() {
        @Override
        public void run() {
            final String openThread = pendingInboxOpen;
            final String replyThread = pendingInboxReplyThread;
            final String replyText = pendingInboxReplyText;
            final int replyMessageId = pendingInboxReplyMessageId;
            final String replyKind = pendingInboxReplyKind;
            final int calendarItemId = pendingCalendarItemId;
            final String calendarAction = pendingCalendarAction;
            if (openThread == null && replyThread == null && calendarItemId <= 0) return;
            WebView webView = getBridge() != null ? getBridge().getWebView() : null;
            if (webView == null) {
                scheduleInboxRetry();
                return;
            }
            inboxTaskAttempts += 1;
            if (inboxTaskAttempts > 120) {
                pendingInboxOpen = null;
                pendingInboxReplyThread = null;
                pendingCalendarItemId = 0;
                pendingCalendarAction = null;
                return;
            }
            if (openThread != null) {
                String script = "(function(){try{if(typeof window.__dragonOpenInbox==='function')"
                        + "{window.__dragonOpenInbox(" + JSONObject.quote(openThread)
                        + ");return 'ok'}return 'missing'}catch(e){return 'error:'+e}})()";
                try {
                    webView.evaluateJavascript(script, value -> {
                        if (value != null && value.contains("ok")
                                && openThread.equals(pendingInboxOpen)) {
                            pendingInboxOpen = null;
                        }
                    });
                } catch (Exception ignored) {
                    // WebView 尚未就绪时等待下次重试
                }
            }
            if (replyThread != null && replyText != null) {
                String script = "(function(){try{if(typeof window.__dragonInboxReply!=='function')"
                        + "return 'missing';window.__dragonInboxReply("
                        + JSONObject.quote(replyThread) + ","
                        + replyMessageId + ","
                        + JSONObject.quote(replyKind == null ? "text" : replyKind) + ","
                        + JSONObject.quote(replyText)
                        + ");return 'ok'}catch(e){return 'error:'+e}})()";
                try {
                    webView.evaluateJavascript(script, value -> {
                        if (value != null && value.contains("ok")
                                && replyThread.equals(pendingInboxReplyThread)) {
                            pendingInboxReplyThread = null;
                            pendingInboxReplyText = null;
                        }
                    });
                } catch (Exception ignored) {
                    // 等待下次重试
                }
            }
            if (calendarItemId > 0 && calendarAction != null) {
                String script = "(function(){try{if(typeof window.__dragonCalendarAction!=='function')"
                        + "return 'missing';window.__dragonCalendarAction("
                        + calendarItemId + ","
                        + JSONObject.quote(calendarAction)
                        + ");return 'ok'}catch(e){return 'error:'+e}})()";
                try {
                    webView.evaluateJavascript(script, value -> {
                        if (value != null && value.contains("ok")
                                && calendarItemId == pendingCalendarItemId) {
                            pendingCalendarItemId = 0;
                            pendingCalendarAction = null;
                        }
                    });
                } catch (Exception ignored) {
                    // 等待下次重试
                }
            }
            scheduleInboxRetry();
        }
    };

    private void scheduleInboxRetry() {
        if (pendingInboxOpen == null && pendingInboxReplyThread == null
                && pendingCalendarItemId <= 0) return;
        musicHandler.removeCallbacks(inboxTask);
        musicHandler.postDelayed(inboxTask, 500);
    }

    private void handleInboxIntent(Intent intent) {
        if (intent == null) return;
        String threadId = intent.getStringExtra(InboxNotifier.EXTRA_THREAD_ID);
        if (threadId == null || threadId.isEmpty()) return;
        // 日历快捷操作由 handleCalendarActionIntent 处理，这里不重复打开消息页。
        String calendarAction = intent.getStringExtra(InboxNotifier.EXTRA_CALENDAR_ACTION);
        if (calendarAction != null && !calendarAction.isEmpty()) return;
        String replyText = intent.getStringExtra(InboxNotifier.EXTRA_REPLY_TEXT);
        int messageId = intent.getIntExtra(InboxNotifier.EXTRA_MESSAGE_ID, 0);
        String kind = intent.getStringExtra(InboxNotifier.EXTRA_KIND);
        intent.removeExtra(InboxNotifier.EXTRA_THREAD_ID);
        intent.removeExtra(InboxNotifier.EXTRA_REPLY_TEXT);
        intent.removeExtra(InboxNotifier.EXTRA_MESSAGE_ID);
        intent.removeExtra(InboxNotifier.EXTRA_KIND);
        boolean hasReply = replyText != null && !replyText.trim().isEmpty();
        if (!hasReply) pendingInboxOpen = threadId;
        if (hasReply) {
            pendingInboxReplyThread = threadId;
            pendingInboxReplyMessageId = messageId;
            pendingInboxReplyKind = kind == null ? "text" : kind;
            pendingInboxReplyText = replyText;
        }
        inboxTaskAttempts = 0;
        musicHandler.removeCallbacks(inboxTask);
        musicHandler.post(inboxTask);
    }

    private void handleCalendarActionIntent(Intent intent) {
        if (intent == null) return;
        int itemId = intent.getIntExtra(InboxNotifier.EXTRA_CALENDAR_ITEM_ID, 0);
        String action = intent.getStringExtra(InboxNotifier.EXTRA_CALENDAR_ACTION);
        if (itemId <= 0 || action == null || action.isEmpty()) return;
        intent.removeExtra(InboxNotifier.EXTRA_CALENDAR_ITEM_ID);
        intent.removeExtra(InboxNotifier.EXTRA_CALENDAR_ACTION);
        intent.removeExtra(InboxNotifier.EXTRA_THREAD_ID);
        pendingCalendarItemId = itemId;
        pendingCalendarAction = action;
        inboxTaskAttempts = 0;
        musicHandler.removeCallbacks(inboxTask);
        musicHandler.post(inboxTask);
    }
    private final Runnable openPathTask = new Runnable() {
        @Override
        public void run() {
            final String path = pendingOpenPath;
            if (path == null) return;
            WebView webView = getBridge() != null ? getBridge().getWebView() : null;
            if (webView == null) {
                scheduleOpenPathRetry();
                return;
            }
            openPathAttempts += 1;
            String script = "(function(){try{if(typeof window.__dragonOpenPath==='function')"
                    + "{window.__dragonOpenPath(" + JSONObject.quote(path) + ");return 'ok'}"
                    + "return 'missing'}catch(e){return 'error:'+e}})()";
            try {
                webView.evaluateJavascript(script, value -> {
                    if (value != null && value.contains("ok")) {
                        pendingOpenPath = null;
                        openPathAttempts = 0;
                    } else if (pendingOpenPath != null) {
                        scheduleOpenPathRetry();
                    }
                });
            } catch (Exception ignored) {
                scheduleOpenPathRetry();
            }
        }
    };

    private void scheduleOpenPathRetry() {
        if (pendingOpenPath == null) return;
        if (openPathAttempts >= 80) {
            pendingOpenPath = null;
            openPathAttempts = 0;
            return;
        }
        musicHandler.removeCallbacks(openPathTask);
        musicHandler.postDelayed(openPathTask, 500);
    }

    private void handleOpenPathIntent(Intent intent) {
        if (intent == null) return;
        String path = intent.getStringExtra(EXTRA_OPEN_PATH);
        if (path == null || path.isEmpty()) return;
        intent.removeExtra(EXTRA_OPEN_PATH);
        pendingOpenPath = path;
        openPathAttempts = 0;
        musicHandler.removeCallbacks(openPathTask);
        musicHandler.post(openPathTask);
    }
    private final Player.Listener musicListener = new Player.Listener() {
        @Override
        public void onEvents(Player player, Player.Events events) {
            notifyMusicState();
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        activeInstance = this;
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                handleWebBack();
            }
        });
        startLocalServer();
        UiUpdater.prepare(this);
        final String saved = ServerSettings.getUrl(this);
        loadedUrl = saved;
        if (getBridge() != null && getBridge().getWebView() != null) {
            getBridge().getWebView().setWebViewClient(
                    new TrustAllWebViewClient(getBridge(), getApplicationContext()));
            configureWebView(getBridge().getWebView());
            installSettingsBridge(getBridge().getWebView());
            applyActiveUi();
        }
        connectMusicController();
        musicHandler.post(musicTick);
        if (pendingOpenPath == null) handleOpenPathIntent(getIntent());
        handleInboxIntent(getIntent());
        handleCalendarActionIntent(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (intent != null) setIntent(intent);
        handleOpenPathIntent(intent);
        handleInboxIntent(intent);
        handleCalendarActionIntent(intent);
    }

    /**
     * Capacitor 在 super.onCreate 里就发起了首次加载，那时热更新客户端还没装上，
     * 首帧会用 APK 内置的旧界面。这里按活动版本重新指向本地服务（已在正确版本时不会重载）。
     */
    private void applyActiveUi() {
        Bridge bridge = getBridge();
        if (bridge == null) return;
        File dir = UiUpdater.activeDir(this);
        String wanted = dir == null ? Bridge.DEFAULT_WEB_ASSET_DIR : dir.getAbsolutePath();
        if (wanted.equals(bridge.getServerBasePath())) return;
        if (dir == null) {
            bridge.setServerAssetPath(Bridge.DEFAULT_WEB_ASSET_DIR);
        } else {
            bridge.setServerBasePath(dir.getAbsolutePath());
        }
    }

    private void startLocalServer() {
        if (localServer != null) return;
        try {
            localServer = new LocalFsServer(getApplicationContext());
            localServer.start(NanoHTTPD.SOCKET_READ_TIMEOUT, false);
        } catch (IOException error) {
            localServer = null;
        }
    }

    /** 本地文件服务是 http://127.0.0.1，属于可信任的 loopback，不触发混合内容拦截。 */
    private void configureWebView(WebView webView) {
        WebSettings settings = webView.getSettings();
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        // 前端打包在本机（https://localhost），云盘 API 与媒体是跨站请求：
        // 允许第三方 Cookie，登录后同步 token Cookie，图片/视频/下载才能带鉴权。
        CookieManager cookies = CookieManager.getInstance();
        cookies.setAcceptCookie(true);
        cookies.setAcceptThirdPartyCookies(webView, true);
    }

    @SuppressLint("AddJavascriptInterface")
    private void installSettingsBridge(android.webkit.WebView webView) {
        webView.addJavascriptInterface(new SettingsBridge(), "DragonAndroid");
    }

    private void notifyStorageChanged() {
        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        if (webView == null) return;
        webView.evaluateJavascript(
                "window.__dragonStorageChanged&&window.__dragonStorageChanged()", null);
    }

    /** 前端在本机运行，云盘媒体请求是跨站的；把 JWT 同步成服务端域名的 Cookie。 */
    private void syncAuthCookie(String token, boolean clear) {
        String apiBase = ServerSettings.getApiBase(this);
        if (apiBase == null || apiBase.isEmpty()) return;
        boolean secure = apiBase.startsWith("https://");
        String value = clear
                ? "token=; Path=/; Max-Age=0; SameSite=None"
                : "token=" + token + "; Path=/; SameSite=None";
        if (secure) value += "; Secure";
        CookieManager manager = CookieManager.getInstance();
        manager.setCookie(apiBase, value);
        manager.flush();
    }

    private class SettingsBridge {
        @JavascriptInterface
        public void openSettings() {
            runOnUiThread(() -> startActivity(new Intent(MainActivity.this, SettingsActivity.class)));
        }

        /** 系统状态栏高度（dp），供前端把 toast/通知放到状态栏下方。 */
        @JavascriptInterface
        public float getStatusBarHeight() {
            float density = getResources().getDisplayMetrics().density;
            if (density <= 0) density = 1f;
            int heightPx = 0;
            try {
                android.view.Window window = getWindow();
                android.view.View decor = window != null ? window.getDecorView() : null;
                android.view.WindowInsets insets =
                        decor != null ? decor.getRootWindowInsets() : null;
                if (insets != null) {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                        heightPx = insets.getInsets(
                                android.view.WindowInsets.Type.statusBars()
                                        | android.view.WindowInsets.Type.displayCutout()).top;
                    } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                        heightPx = insets.getSystemWindowInsetTop();
                    }
                }
            } catch (Exception ignored) {
                heightPx = 0;
            }
            if (heightPx <= 0) {
                int resourceId = getResources().getIdentifier(
                        "status_bar_height", "dimen", "android");
                if (resourceId > 0) {
                    heightPx = getResources().getDimensionPixelSize(resourceId);
                }
            }
            return heightPx / density;
        }

        @JavascriptInterface
        public String getServerUrl() {
            return ServerSettings.getUrl(MainActivity.this);
        }

        @JavascriptInterface
        public String getDefaultServerUrl() {
            return ServerSettings.DEFAULT_URL;
        }

        @JavascriptInterface
        public String saveServerUrl(String rawUrl) {
            try {
                String normalized = ServerSettings.normalize(rawUrl);
                ServerSettings.setUrl(MainActivity.this, normalized);
                loadedUrl = normalized;
                runOnUiThread(() -> {
                    if (getBridge() != null && getBridge().getWebView() != null) {
                        getBridge().getWebView().reload();
                    }
                });
                return new JSONObject()
                        .put("ok", true)
                        .put("serverUrl", normalized)
                        .toString();
            } catch (Exception error) {
                try {
                    return new JSONObject()
                            .put("ok", false)
                            .put("error", error.getMessage() == null ? "保存失败" : error.getMessage())
                            .toString();
                } catch (Exception ignored) {
                    return "{\"ok\":false,\"error\":\"保存失败\"}";
                }
            }
        }

        /** 视频手势：调整当前窗口背光亮度（0.01~1），不改系统全局设置。 */
        @JavascriptInterface
        public void setBrightness(float value) {
            final float brightness = Math.max(0.01f, Math.min(1f, value));
            runOnUiThread(() -> {
                android.view.WindowManager.LayoutParams params = getWindow().getAttributes();
                params.screenBrightness = brightness;
                getWindow().setAttributes(params);
            });
        }

        /** 退出播放器时恢复跟随系统亮度。 */
        @JavascriptInterface
        public void resetBrightness() {
            runOnUiThread(() -> {
                android.view.WindowManager.LayoutParams params = getWindow().getAttributes();
                params.screenBrightness =
                        android.view.WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE;
                getWindow().setAttributes(params);
            });
        }

        /** 当前系统亮度，归一化到 0~1，供手势起始值使用。 */
        @JavascriptInterface
        public float getBrightness() {
            try {
                int value = android.provider.Settings.System.getInt(
                        getContentResolver(),
                        android.provider.Settings.System.SCREEN_BRIGHTNESS);
                return Math.max(0.01f, Math.min(1f, value / 255f));
            } catch (Exception error) {
                return 0.5f;
            }
        }

        /**
         * 横屏播放使用真正的系统横屏，而不是旋转播放器：
         * landscape = 强制横屏，portrait = 强制竖屏，auto = 恢复系统自动旋转。
         */
        @JavascriptInterface
        public void setOrientation(String mode) {
            runOnUiThread(() -> {
                int orientation;
                if ("landscape".equals(mode)) {
                    orientation = android.content.pm.ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE;
                } else if ("portrait".equals(mode)) {
                    orientation = android.content.pm.ActivityInfo.SCREEN_ORIENTATION_PORTRAIT;
                } else {
                    orientation = android.content.pm.ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED;
                }
                setRequestedOrientation(orientation);
            });
        }

        /** 本地文件服务地址；不可用时返回空字符串。 */
        @JavascriptInterface
        public String getLocalServerUrl() {
            return localServer == null ? "" : localServer.baseUrl();
        }

        /** 手机名称：优先读取系统设备名，取不到时回退机型名称。 */
        @JavascriptInterface
        public String getDeviceName() {
            String name = "";
            try {
                name = Settings.Global.getString(getContentResolver(), "device_name");
            } catch (Exception ignored) {
                // 部分系统不提供设备名设置项
            }
            if (name == null || name.trim().isEmpty()) {
                name = Build.MODEL;
            }
            if (name == null) return "";
            return name.replace('_', ' ').trim();
        }

        /** 云盘 API 根地址（协议 + 主机 + 端口）。 */
        @JavascriptInterface
        public String getApiBaseUrl() {
            return ServerSettings.getApiBase(MainActivity.this);
        }

        /** 配置的云盘站点地址（用于分享链接、跳转）。 */
        @JavascriptInterface
        public String getPublicUrl() {
            return ServerSettings.getUrl(MainActivity.this);
        }

        /** 登录成功后同步服务端域名的鉴权 Cookie。 */
        @JavascriptInterface
        public void syncAuthToken(String token) {
            if (token != null && !token.isEmpty()) syncAuthCookie(token, false);
        }

        @JavascriptInterface
        public void clearAuthToken() {
            syncAuthCookie("", true);
        }

        /** 检查并下载客户端界面热更新；结果通过 window.__dragonUiUpdateResult 回传。 */
        @JavascriptInterface
        public void checkUiUpdate(final boolean manual) {
            UiUpdater.check(
                    MainActivity.this,
                    ServerSettings.getApiBase(MainActivity.this),
                    status -> runOnUiThread(() -> {
                        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
                        if (webView == null) return;
                        webView.evaluateJavascript(
                                "window.__dragonUiUpdateResult&&window.__dragonUiUpdateResult("
                                        + JSONObject.quote(status) + ","
                                        + (manual ? "true" : "false") + ")", null);
                    }));
        }

        /**
         * 统一检查客户端本体（APK）与前端界面热更新。
         * 结果通过 window.__dragonUpdateResult(JSON, manual) 回传；
         * 有新 APK 时直接唤起系统安装界面（未授权未知来源则先跳授权页）。
         */
        @JavascriptInterface
        public void checkUpdates(final boolean manual) {
            final Context appContext = getApplicationContext();
            final String apiBase = ServerSettings.getApiBase(MainActivity.this);
            new Thread(() -> {
                ClientUpdater.Result appResult;
                try {
                    appResult = ClientUpdater.checkAndDownload(
                            appContext,
                            apiBase,
                            percent -> runOnUiThread(() -> {
                                WebView webView = getBridge() != null ? getBridge().getWebView() : null;
                                evalJs(
                                        webView,
                                        "window.__dragonUpdateProgress&&window.__dragonUpdateProgress("
                                                + percent + ")");
                            }));
                } catch (Exception error) {
                    String message = error.getMessage();
                    appResult = ClientUpdater.Result.error(
                            message == null || message.isEmpty() ? "检查客户端更新失败" : message);
                }
                String uiStatus = UiUpdater.checkSync(appContext, apiBase);
                final ClientUpdater.Result finalApp = appResult;
                runOnUiThread(() -> {
                    WebView webView = getBridge() != null ? getBridge().getWebView() : null;
                    String appStatus = finalApp.status;
                    String appError = finalApp.error;
                    boolean permissionRequired = false;
                    boolean launchInstaller = false;
                    if ("downloaded".equals(finalApp.status) && finalApp.apkFile != null) {
                        if (InstallSupport.canInstall(MainActivity.this)) {
                            appStatus = "installed";
                            launchInstaller = true;
                        } else {
                            permissionRequired = true;
                        }
                    }
                    if (finalApp.apkFile != null
                            && "error".equals(appStatus)
                            && appError.isEmpty()) {
                        appError = "安装包不存在";
                    }
                    JSONObject result = new JSONObject();
                    try {
                        JSONObject app = new JSONObject();
                        app.put("status", appStatus);
                        if (!finalApp.version.isEmpty()) app.put("version", finalApp.version);
                        if (!appError.isEmpty()) app.put("error", appError);
                        if (!finalApp.notes.isEmpty()) {
                            JSONArray notes = new JSONArray();
                            for (String note : finalApp.notes) notes.put(note);
                            app.put("notes", notes);
                        }
                        if (permissionRequired) app.put("permissionRequired", true);
                        result.put("app", app);
                        result.put("ui", uiStatus);
                    } catch (Exception ignored) {
                        // JSON 构造成败不影响后续流程
                    }
                    evalJs(
                            webView,
                            "window.__dragonUpdateResult&&window.__dragonUpdateResult("
                                    + JSONObject.quote(result.toString()) + ","
                                    + (manual ? "true" : "false") + ")");
                    if (launchInstaller && finalApp.apkFile != null) {
                        try {
                            InstallSupport.install(MainActivity.this, finalApp.apkFile);
                        } catch (Exception error) {
                            Log.w("DragonUpdate", "install intent failed", error);
                            Toast.makeText(
                                    MainActivity.this,
                                    String.valueOf(error.getMessage()),
                                    Toast.LENGTH_SHORT).show();
                        }
                    } else if (permissionRequired) {
                        if (!InstallSupport.requestInstallPermission(MainActivity.this)) {
                            Toast.makeText(
                                    MainActivity.this,
                                    "系统没有提供安装未知应用的设置页",
                                    Toast.LENGTH_SHORT).show();
                        }
                    }
                });
            }, "dragon-update-check").start();
        }

        @JavascriptInterface
        public String getUiVersion() {
            return UiUpdater.infoJson(MainActivity.this);
        }

        @JavascriptInterface
        public boolean hasStorageAccess() {
            return LocalFs.hasStorageAccess(MainActivity.this);
        }

        /** 跳系统设置申请「所有文件访问权限」。 */
        @JavascriptInterface
        public void requestStorageAccess() {
            runOnUiThread(() -> {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    try {
                        startActivity(new Intent(
                                Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
                                Uri.parse("package:" + getPackageName())));
                    } catch (Exception error) {
                        try {
                            startActivity(new Intent(
                                    Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION));
                        } catch (Exception ignored) {
                            // 系统没有对应设置页时保持静默
                        }
                    }
                } else {
                    requestPermissions(new String[]{
                            android.Manifest.permission.READ_EXTERNAL_STORAGE,
                            android.Manifest.permission.WRITE_EXTERNAL_STORAGE,
                    }, REQUEST_STORAGE);
                }
            });
        }

        /** 用系统应用打开本地文件；APK 走安装流程。 */
        @JavascriptInterface
        public void openLocalFile(String path) {
            runOnUiThread(() -> {
                try {
                    File file = LocalFs.resolve(MainActivity.this, path);
                    if (file.getName().toLowerCase(java.util.Locale.ROOT).endsWith(".apk")) {
                        try {
                            InstallSupport.install(MainActivity.this, file);
                        } catch (IOException denied) {
                            // 未授权时直接跳「安装未知应用」页，用户返回后再点一次即可
                            if (!InstallSupport.requestInstallPermission(MainActivity.this)) {
                                Toast.makeText(
                                        MainActivity.this,
                                        denied.getMessage(),
                                        Toast.LENGTH_SHORT).show();
                            }
                        }
                        return;
                    }
                    LocalFs.open(MainActivity.this, file);
                } catch (Exception ignored) {
                    // 前端会给出失败提示
                }
            });
        }

        /* ------------------------------------------------------ 安装与更新 */

        /** 是否已允许本应用安装 APK（自更新、文件浏览器装包都依赖它）。 */
        @JavascriptInterface
        public boolean canInstallApk() {
            return InstallSupport.canInstall(MainActivity.this);
        }

        /** 跳系统「安装未知应用」授权页。 */
        @JavascriptInterface
        public boolean requestInstallPermission() {
            runOnUiThread(() -> {
                if (!InstallSupport.requestInstallPermission(MainActivity.this)) {
                    Toast.makeText(
                            MainActivity.this,
                            "系统没有提供安装未知应用的设置页",
                            Toast.LENGTH_SHORT).show();
                }
            });
            return true;
        }

        /**
         * 安装指定本地 APK（自更新入口）。返回 false 表示路径无效或尚未授权，
         * 前端可先调用 requestInstallPermission() 再重试。
         */
        @JavascriptInterface
        public boolean installLocalApk(final String path) {
            try {
                final File file = LocalFs.resolve(MainActivity.this, path);
                if (!file.isFile()) return false;
                if (!InstallSupport.canInstall(MainActivity.this)) return false;
                runOnUiThread(() -> {
                    try {
                        InstallSupport.install(MainActivity.this, file);
                    } catch (Exception error) {
                        Toast.makeText(
                                MainActivity.this,
                                String.valueOf(error.getMessage()),
                                Toast.LENGTH_SHORT).show();
                    }
                });
                return true;
            } catch (Exception error) {
                return false;
            }
        }

        /** 云盘里的 APK：下载到 Download 目录，边下边回传进度，完成后打开安装器。 */
        @JavascriptInterface
        public boolean downloadAndInstallApk(final String url, final String fileName) {
            if (url == null
                    || !(url.startsWith("http://") || url.startsWith("https://"))) {
                return false;
            }
            if (!InstallSupport.canInstall(MainActivity.this)) {
                runOnUiThread(() -> {
                    Toast.makeText(
                            MainActivity.this,
                            "请先在设置里允许本应用安装未知应用",
                            Toast.LENGTH_SHORT).show();
                    InstallSupport.requestInstallPermission(MainActivity.this);
                });
                return false;
            }
            final WebView webView = getBridge() != null ? getBridge().getWebView() : null;
            ApkDownloader.start(MainActivity.this, url, fileName, new ApkDownloader.Callback() {
                @Override
                public void onProgress(int percent) {
                    evalJs(
                            webView,
                            "window.__dragonApkProgress&&window.__dragonApkProgress("
                                    + percent + ")");
                }

                @Override
                public void onSuccess(final Uri uri, final File file) {
                    runOnUiThread(() -> {
                        evalJs(
                                webView,
                                "window.__dragonApkResult&&window.__dragonApkResult(true,'')");
                        try {
                            if (uri != null) {
                                InstallSupport.installUri(MainActivity.this, uri);
                            } else {
                                InstallSupport.install(MainActivity.this, file);
                            }
                        } catch (Exception error) {
                            Log.w("DragonApk", "install intent failed", error);
                            Toast.makeText(
                                    MainActivity.this,
                                    String.valueOf(error.getMessage()),
                                    Toast.LENGTH_SHORT).show();
                        }
                    });
                }

                @Override
                public void onError(final String message) {
                    evalJs(
                            webView,
                            "window.__dragonApkResult&&window.__dragonApkResult(false,"
                                    + JSONObject.quote(message) + ")");
                }
            });
            return true;
        }

        /** 通用下载：把云盘直链文件保存到系统 Download 目录，进度与结果经 JSON 回调。 */
        @JavascriptInterface
        public boolean saveUrlToDownloads(
                final String requestId, final String url, final String fileName, final String mime) {
            if (requestId == null
                    || requestId.isEmpty()
                    || url == null
                    || !(url.startsWith("http://") || url.startsWith("https://"))) {
                return false;
            }
            final WebView webView = getBridge() != null ? getBridge().getWebView() : null;
            DownloadSaver.startUrl(MainActivity.this, requestId, url, fileName, mime, new DownloadSaver.Callback() {
                @Override
                public void onProgress(int percent) {
                    evalJs(
                            webView,
                            "window.__dragonDownloadProgress&&window.__dragonDownloadProgress("
                                    + JSONObject.quote(requestId) + "," + percent + ")");
                }

                @Override
                public void onSuccess(String location) {
                    evalJs(
                            webView,
                            "window.__dragonDownloadResult&&window.__dragonDownloadResult("
                                    + JSONObject.quote(requestId)
                                    + ",true,"
                                    + JSONObject.quote(location)
                                    + ")");
                }

                @Override
                public void onError(String message) {
                    evalJs(
                            webView,
                            "window.__dragonDownloadResult&&window.__dragonDownloadResult("
                                    + JSONObject.quote(requestId)
                                    + ",false,"
                                    + JSONObject.quote(message)
                                    + ")");
                }
            });
            return true;
        }

        /** 远程/隧道文件下载：前端分块写入，原生端写入 Download 目录。 */
        @JavascriptInterface
        public boolean beginBlobDownload(String requestId, String fileName, String mime) {
            if (requestId == null || requestId.isEmpty()) return false;
            try {
                DownloadSaver.beginBlob(MainActivity.this, requestId, fileName, mime);
                return true;
            } catch (Exception error) {
                Log.w("DragonDownload", "begin blob download failed", error);
                return false;
            }
        }

        /** 断点续传下载：返回已写入的字节偏移（失败返回 -1）。 */
        @JavascriptInterface
        public long beginBlobDownloadResumable(String requestId, String fileName, String mime) {
            if (requestId == null || requestId.isEmpty()) return -1;
            try {
                return DownloadSaver.beginBlobResumable(MainActivity.this, requestId, fileName, mime);
            } catch (Exception error) {
                Log.w("DragonDownload", "begin resumable blob download failed", error);
                return -1;
            }
        }

        @JavascriptInterface
        public boolean appendBlobDownload(String requestId, String base64) {
            try {
                DownloadSaver.appendBlob(requestId, base64);
                return true;
            } catch (Exception error) {
                Log.w("DragonDownload", "append blob download failed", error);
                DownloadSaver.cancelBlob(requestId);
                return false;
            }
        }

        @JavascriptInterface
        public boolean finishBlobDownload(String requestId) {
            try {
                DownloadSaver.finishBlob(requestId);
                return true;
            } catch (Exception error) {
                Log.w("DragonDownload", "finish blob download failed", error);
                return false;
            }
        }

        @JavascriptInterface
        public void cancelBlobDownload(String requestId) {
            DownloadSaver.discardBlob(MainActivity.this, requestId);
        }

        /** 暂停/网络中断：保留已下载分片供重试续传。 */
        @JavascriptInterface
        public void pauseBlobDownload(String requestId) {
            DownloadSaver.pauseBlob(requestId);
        }

        /** 下载进行中更新系统通知（进度条），cancellable 时显示取消按钮。 */
        @JavascriptInterface
        public void showDownloadNotification(
                String requestId, String fileName, int percent, boolean cancellable) {
            DownloadNotifier.progress(
                    MainActivity.this, requestId, fileName, percent, cancellable);
        }

        /** 移除下载通知（页面取消/通知栏取消时调用）。 */
        @JavascriptInterface
        public void cancelDownloadNotification(String requestId) {
            DownloadNotifier.cancel(MainActivity.this, requestId);
        }

        /** 取消云盘直链下载（中断原生 HttpURLConnection）。 */
        @JavascriptInterface
        public void cancelUrlDownload(String requestId) {
            DownloadSaver.cancelUrl(requestId);
        }

        /** 下载结束通知：ok 为成功/失败，detail 为保存位置或失败原因。 */
        @JavascriptInterface
        public void finishDownloadNotification(
                String requestId, String fileName, boolean ok, String detail) {
            DownloadNotifier.finish(MainActivity.this, requestId, fileName, ok, detail);
        }

        /** 上传进行中更新系统通知（进度条），cancellable 时显示取消按钮。 */
        @JavascriptInterface
        public void showUploadNotification(
                String requestId, String fileName, int percent, boolean cancellable) {
            DownloadNotifier.uploadProgress(
                    MainActivity.this, requestId, fileName, percent, cancellable);
        }

        /** 移除上传通知（页面取消/通知栏取消/重新入队时调用）。 */
        @JavascriptInterface
        public void cancelUploadNotification(String requestId) {
            DownloadNotifier.cancelUpload(MainActivity.this, requestId);
        }

        /** 上传结束通知：ok 成功/失败，detail 为结果/失败原因，openPath 为点击后打开的目标目录。 */
        @JavascriptInterface
        public void finishUploadNotification(
                String requestId,
                String fileName,
                boolean ok,
                String detail,
                String openPath) {
            DownloadNotifier.uploadFinish(
                    MainActivity.this, requestId, fileName, ok, detail, openPath);
        }

        /** 当前安装包版本号，形如 "1.6 (7)"，供自更新比较。 */
        @JavascriptInterface
        public String getAppVersion() {
            try {
                PackageInfo info = getPackageManager().getPackageInfo(getPackageName(), 0);
                long code = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
                        ? info.getLongVersionCode()
                        : info.versionCode;
                return info.versionName + " (" + code + ")";
            } catch (Exception error) {
                return "";
            }
        }

        /* ------------------------------------------------------ 后台运行 */

        @JavascriptInterface
        public boolean ignoresBatteryOptimizations() {
            return InstallSupport.ignoresBatteryOptimizations(MainActivity.this);
        }

        /** 弹「忽略电池优化」确认框。 */
        @JavascriptInterface
        public boolean requestIgnoreBatteryOptimizations() {
            runOnUiThread(() -> {
                if (!InstallSupport.requestIgnoreBatteryOptimizations(MainActivity.this)) {
                    Toast.makeText(
                            MainActivity.this,
                            "系统没有提供电池优化设置页",
                            Toast.LENGTH_SHORT).show();
                }
            });
            return true;
        }

        /** 后台保活状态与权限汇总（JSON 字符串）。 */
        @JavascriptInterface
        public String getKeepAliveState() {
            return KeepAliveService.stateJson(MainActivity.this);
        }

        @JavascriptInterface
        public boolean startKeepAlive() {
            try {
                KeepAliveService.start(MainActivity.this);
                return true;
            } catch (Exception error) {
                Log.w("DragonKeepAlive", "start keepalive failed", error);
                return false;
            }
        }

        /** 以指定空闲超时（毫秒）开启保活；运行中调用可更新时长并重置计时。 */
        @JavascriptInterface
        public boolean startKeepAliveWithTimeout(long idleTimeoutMs) {
            try {
                KeepAliveService.start(MainActivity.this, idleTimeoutMs);
                return true;
            } catch (Exception error) {
                Log.w("DragonKeepAlive", "start keepalive with timeout failed", error);
                return false;
            }
        }

        @JavascriptInterface
        public void stopKeepAlive() {
            KeepAliveService.stop(MainActivity.this);
        }

        /** 页面把 P2P 状态变化写入保活诊断日志，方便排查息屏掉线。 */
        @JavascriptInterface
        public void keepAliveEvent(String name, String detail) {
            KeepAliveService.recordEvent(MainActivity.this, name, detail);
        }

        /** 页面有远程访问/传输时上报，用于重置保活空闲计时。 */
        @JavascriptInterface
        public void p2pActivity() {
            KeepAliveService.touch();
        }

        @JavascriptInterface
        public boolean hasNotificationPermission() {
            if (Build.VERSION.SDK_INT < 33) return true;
            return checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                    == PackageManager.PERMISSION_GRANTED;
        }

        /** 用户主动点击授权时调用，即使之前拒绝过也重新请求系统弹窗。 */
        @JavascriptInterface
        public boolean requestNotificationPermission() {
            if (Build.VERSION.SDK_INT < 33) return true;
            if (hasNotificationPermission()) return true;
            runOnUiThread(() -> {
                notificationAsked = true;
                requestPermissions(
                        new String[]{Manifest.permission.POST_NOTIFICATIONS},
                        REQUEST_NOTIFICATIONS);
            });
            return false;
        }

        @JavascriptInterface
        public void openNotificationSettings() {
            runOnUiThread(() -> {
                try {
                    Intent intent = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS);
                    intent.putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName());
                    startActivity(intent);
                } catch (Exception error) {
                    openAppDetailsSettings();
                }
            });
        }

        @JavascriptInterface
        public void openAppDetailsSettings() {
            runOnUiThread(() -> {
                try {
                    Intent intent = new Intent(
                            Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                            Uri.parse("package:" + getPackageName()));
                    startActivity(intent);
                } catch (Exception ignored) {
                    // 系统没有对应设置页时保持静默
                }
            });
        }

        /** 通过系统分享面板发送本地文件。 */
        @JavascriptInterface
        public void shareLocalFile(String path) {
            runOnUiThread(() -> {
                try {
                    File file = LocalFs.resolve(MainActivity.this, path);
                    Uri uri = androidx.core.content.FileProvider.getUriForFile(
                            MainActivity.this,
                            getPackageName() + ".fileprovider",
                            file);
                    Intent share = new Intent(Intent.ACTION_SEND);
                    share.setType(LocalFs.mimeOf(file.getName()));
                    share.putExtra(Intent.EXTRA_STREAM, uri);
                    share.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    startActivity(Intent.createChooser(share, file.getName()));
                } catch (Exception ignored) {
                    // 没有分享目标时保持静默
                }
            });
        }

        /* ------------------------------------------------------ 音乐控制 */

        @JavascriptInterface
        public void musicLoad(final String json) {
            runOnUiThread(() -> {
                pendingMusicLoad = json;
                if (musicController != null) {
                    pendingMusicLoad = null;
                    loadMusic(json);
                }
            });
        }

        @JavascriptInterface
        public void musicPlay() {
            runOnUiThread(() -> {
                if (musicController == null) return;
                if (musicController.getPlaybackState() == Player.STATE_IDLE) {
                    musicController.prepare();
                }
                musicController.play();
            });
        }

        @JavascriptInterface
        public void musicPause() {
            runOnUiThread(() -> {
                if (musicController != null) musicController.pause();
            });
        }

        @JavascriptInterface
        public void musicPlayIndex(final int index, final boolean play) {
            runOnUiThread(() -> {
                if (musicController == null) return;
                int count = musicController.getMediaItemCount();
                if (index < 0 || index >= count) return;
                musicController.seekToDefaultPosition(index);
                if (play) musicController.play();
            });
        }

        @JavascriptInterface
        public void musicNext() {
            runOnUiThread(() -> {
                if (musicController != null) musicController.seekToNextMediaItem();
            });
        }

        @JavascriptInterface
        public void musicPrevious() {
            runOnUiThread(() -> {
                if (musicController != null) musicController.seekToPreviousMediaItem();
            });
        }

        @JavascriptInterface
        public void musicSeek(final long positionMs) {
            runOnUiThread(() -> {
                if (musicController != null) musicController.seekTo(Math.max(0, positionMs));
            });
        }

        @JavascriptInterface
        public void musicSetMode(final String mode) {
            runOnUiThread(() -> applyMusicMode(mode));
        }

        @JavascriptInterface
        public void musicSetVolume(final float volume) {
            runOnUiThread(() -> {
                if (musicController != null) {
                    musicController.setVolume(Math.max(0, Math.min(1, volume)));
                }
            });
        }

        @JavascriptInterface
        public String musicGetState() {
            return lastMusicStateJson;
        }

        @JavascriptInterface
        public void musicStop() {
            runOnUiThread(() -> {
                pendingMusicLoad = null;
                if (musicController != null) {
                    musicController.stop();
                    musicController.clearMediaItems();
                }
                lastMusicStateJson = "{}";
                stopService(new Intent(MainActivity.this, MusicService.class));
                notifyMusicState();
            });
        }

        /** 标签解析完成后更新当前曲目的标题/封面，通知栏和锁屏也会跟着变。 */
        @JavascriptInterface
        public void musicUpdateMetadata(final int index, final String json) {
            runOnUiThread(() -> {
                if (musicController == null) return;
                try {
                    int count = musicController.getMediaItemCount();
                    if (index < 0 || index >= count) return;
                    JSONObject meta = new JSONObject(json);
                    MediaMetadata.Builder builder = new MediaMetadata.Builder()
                            .setTitle(meta.optString("title", ""))
                            .setArtist(meta.optString("artist", ""))
                            .setAlbumTitle(meta.optString("album", ""))
                            .setIsPlayable(true)
                            .setIsBrowsable(false);
                    String artwork = meta.optString("artwork");
                    if (!artwork.isEmpty()) builder.setArtworkUri(Uri.parse(artwork));
                    MediaItem existing = musicController.getMediaItemAt(index);
                    musicController.replaceMediaItem(
                            index,
                            existing.buildUpon().setMediaMetadata(builder.build()).build());
                } catch (Exception ignored) {
                    // 元数据更新失败不影响播放
                }
            });
        }

        @JavascriptInterface
        public void enterMusicPip() {
            runOnUiThread(MainActivity.this::enterMusicPip);
        }

        /**
         * 走系统通知音频流播放聊天提示音（USAGE_NOTIFICATION），
         * 跟随通知音量而不是媒体音量。返回 false 时前端会回退到 Web Audio。
         */
        @JavascriptInterface
        public boolean playNotificationSound(String preset, float volume) {
            return NotificationSoundPlayer.play(preset, volume);
        }

        /**
         * AI 回合运行期间开启/关闭临时后台保活：前台服务 + 唤醒锁 + Wi-Fi 锁，
         * 避免息屏后进程被冻结或网络休眠导致收不到完成事件和提示音。
         */
        @JavascriptInterface
        public boolean setAiTaskActive(boolean active) {
            return AiTaskService.setActive(MainActivity.this, active);
        }

        /** 消息守护：登录后常驻后台连接，接收息屏时的消息与提问。 */
        @JavascriptInterface
        public boolean setInboxGuardActive(boolean active) {
            return InboxGuardService.setActive(MainActivity.this, active);
        }

        @JavascriptInterface
        public boolean isInboxGuardActive() {
            return InboxGuardService.isActive();
        }

        /** 通用消息中心：弹出系统通知（question 类带通知栏直接回复）。 */
        @JavascriptInterface
        public boolean showInboxNotification(
                String threadId, String title, String body, String kind, int messageId) {
            return InboxNotifier.show(
                    MainActivity.this, threadId, title, body, kind, messageId);
        }

        @JavascriptInterface
        public void cancelInboxNotification(String threadId) {
            InboxNotifier.cancel(MainActivity.this, threadId);
        }

        /** 日历提醒通知：点击打开日历，附带完成 / 稍后提醒快捷操作。 */
        @JavascriptInterface
        public boolean showCalendarReminderNotification(
                String threadId, String title, String body, int itemId, boolean isTodo) {
            return InboxNotifier.showCalendar(
                    MainActivity.this, threadId, title, body, itemId, isTodo);
        }
    }

    @Override
    public void onRequestPermissionsResult(
            int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQUEST_STORAGE) notifyStorageChanged();
        notifyAndroidResume();
    }

    /**
     * 先让网页处理返回：关闭菜单/弹窗、退出多选、返回上级目录。
     * 网页返回 "handled" 时什么都不做；返回 "exit" 时退出 App；
     * 网页没有处理函数（登录页等）时，退回 WebView 历史，再退出。
     */
    private void handleWebBack() {
        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        if (webView == null) {
            exitOrBackground();
            return;
        }
        webView.evaluateJavascript(
                "(function(){try{return window.__dragonHandleBack?window.__dragonHandleBack():'unhandled'}"
                        + "catch(e){return 'unhandled'}})()",
                value -> {
                    if (value != null && value.contains("handled")) {
                        return;
                    }
                    if (value != null && value.contains("exit")) {
                        exitOrBackground();
                        return;
                    }
                    if (webView.canGoBack()) {
                        webView.goBack();
                    } else {
                        exitOrBackground();
                    }
                });
    }

    /**
     * 后台保活运行期间按返回键只退到后台，不能 finish（Activity 销毁会连带停止保活）；
     * 需要彻底退出时先在通知栏点「停止保活」或从最近任务划掉。
     */
    private void exitOrBackground() {
        if (KeepAliveService.isRunning()) {
            moveTaskToBack(true);
        } else {
            finish();
        }
    }

    /** 自用客户端：不校验 HTTPS 证书，支持自签名、IP 和域名不匹配。 */
    private static class TrustAllWebViewClient extends BridgeWebViewClient {
        private final Context appContext;

        TrustAllWebViewClient(Bridge bridge, Context context) {
            super(bridge);
            this.appContext = context;
        }

        /** 有热更新版本时，用同一 https://localhost 源提供新前端资源。 */
        @Override
        public WebResourceResponse shouldInterceptRequest(
                WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            if (uri != null && "localhost".equals(uri.getHost())) {
                WebResourceResponse response = UiUpdater.openAsset(appContext, uri);
                if (response != null) return response;
                // 单页应用的历史子路径（/chat/、/list/ 等）在本地没有对应文件，
                // 导航请求回落到 index.html，避免刷新时发往真实 localhost 被拒绝。
                if (request.isForMainFrame()) {
                    Uri root = uri.buildUpon().path("/").clearQuery().fragment(null).build();
                    WebResourceResponse fallback = UiUpdater.openAsset(appContext, root);
                    if (fallback != null) return fallback;
                }
            }
            return super.shouldInterceptRequest(view, request);
        }

        @SuppressLint("WebViewClientOnReceivedSslError")
        @Override
        public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
            handler.proceed();
        }
    }

    @Override
    public void onResume() {
        super.onResume();
        String saved = ServerSettings.getUrl(this);
        if (loadedUrl != null && !saved.equals(loadedUrl)) {
            loadedUrl = saved;
            // 前端已打包在 APK 内，服务器地址只影响 API 基址；重载页面让配置生效。
            if (getBridge() != null && getBridge().getWebView() != null) {
                getBridge().getWebView().reload();
            }
        }
        boolean access = LocalFs.hasStorageAccess(this);
        if (lastStorageAccess == null || lastStorageAccess != access) {
            lastStorageAccess = access;
            notifyStorageChanged();
        }
        notifyAndroidResume();
    }

    private void notifyAndroidResume() {
        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        evalJs(webView, "window.__dragonAndroidResume&&window.__dragonAndroidResume()");
    }

    /** 供保活服务在原生定时器/网络回调里驱动页面 P2P 心跳。 */
    static boolean hasActivePage() {
        return activeInstance != null && !activeInstance.isDestroyed();
    }

    static void evalInPage(final String script) {
        final MainActivity activity = activeInstance;
        if (activity == null) return;
        activity.runOnUiThread(() -> {
            if (activity.isDestroyed()) return;
            WebView webView = activity.getBridge() != null ? activity.getBridge().getWebView() : null;
            activity.evalJs(webView, script);
        });
    }

    /** 通知栏点击「取消」：让页面中止对应远程下载任务（原生侧已调用 cancelBlob）。 */
    static void cancelDownloadFromNotification(final String requestId) {
        final MainActivity activity = activeInstance;
        if (activity == null) return;
        final String script =
                "window.__dragonDownloadCancel&&window.__dragonDownloadCancel("
                        + JSONObject.quote(requestId) + ")";
        activity.runOnUiThread(() -> {
            if (activity.isDestroyed()) return;
            WebView webView = activity.getBridge() != null ? activity.getBridge().getWebView() : null;
            activity.evalJs(webView, script);
        });
    }

    /** 通知栏点击上传进度上的「取消」：让页面中止对应上传任务。 */
    static void cancelUploadFromNotification(final String requestId) {
        final MainActivity activity = activeInstance;
        if (activity == null) return;
        final String script =
                "window.__dragonUploadCancel&&window.__dragonUploadCancel("
                        + JSONObject.quote(requestId) + ")";
        activity.runOnUiThread(() -> {
            if (activity.isDestroyed()) return;
            WebView webView = activity.getBridge() != null ? activity.getBridge().getWebView() : null;
            activity.evalJs(webView, script);
        });
    }

    /** 驱动页面 P2P / AI 心跳，并在 JS 真正执行后回调，用于诊断 WebView 是否被系统冻结。 */
    static void evalTick(final Runnable onAck) {
        final MainActivity activity = activeInstance;
        if (activity == null) return;
        activity.runOnUiThread(() -> {
            if (activity.isDestroyed()) return;
            WebView webView = activity.getBridge() != null ? activity.getBridge().getWebView() : null;
            if (webView == null) return;
            try {
                webView.evaluateJavascript(
                        "(function(){try{"
                                + "if(window.__dragonP2pTick){window.__dragonP2pTick();}"
                                + "if(window.__dragonAgentTick){window.__dragonAgentTick();}"
                                + "return 'ok'}catch(e){return 'error:'+e}})()",
                        value -> {
                            if (value != null && value.contains("ok") && onAck != null) {
                                onAck.run();
                            }
                        });
            } catch (Exception ignored) {
                // WebView 已销毁时保持静默
            }
        });
    }

    /** AI 任务保活服务定时调用：驱动页面 AI WebSocket 心跳、僵死检测与重连。 */
    static void evalAgentTick() {
        evalInPage("window.__dragonAgentTick&&window.__dragonAgentTick()");
    }

    @Override
    public void onDestroy() {
        // Activity 销毁后 WebView 里的 P2P 链路随之结束，保活服务没有意义，避免留下僵尸通知。
        if (!isChangingConfigurations()) {
            KeepAliveService.stopForActivity(getApplicationContext());
            AiTaskService.stop(getApplicationContext());
            InboxGuardService.setActive(getApplicationContext(), false);
        }
        NotificationSoundPlayer.stop();
        musicHandler.removeCallbacks(musicTick);
        if (musicController != null) {
            musicController.removeListener(musicListener);
            musicController = null;
        }
        if (musicControllerFuture != null) {
            MediaController.releaseFuture(musicControllerFuture);
            musicControllerFuture = null;
        }
        if (activeInstance == this) activeInstance = null;
        // LocalFsServer 是进程级单例：Activity 销毁后音乐服务仍要用它读本机文件。
        super.onDestroy();
    }

    /* ------------------------------------------------------------ 音乐播放 */

    private void connectMusicController() {
        if (musicControllerFuture != null) return;
        try {
            SessionToken token = new SessionToken(
                    this, new ComponentName(this, MusicService.class));
            musicControllerFuture = new MediaController.Builder(this, token).buildAsync();
            musicControllerFuture.addListener(() -> {
                if (isDestroyed()) return;
                try {
                    musicController = musicControllerFuture.get();
                } catch (Exception error) {
                    return;
                }
                musicController.addListener(musicListener);
                if (pendingMusicLoad != null) {
                    String pending = pendingMusicLoad;
                    pendingMusicLoad = null;
                    loadMusic(pending);
                }
                notifyMusicState();
            }, ContextCompat.getMainExecutor(this));
        } catch (Exception ignored) {
            musicControllerFuture = null;
        }
    }

    static void notifyMusicChanged() {
        MainActivity activity = activeInstance;
        if (activity == null) return;
        activity.runOnUiThread(activity::notifyMusicState);
    }

    private void captureMusicState() {
        if (musicController == null) return;
        try {
            JSONObject json = new JSONObject();
            json.put("playing", musicController.isPlaying());
            json.put("position", Math.max(0, musicController.getCurrentPosition()));
            long duration = musicController.getDuration();
            json.put("duration", duration == C.TIME_UNSET || duration < 0 ? 0 : duration);
            json.put("index", Math.max(0, musicController.getCurrentMediaItemIndex()));
            json.put("volume", musicController.getVolume());
            json.put("mode", musicMode());
            MediaItem item = musicController.getCurrentMediaItem();
            json.put("mediaId", item != null && item.mediaId != null ? item.mediaId : "");
            lastMusicStateJson = json.toString();
        } catch (Exception ignored) {
            // 控制器正在切换时可能短暂不可读
        }
    }

    private void notifyMusicState() {
        captureMusicState();
        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        if (webView == null) return;
        webView.evaluateJavascript(
                "window.__dragonMusicState&&window.__dragonMusicState("
                        + JSONObject.quote(lastMusicStateJson) + ")",
                null);
    }

    private String musicMode() {
        if (musicController == null) return "order";
        if (musicController.getShuffleModeEnabled()) return "shuffle";
        int repeat = musicController.getRepeatMode();
        if (repeat == Player.REPEAT_MODE_ONE) return "one";
        if (repeat == Player.REPEAT_MODE_ALL) return "loop";
        return "order";
    }

    private void applyMusicMode(String mode) {
        if (musicController == null) return;
        if ("shuffle".equals(mode)) {
            musicController.setShuffleModeEnabled(true);
            musicController.setRepeatMode(Player.REPEAT_MODE_ALL);
        } else if ("one".equals(mode)) {
            musicController.setShuffleModeEnabled(false);
            musicController.setRepeatMode(Player.REPEAT_MODE_ONE);
        } else if ("loop".equals(mode)) {
            musicController.setShuffleModeEnabled(false);
            musicController.setRepeatMode(Player.REPEAT_MODE_ALL);
        } else {
            musicController.setShuffleModeEnabled(false);
            musicController.setRepeatMode(Player.REPEAT_MODE_OFF);
        }
    }

    private void loadMusic(String payload) {
        if (musicController == null) {
            pendingMusicLoad = payload;
            return;
        }
        try {
            JSONObject root = new JSONObject(payload);
            JSONArray array = root.optJSONArray("items");
            if (array == null) return;
            List<MediaItem> items = new ArrayList<>();
            for (int index = 0; index < array.length(); index += 1) {
                JSONObject item = array.getJSONObject(index);
                String url = item.optString("url");
                if (url.isEmpty()) continue;
                MediaMetadata.Builder metadata = new MediaMetadata.Builder()
                        .setTitle(item.optString("title"))
                        .setArtist(item.optString("artist"))
                        .setAlbumTitle(item.optString("album"))
                        .setIsPlayable(true)
                        .setIsBrowsable(false);
                String artwork = item.optString("artwork");
                if (!artwork.isEmpty()) metadata.setArtworkUri(Uri.parse(artwork));
                MediaItem.Builder builder = new MediaItem.Builder()
                        .setUri(url)
                        .setMediaId(item.optString("path"))
                        .setMediaMetadata(metadata.build());
                String mime = item.optString("mime");
                if (!mime.isEmpty()) builder.setMimeType(mime);
                items.add(builder.build());
            }
            if (items.isEmpty()) return;
            int startIndex = Math.max(0, Math.min(root.optInt("index", 0), items.size() - 1));
            long position = Math.max(0, root.optLong("position", 0));
            float volume = (float) root.optDouble("volume", 1);
            applyMusicMode(root.optString("mode", "order"));
            musicController.setVolume(volume);
            musicController.setMediaItems(items, startIndex, position);
            musicController.prepare();
            if (root.optBoolean("play", false)) musicController.play();
            requestNotificationPermission();
        } catch (Exception ignored) {
            // 非法播放列表时保持当前播放
        }
    }

    /** 从后台线程安全地把结果回传给 WebView。 */
    private void evalJs(final WebView webView, final String script) {
        if (webView == null) return;
        runOnUiThread(() -> {
            try {
                webView.evaluateJavascript(script, null);
            } catch (Exception ignored) {
                // WebView 已销毁时保持静默
            }
        });
    }

    private void requestNotificationPermission() {
        if (Build.VERSION.SDK_INT < 33 || notificationAsked) return;
        notificationAsked = true;
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(
                    new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQUEST_NOTIFICATIONS);
        }
    }

    private void notifyPip(boolean active) {
        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        if (webView == null) return;
        webView.evaluateJavascript(
                "window.__dragonPipChanged&&window.__dragonPipChanged(" + active + ")", null);
    }

    @Override
    public void onPictureInPictureModeChanged(
            boolean isInPictureInPictureMode, Configuration newConfig) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig);
        notifyPip(isInPictureInPictureMode);
    }

    private void enterMusicPip() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        try {
            PictureInPictureParams params = new PictureInPictureParams.Builder()
                    .setAspectRatio(new Rational(16, 9))
                    .build();
            enterPictureInPictureMode(params);
        } catch (Exception ignored) {
            // 系统不允许时保持全屏
        }
    }
}
