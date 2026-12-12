package top.dragon101788.files;

import android.content.Context;
import android.content.SharedPreferences;

import java.net.URI;
import java.net.URISyntaxException;
import java.util.Locale;

public final class ServerSettings {
    private static final String PREFS = "dragon_client";
    private static final String KEY_URL = "server_url";

    public static final String DEFAULT_URL = "https://dragon101788.top:8900/files/";

    private ServerSettings() {}

    public static String getUrl(Context context) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        return prefs.getString(KEY_URL, DEFAULT_URL);
    }

    public static void setUrl(Context context, String url) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                .edit()
                .putString(KEY_URL, url)
                .apply();
    }

    /** 云盘 API 的根地址：只保留协议、主机和端口（API 在站点根路径，不在 /files/ 下）。 */
    public static String getApiBase(Context context) {
        try {
            URI uri = new URI(getUrl(context));
            String scheme = uri.getScheme();
            String host = uri.getHost();
            if (scheme == null || scheme.isEmpty() || host == null || host.isEmpty()) {
                return "";
            }
            if (host.contains(":") && !host.startsWith("[")) {
                host = "[" + host + "]";
            }
            String value = scheme + "://" + host;
            if (uri.getPort() > 0) value += ":" + uri.getPort();
            return value;
        } catch (URISyntaxException error) {
            return "";
        }
    }

    public static String normalize(String raw) {
        String value = raw == null ? "" : raw.trim();
        if (value.isEmpty()) {
            throw new IllegalArgumentException("请输入服务器地址");
        }
        if (!value.matches("(?i)^[a-z][a-z0-9+.-]*://.*")) {
            value = "http://" + value;
        }

        URI uri;
        try {
            uri = new URI(value);
        } catch (URISyntaxException e) {
            throw new IllegalArgumentException("服务器地址格式不正确");
        }

        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
        if (!scheme.equals("http") && !scheme.equals("https")) {
            throw new IllegalArgumentException("只支持 http:// 或 https://");
        }
        if (uri.getHost() == null || uri.getHost().isEmpty()) {
            throw new IllegalArgumentException("服务器地址缺少主机名");
        }
        if (uri.getUserInfo() != null) {
            throw new IllegalArgumentException("服务器地址不能包含用户名/密码");
        }

        String host = uri.getHost();
        if (host.contains(":") && !host.startsWith("[")) {
            host = "[" + host + "]";
        }
        String path = uri.getRawPath();
        if (path == null || path.isEmpty()) {
            path = "/";
        }
        if (!path.startsWith("/")) {
            path = "/" + path;
        }
        while (path.endsWith("/")) {
            path = path.substring(0, path.length() - 1);
        }
        path = path + "/";

        StringBuilder builder = new StringBuilder();
        builder.append(scheme).append("://").append(host);
        if (uri.getPort() > 0) {
            builder.append(':').append(uri.getPort());
        }
        builder.append(path);
        return builder.toString();
    }
}
