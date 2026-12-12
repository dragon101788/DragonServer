package top.dragon101788.files;

import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLConnection;
import java.security.SecureRandom;
import java.security.cert.X509Certificate;

import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;

/**
 * 客户端统一的自签名/主机名不匹配放行策略。
 * 只用于本机文件服务代理和界面热更新，不暴露给网页。
 */
final class Network {
    private Network() {}

    static HttpURLConnection open(String url) throws IOException {
        URL parsed = new URL(url);
        if (!"http".equalsIgnoreCase(parsed.getProtocol())
                && !"https".equalsIgnoreCase(parsed.getProtocol())) {
            throw new IOException("只支持 http/https");
        }
        URLConnection connection = parsed.openConnection();
        connection.setConnectTimeout(6000);
        connection.setReadTimeout(30000);
        if (connection instanceof HttpsURLConnection) {
            HttpsURLConnection https = (HttpsURLConnection) connection;
            https.setSSLSocketFactory(trustAllContext().getSocketFactory());
            https.setHostnameVerifier((hostname, session) -> true);
        }
        return (HttpURLConnection) connection;
    }

    private static SSLContext trustAllContext() throws IOException {
        try {
            SSLContext context = SSLContext.getInstance("TLS");
            context.init(null, new TrustManager[]{new X509TrustManager() {
                @Override
                public void checkClientTrusted(X509Certificate[] chain, String authType) {}

                @Override
                public void checkServerTrusted(X509Certificate[] chain, String authType) {}

                @Override
                public X509Certificate[] getAcceptedIssuers() {
                    return new X509Certificate[0];
                }
            }}, new SecureRandom());
            return context;
        } catch (Exception error) {
            throw new IOException("初始化 TLS 失败", error);
        }
    }
}
