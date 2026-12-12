package top.dragon101788.files;

import android.annotation.SuppressLint;
import android.content.Intent;
import android.net.http.SslError;
import android.os.Bundle;
import android.webkit.JavascriptInterface;
import android.webkit.SslErrorHandler;
import android.webkit.WebView;

import androidx.activity.OnBackPressedCallback;

import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;

public class MainActivity extends BridgeActivity {
    private String loadedUrl;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                handleWebBack();
            }
        });
        final String saved = ServerSettings.getUrl(this);
        loadedUrl = saved;
        if (getBridge() != null && getBridge().getWebView() != null) {
            getBridge().getWebView().setWebViewClient(new TrustAllWebViewClient(getBridge()));
            installSettingsBridge(getBridge().getWebView());
        }
        if (!saved.equals(ServerSettings.DEFAULT_URL)
                && getBridge() != null
                && getBridge().getWebView() != null) {
            getBridge().getWebView().postDelayed(() -> {
                if (getBridge() != null && getBridge().getWebView() != null) {
                    String current = ServerSettings.getUrl(MainActivity.this);
                    loadedUrl = current;
                    getBridge().getWebView().loadUrl(current);
                }
            }, 300);
        }
    }

    @SuppressLint("AddJavascriptInterface")
    private void installSettingsBridge(android.webkit.WebView webView) {
        webView.addJavascriptInterface(new SettingsBridge(), "DragonAndroid");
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
        TrustAllWebViewClient(Bridge bridge) {
            super(bridge);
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
            if (getBridge() != null && getBridge().getWebView() != null) {
                getBridge().getWebView().loadUrl(saved);
            }
        }
    }
}
