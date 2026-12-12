package top.dragon101788.files;

import android.annotation.SuppressLint;
import android.content.Intent;
import android.net.http.SslError;
import android.os.Bundle;
import android.webkit.JavascriptInterface;
import android.webkit.SslErrorHandler;
import android.webkit.WebView;

import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;

public class MainActivity extends BridgeActivity {
    private String loadedUrl;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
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
