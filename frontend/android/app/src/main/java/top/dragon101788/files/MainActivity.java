package top.dragon101788.files;

import android.annotation.SuppressLint;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.SslErrorHandler;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;

import androidx.activity.OnBackPressedCallback;

import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;

import org.json.JSONObject;

import java.io.File;
import java.io.IOException;

import fi.iki.elonen.NanoHTTPD;

public class MainActivity extends BridgeActivity {
    private static final int REQUEST_STORAGE = 1001;

    private String loadedUrl;
    private LocalFsServer localServer;
    private Boolean lastStorageAccess;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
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
        try {
            localServer = new LocalFsServer(this);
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

        /** 用系统应用打开本地文件。 */
        @JavascriptInterface
        public void openLocalFile(String path) {
            runOnUiThread(() -> {
                try {
                    File file = LocalFs.resolve(MainActivity.this, path);
                    LocalFs.open(MainActivity.this, file);
                } catch (Exception ignored) {
                    // 前端会给出失败提示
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
    }

    @Override
    public void onRequestPermissionsResult(
            int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQUEST_STORAGE) notifyStorageChanged();
    }

    /**
     * 先让网页处理返回：关闭菜单/弹窗、退出多选、返回上级目录。
     * 网页返回 "handled" 时什么都不做；返回 "exit" 时退出 App；
     * 网页没有处理函数（登录页等）时，退回 WebView 历史，再退出。
     */
    private void handleWebBack() {
        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        if (webView == null) {
            finish();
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
                        finish();
                        return;
                    }
                    if (webView.canGoBack()) {
                        webView.goBack();
                    } else {
                        finish();
                    }
                });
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
    }

    @Override
    public void onDestroy() {
        if (localServer != null) {
            localServer.stop();
            localServer = null;
        }
        super.onDestroy();
    }
}
