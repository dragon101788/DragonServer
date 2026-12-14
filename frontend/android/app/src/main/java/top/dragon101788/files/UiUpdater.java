package top.dragon101788.files;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;
import android.webkit.WebResourceResponse;

import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLConnection;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.security.cert.X509Certificate;
import java.util.HashMap;
import java.util.Map;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;

/**
 * 客户端界面热更新。
 *
 * APK 里带一份基线前端；服务器发布 /client_ui/version.json + zip 后，
 * App 下载并解压到 filesDir/webui/<version>，通过 WebView 的
 * shouldInterceptRequest 以原 https://localhost 源提供，登录态和权限都不变。
 *
 * 只有前端 JS/CSS/HTML 热更新；原生代码变更仍需重装 APK。
 */
public final class UiUpdater {
    public static final String STATUS_UPDATED = "updated";
    public static final String STATUS_LATEST = "latest";
    public static final String STATUS_ERROR = "error";

    private static final String PREFS = "dragon_ui";
    private static final String KEY_VERSION = "active_version";
    private static final String KEY_BUILT = "active_built_at";
    private static final String WEBUI_DIR = "webui";
    private static final String BASELINE_ASSET = "public/version.json";
    // Capacitor 的本地服务路径。冷启动时 Bridge 构造阶段就会读它，
    // 提前指向热更新目录，首帧才不会再回落到 APK 内置的旧界面。
    private static final String CAP_PREFS = "CapWebViewSettings";
    private static final String CAP_SERVER_PATH = "serverBasePath";
    private static final Object LOCK = new Object();

    private UiUpdater() {}

    public interface Callback {
        void onResult(String status);
    }

    public static final class Version {
        public final String version;
        public final long builtAt;

        Version(String version, long builtAt) {
            this.version = version == null ? "" : version;
            this.builtAt = builtAt;
        }
    }

    /* ------------------------------------------------------------ 版本 */

    public static Version baseline(Context context) {
        try (InputStream in = context.getAssets().open(BASELINE_ASSET)) {
            return parseVersion(readText(in));
        } catch (Exception error) {
            return null;
        }
    }

    private static Version parseVersion(String text) throws Exception {
        JSONObject json = new JSONObject(text);
        String version = json.optString("version", "");
        long builtAt = json.optLong("builtAt", 0L);
        if (version.isEmpty() || builtAt <= 0) return null;
        return new Version(version, builtAt);
    }

    private static long activeBuiltAt(Context context) {
        return prefs(context).getLong(KEY_BUILT, 0L);
    }

    private static long currentBuiltAt(Context context) {
        long active = activeBuiltAt(context);
        Version base = baseline(context);
        return Math.max(active, base == null ? 0L : base.builtAt);
    }

    /** APK 升级后，内置基线比已下载版本新时，丢弃旧热更新。 */
    public static void prepare(Context context) {
        Version base = baseline(context);
        SharedPreferences prefs = prefs(context);
        long active = prefs.getLong(KEY_BUILT, 0L);
        String activeVersion = prefs.getString(KEY_VERSION, "");
        File dir = activeVersion.isEmpty() ? null : new File(webuiRoot(context), activeVersion);
        boolean missing = dir == null || !new File(dir, "index.html").isFile();
        boolean olderThanApk = base != null && active > 0 && active < base.builtAt;
        if (missing || olderThanApk) {
            prefs.edit().remove(KEY_VERSION).remove(KEY_BUILT).apply();
        }
        persistServerPath(context);
    }

    /** 把当前活动版本写给 Capacitor，下次冷启动直接加载热更新界面。 */
    public static void persistServerPath(Context context) {
        File dir = activeDir(context);
        context.getSharedPreferences(CAP_PREFS, Context.MODE_PRIVATE)
                .edit()
                .putString(CAP_SERVER_PATH, dir == null ? "" : dir.getAbsolutePath())
                .apply();
    }

    public static File activeDir(Context context) {
        SharedPreferences prefs = prefs(context);
        String version = prefs.getString(KEY_VERSION, "");
        if (version.isEmpty()) return null;
        File dir = new File(webuiRoot(context), version);
        return new File(dir, "index.html").isFile() ? dir : null;
    }

    public static String infoJson(Context context) {
        try {
            Version base = baseline(context);
            SharedPreferences prefs = prefs(context);
            JSONObject json = new JSONObject();
            json.put("activeVersion", prefs.getString(KEY_VERSION, ""));
            json.put("activeBuiltAt", prefs.getLong(KEY_BUILT, 0L));
            json.put("baselineVersion", base == null ? "" : base.version);
            json.put("baselineBuiltAt", base == null ? 0L : base.builtAt);
            return json.toString();
        } catch (Exception error) {
            return "{}";
        }
    }

    /* ------------------------------------------------------------ 检查与下载 */

    public static void check(Context context, String apiBase, Callback callback) {
        final Context appContext = context.getApplicationContext();
        new Thread(() -> {
            synchronized (LOCK) {
                String status;
                try {
                    status = doCheck(appContext, apiBase);
                } catch (Exception error) {
                    status = STATUS_ERROR;
                }
                callback.onResult(status);
            }
        }, "dragon-ui-updater").start();
    }

    /** 同步版本（供统一更新检查在后台线程调用）；返回 updated / latest / error。 */
    public static String checkSync(Context context, String apiBase) {
        final Context appContext = context.getApplicationContext();
        synchronized (LOCK) {
            try {
                return doCheck(appContext, apiBase);
            } catch (Exception error) {
                return STATUS_ERROR;
            }
        }
    }

    private static String doCheck(Context context, String apiBase) throws Exception {
        if (apiBase == null || apiBase.isEmpty()) return STATUS_ERROR;
        Version server = fetchVersion(apiBase);
        if (server == null) return STATUS_ERROR;
        if (server.builtAt <= currentBuiltAt(context)) return STATUS_LATEST;

        File dir = downloadAndInstall(context, apiBase, server);
        if (dir == null) return STATUS_ERROR;

        prefs(context)
                .edit()
                .putString(KEY_VERSION, server.version)
                .putLong(KEY_BUILT, server.builtAt)
                .apply();
        cleanupOld(context, server.version);
        persistServerPath(context);
        return STATUS_UPDATED;
    }

    private static Version fetchVersion(String apiBase) throws Exception {
        HttpURLConnection connection = openConnection(apiBase + "/client_ui/version.json");
        try {
            if (connection.getResponseCode() != 200) return null;
            try (InputStream in = connection.getInputStream()) {
                return parseVersion(readText(in));
            }
        } finally {
            connection.disconnect();
        }
    }

    private static File downloadAndInstall(Context context, String apiBase, Version server) throws Exception {
        File root = webuiRoot(context);
        if (!root.isDirectory() && !root.mkdirs()) return null;

        File zip = new File(context.getCacheDir(), "ui-" + server.version + ".zip");
        HttpURLConnection connection = openConnection(apiBase + "/client_ui/" + server.version + ".zip");
        try {
            if (connection.getResponseCode() != 200) return null;
            try (InputStream in = connection.getInputStream();
                 FileOutputStream out = new FileOutputStream(zip)) {
                copy(in, out);
            }
        } finally {
            connection.disconnect();
        }

        File temp = new File(root, server.version + ".tmp");
        File target = new File(root, server.version);
        try {
            deleteRecursive(temp);
            if (!temp.mkdirs()) return null;
            try (ZipInputStream zin = new ZipInputStream(
                    new BufferedInputStream(new FileInputStream(zip)))) {
                unzip(zin, temp);
            }
            if (!new File(temp, "index.html").isFile()
                    || !new File(temp, "assets").isDirectory()) {
                deleteRecursive(temp);
                return null;
            }
            deleteRecursive(target);
            if (!temp.renameTo(target)) {
                deleteRecursive(temp);
                return null;
            }
        } finally {
            //noinspection ResultOfMethodCallIgnored
            zip.delete();
        }
        return target;
    }

    private static void unzip(ZipInputStream zin, File dir) throws IOException {
        String base = dir.getCanonicalPath() + File.separator;
        byte[] buffer = new byte[64 * 1024];
        ZipEntry entry;
        while ((entry = zin.getNextEntry()) != null) {
            // Compress-Archive 在 Windows 上可能写入反斜杠分隔的条目名，统一成 /。
            String name = entry.getName().replace('\\', '/');
            if (name.startsWith("/")) name = name.substring(1);
            if (name.isEmpty()) continue;
            File out = new File(dir, name);
            String target = out.getCanonicalPath();
            if (!target.startsWith(base)) continue;
            if (entry.isDirectory()) {
                //noinspection ResultOfMethodCallIgnored
                out.mkdirs();
                continue;
            }
            File parent = out.getParentFile();
            if (parent != null && !parent.isDirectory() && !parent.mkdirs()) continue;
            try (FileOutputStream fos = new FileOutputStream(out)) {
                int read;
                while ((read = zin.read(buffer)) > 0) {
                    fos.write(buffer, 0, read);
                }
            }
        }
    }

    private static void cleanupOld(Context context, String keepVersion) {
        File root = webuiRoot(context);
        File[] children = root.listFiles();
        if (children == null) return;
        for (File child : children) {
            if (child.getName().equals(keepVersion)) continue;
            deleteRecursive(child);
        }
    }

    private static void deleteRecursive(File file) {
        if (file.isDirectory()) {
            File[] children = file.listFiles();
            if (children != null) {
                for (File child : children) deleteRecursive(child);
            }
        }
        //noinspection ResultOfMethodCallIgnored
        file.delete();
    }

    private static File webuiRoot(Context context) {
        return new File(context.getFilesDir(), WEBUI_DIR);
    }

    private static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    /* ------------------------------------------------------------ 资源服务 */

    /** 为活动版本提供 https://localhost 下的前端资源；没有活动版本时返回 null，回落到 APK 基线。 */
    public static WebResourceResponse openAsset(Context context, Uri uri) {
        File dir = activeDir(context);
        if (dir == null) return null;
        String path = uri.getPath();
        if (path == null || path.isEmpty() || "/".equals(path)) path = "/index.html";
        if (!path.startsWith("/")) path = "/" + path;
        if (path.contains("..")) return null;

        File file = new File(dir, path.substring(1));
        try {
            String base = dir.getCanonicalPath();
            String target = file.getCanonicalPath();
            if (!target.startsWith(base + File.separator) || !file.isFile()) return null;
            String mime = mimeOf(path);
            String encoding = isTextMime(mime) ? "utf-8" : null;
            WebResourceResponse response = new WebResourceResponse(
                    mime, encoding, new FileInputStream(file));
            Map<String, String> headers = new HashMap<>();
            headers.put("Cache-Control",
                    path.endsWith("index.html") ? "no-cache" : "public, max-age=3600");
            response.setResponseHeaders(headers);
            return response;
        } catch (IOException error) {
            return null;
        }
    }

    private static boolean isTextMime(String mime) {
        return mime.startsWith("text/")
                || mime.contains("javascript")
                || mime.contains("json")
                || mime.contains("svg");
    }

    private static String mimeOf(String path) {
        String lower = path.toLowerCase();
        if (lower.endsWith(".html")) return "text/html";
        if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "application/javascript";
        if (lower.endsWith(".css")) return "text/css";
        if (lower.endsWith(".json")) return "application/json";
        if (lower.endsWith(".svg")) return "image/svg+xml";
        if (lower.endsWith(".png")) return "image/png";
        if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
        if (lower.endsWith(".webp")) return "image/webp";
        if (lower.endsWith(".ico")) return "image/x-icon";
        if (lower.endsWith(".woff2")) return "font/woff2";
        if (lower.endsWith(".woff")) return "font/woff";
        if (lower.endsWith(".ttf")) return "font/ttf";
        if (lower.endsWith(".map")) return "application/json";
        return "application/octet-stream";
    }

    /* ------------------------------------------------------------ 网络/工具 */

    private static HttpURLConnection openConnection(String url) throws IOException {
        URLConnection connection = new URL(url).openConnection();
        connection.setConnectTimeout(5000);
        connection.setReadTimeout(15000);
        if (connection instanceof HttpsURLConnection) {
            HttpsURLConnection https = (HttpsURLConnection) connection;
            // 客户端整体策略是自签名/证书不匹配也放行（见 MainActivity）。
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

    private static String readText(InputStream in) throws IOException {
        try (ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            copy(in, out);
            return new String(out.toByteArray(), StandardCharsets.UTF_8);
        }
    }

    private static void copy(InputStream in, java.io.OutputStream out) throws IOException {
        byte[] buffer = new byte[64 * 1024];
        int read;
        while ((read = in.read(buffer)) > 0) {
            out.write(buffer, 0, read);
        }
    }
}
