package top.dragon101788.files;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.security.SecureRandom;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

import fi.iki.elonen.NanoHTTPD;

/**
 * 只监听 127.0.0.1 的本地文件服务，供 WebView 里的前端访问手机共享存储。
 *
 * 所有请求必须带 /t/&lt;随机 token&gt; 前缀；没有 token 的进程无法读取任何文件。
 * 媒体与缩略图走 HTTP（支持 Range），避免大文件经 JS 桥转 base64。
 */
public class LocalFsServer extends NanoHTTPD {
    private static final String MIME_JSON = "application/json; charset=utf-8";
    private static final String MIME_TEXT = "text/plain; charset=utf-8";

    private final Context context;
    private final String token;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    public LocalFsServer(Context context) throws IOException {
        super("127.0.0.1", 0);
        this.context = context.getApplicationContext();
        this.token = newToken();
    }

    public String baseUrl() {
        return "http://127.0.0.1:" + getListeningPort() + "/t/" + token;
    }

    private static String newToken() {
        SecureRandom random = new SecureRandom();
        byte[] bytes = new byte[24];
        random.nextBytes(bytes);
        StringBuilder builder = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) builder.append(String.format("%02x", b));
        return builder.toString();
    }

    @Override
    public Response serve(IHTTPSession session) {
        Response response = handleRequest(session);
        // 写操作使用短连接，避免 NanoHTTPD 在 keep-alive 连接上处理 PUT 请求体时偶发无效响应。
        if (!Method.GET.equals(session.getMethod()) && !Method.HEAD.equals(session.getMethod())) {
            response.addHeader("Connection", "close");
        }
        return response;
    }

    /** 本地 JSON 很小，关闭 gzip，避免 chunked 响应在 WebView 里偶发解析失败。 */
    @Override
    protected boolean useGzipWhenAccepted(Response response) {
        return false;
    }

    private Response handleRequest(IHTTPSession session) {
        try {
            if (Method.OPTIONS.equals(session.getMethod())) {
                return cors(newFixedLengthResponse(Response.Status.NO_CONTENT, MIME_TEXT, ""));
            }

            String uri = session.getUri();
            String prefix = "/t/" + token;
            if (uri == null || !(uri.equals(prefix) || uri.startsWith(prefix + "/"))) {
                return cors(text(Response.Status.FORBIDDEN, "无效的访问令牌"));
            }
            String route = uri.length() > prefix.length() ? uri.substring(prefix.length()) : "/";
            Map<String, String> params = session.getParms();

            if ("/roots".equals(route)) {
                return cors(json(LocalFs.rootsJson(context)));
            }
            if ("/list".equals(route)) {
                File dir = requireDir(params.get("path"));
                return cors(json(LocalFs.listJson(context, dir)));
            }
            if ("/stat".equals(route)) {
                File file = requireExists(params.get("path"));
                return cors(json(LocalFs.statJson(context, file)));
            }
            if ("/search".equals(route)) {
                File dir = requireDir(params.get("path"));
                JSONArray items = LocalFs.searchJson(context, dir, params.get("q"));
                JSONObject result = new JSONObject();
                result.put("entries", items);
                return cors(json(result));
            }
            if ("/thumb".equals(route)) {
                return serveThumb(params);
            }
            if ("/stream".equals(route)) {
                return serveStream(session, params);
            }
            if (route.startsWith("/raw/")) {
                // /raw/<绝对路径>：去掉 /raw 前缀后补回开头的 /。
                String nativePath = "/" + uri.substring((prefix + "/raw/").length());
                return serveRaw(session, nativePath);
            }
            if ("/mkdir".equals(route)) {
                JSONObject body = readJson(session);
                File dir = LocalFs.resolve(context, body.getString("path"));
                LocalFs.mkdir(dir);
                return cors(json(new JSONObject().put("ok", true)));
            }
            if ("/delete".equals(route)) {
                JSONObject body = readJson(session);
                File file = LocalFs.resolve(context, body.getString("path"));
                if (!file.exists()) throw new IOException("文件不存在");
                if (LocalFs.isVolumeRoot(context, file)) throw new IOException("不能删除存储根目录");
                LocalFs.delete(file);
                return cors(json(new JSONObject().put("ok", true)));
            }
            if ("/move".equals(route)) {
                JSONObject body = readJson(session);
                File source = LocalFs.resolve(context, body.getString("path"));
                File target = LocalFs.resolve(context, body.getString("target"));
                if (!source.exists()) throw new IOException("文件不存在");
                if (LocalFs.isVolumeRoot(context, source)) throw new IOException("不能移动存储根目录");
                LocalFs.move(source, target);
                return cors(json(new JSONObject().put("ok", true)));
            }
            if ("/replace".equals(route)) {
                JSONObject body = readJson(session);
                File source = LocalFs.resolve(context, body.getString("path"));
                File target = LocalFs.resolve(context, body.getString("target"));
                if (!source.exists()) throw new IOException("源文件不存在");
                if (LocalFs.isVolumeRoot(context, source)) throw new IOException("不能替换存储根目录");
                LocalFs.replace(source, target);
                return cors(json(new JSONObject().put("ok", true)));
            }
            if ("/copy".equals(route)) {
                JSONObject body = readJson(session);
                File source = LocalFs.resolve(context, body.getString("path"));
                File target = LocalFs.resolve(context, body.getString("target"));
                if (!source.exists()) throw new IOException("文件不存在");
                LocalFs.copy(source, target);
                return cors(json(new JSONObject().put("ok", true)));
            }
            if ("/open".equals(route)) {
                JSONObject body = readJson(session);
                final File file = LocalFs.resolve(context, body.getString("path"));
                if (!file.isFile()) throw new IOException("不是文件");
                mainHandler.post(() -> {
                    try {
                        LocalFs.open(context, file);
                    } catch (IOException ignored) {
                        // 没有可用的查看器时静默失败，前端仍可提示
                    }
                });
                return cors(json(new JSONObject().put("ok", true)));
            }
            if ("/upload".equals(route)) {
                File target = LocalFs.resolve(context, params.get("path"));
                long offset = parseLong(params.get("offset"), 0);
                Map<String, String> files = new HashMap<>();
                session.parseBody(files);
                String tempPath = files.get("content");
                if (tempPath == null) throw new IOException("上传内容为空");
                File temp = new File(tempPath);
                try (InputStream in = new FileInputStream(temp)) {
                    LocalFs.writeChunk(target, offset, in, temp.length());
                } finally {
                    //noinspection ResultOfMethodCallIgnored
                    temp.delete();
                }
                return cors(json(new JSONObject().put("ok", true)));
            }

            return cors(text(Response.Status.NOT_FOUND, "接口不存在"));
        } catch (Exception error) {
            String message = error.getMessage();
            if (message == null || message.isEmpty()) message = error.getClass().getSimpleName();
            return cors(text(Response.Status.BAD_REQUEST, message));
        }
    }

    /**
     * 云盘媒体代理：ExoPlayer 和通知封面都从 127.0.0.1 读取，
     * 由 App 自己的 trust-all 网络栈转发远端 HTTPS，并保留 Range。
     */
    private Response serveStream(IHTTPSession session, Map<String, String> params) throws Exception {
        String target = params.get("url");
        if (target == null || target.isEmpty()) throw new IOException("缺少 url");
        HttpURLConnection connection = Network.open(target);
        try {
            String range = session.getHeaders().get("range");
            if (range != null && !range.isEmpty()) {
                connection.setRequestProperty("Range", range);
            }
            connection.setRequestProperty("Accept", "*/*");
            int status = connection.getResponseCode();
            if (status >= 400) {
                throw new IOException("远端返回 HTTP " + status);
            }
            String mime = connection.getContentType();
            if (mime == null || mime.isEmpty()) mime = "application/octet-stream";
            long length = connection.getContentLengthLong();
            String contentRange = connection.getHeaderField("Content-Range");
            boolean partial = status == 206;

            if (Method.HEAD.equals(session.getMethod())) {
                Response head = newFixedLengthResponse(
                        partial ? Response.Status.PARTIAL_CONTENT : Response.Status.OK, mime, "");
                if (length >= 0) head.addHeader("Content-Length", String.valueOf(length));
                head.addHeader("Accept-Ranges", "bytes");
                if (contentRange != null) head.addHeader("Content-Range", contentRange);
                connection.disconnect();
                return cors(head);
            }

            InputStream in = connection.getInputStream();
            Response response = length >= 0
                    ? newFixedLengthResponse(
                            partial ? Response.Status.PARTIAL_CONTENT : Response.Status.OK,
                            mime,
                            in,
                            length)
                    : newChunkedResponse(
                            partial ? Response.Status.PARTIAL_CONTENT : Response.Status.OK,
                            mime,
                            in);
            response.addHeader("Accept-Ranges", "bytes");
            if (contentRange != null) response.addHeader("Content-Range", contentRange);
            response.addHeader("Cache-Control", "no-store");
            return cors(response);
        } catch (Exception error) {
            connection.disconnect();
            throw error;
        }
    }

    private Response serveThumb(Map<String, String> params) throws Exception {
        File file = requireExists(params.get("path"));
        int size = (int) parseLong(params.get("size"), 256);
        // SVG 无法用 BitmapFactory 解码，直接返回原图交给浏览器渲染。
        if (file.isFile()
                && "image/svg+xml".equals(LocalFs.mimeOf(file.getName()))
                && file.length() <= 4 * 1024 * 1024) {
            byte[] svg = LocalFs.readAll(file);
            Response response = newFixedLengthResponse(
                    Response.Status.OK,
                    "image/svg+xml",
                    new java.io.ByteArrayInputStream(svg),
                    svg.length);
            response.addHeader("Cache-Control", "public, max-age=86400");
            return cors(response);
        }
        File thumb = LocalFs.thumbnail(context, file, size);
        byte[] bytes = LocalFs.readAll(thumb);
        Response response = newFixedLengthResponse(
                Response.Status.OK, "image/jpeg", new java.io.ByteArrayInputStream(bytes), bytes.length);
        response.addHeader("Cache-Control", "public, max-age=86400");
        return cors(response);
    }

    private Response serveRaw(IHTTPSession session, String nativePath) throws Exception {
        File file = LocalFs.resolve(context, nativePath);
        if (!file.isFile()) {
            return cors(text(Response.Status.NOT_FOUND, "文件不存在"));
        }
        String mime = LocalFs.mimeOf(file.getName());
        long total = file.length();

        if (Method.HEAD.equals(session.getMethod())) {
            Response response = newFixedLengthResponse(Response.Status.OK, mime, "");
            response.addHeader("Accept-Ranges", "bytes");
            response.addHeader("X-Dragon-Size", String.valueOf(total));
            return cors(response);
        }

        long start = 0;
        long end = total - 1;
        String range = session.getHeaders().get("range");
        boolean partial = false;
        if (range != null && range.toLowerCase(Locale.ROOT).startsWith("bytes=")) {
            String value = range.substring(6).trim();
            int comma = value.indexOf(',');
            if (comma >= 0) value = value.substring(0, comma);
            String[] parts = value.split("-", -1);
            try {
                if (!parts[0].isEmpty()) {
                    start = Long.parseLong(parts[0]);
                    if (parts.length > 1 && !parts[1].isEmpty()) end = Long.parseLong(parts[1]);
                } else if (parts.length > 1 && !parts[1].isEmpty()) {
                    // bytes=-N：最后 N 字节
                    long suffix = Long.parseLong(parts[1]);
                    start = Math.max(0, total - suffix);
                }
                partial = true;
            } catch (NumberFormatException error) {
                start = 0;
                end = total - 1;
                partial = false;
            }
        }
        if (end >= total) end = total - 1;
        if (start < 0) start = 0;
        if (start > end || total == 0) {
            Response response = newFixedLengthResponse(Response.Status.RANGE_NOT_SATISFIABLE, mime, "");
            response.addHeader("Content-Range", "bytes */" + total);
            return cors(response);
        }

        long length = end - start + 1;
        FileInputStream in = new FileInputStream(file);
        skipFully(in, start);
        Response response = newFixedLengthResponse(
                partial ? Response.Status.PARTIAL_CONTENT : Response.Status.OK, mime, in, length);
        response.addHeader("Accept-Ranges", "bytes");
        response.addHeader("Cache-Control", "no-store");
        if (partial) {
            response.addHeader("Content-Range", "bytes " + start + "-" + end + "/" + total);
        }
        return cors(response);
    }

    private static void skipFully(InputStream in, long bytes) throws IOException {
        long remaining = bytes;
        while (remaining > 0) {
            long skipped = in.skip(remaining);
            if (skipped <= 0) {
                if (in.read() < 0) return;
                remaining -= 1;
            } else {
                remaining -= skipped;
            }
        }
    }

    private File requireExists(String path) throws IOException {
        File file = LocalFs.resolve(context, path);
        if (!file.exists()) throw new IOException("文件不存在");
        return file;
    }

    private File requireDir(String path) throws IOException {
        File file = requireExists(path);
        if (!file.isDirectory()) throw new IOException("不是文件夹");
        return file;
    }

    private static JSONObject readJson(IHTTPSession session) throws Exception {
        Map<String, String> body = new HashMap<>();
        session.parseBody(body);
        String raw = body.get("postData");
        if (raw == null || raw.trim().isEmpty()) throw new IOException("请求内容为空");
        return new JSONObject(raw);
    }

    private static long parseLong(String value, long fallback) {
        if (value == null) return fallback;
        try {
            return Long.parseLong(value);
        } catch (NumberFormatException error) {
            return fallback;
        }
    }

    private static Response json(JSONObject object) {
        return newFixedLengthResponse(Response.Status.OK, MIME_JSON, object.toString());
    }

    private static Response text(Response.Status status, String message) {
        return newFixedLengthResponse(status, MIME_TEXT, message);
    }

    private static Response cors(Response response) {
        response.addHeader("Access-Control-Allow-Origin", "*");
        response.addHeader("Access-Control-Allow-Methods", "GET, PUT, POST, HEAD, OPTIONS");
        response.addHeader("Access-Control-Allow-Headers", "Content-Type, Range, Content-Range");
        response.addHeader("Access-Control-Expose-Headers", "Content-Range, Content-Length, Accept-Ranges");
        response.addHeader("Access-Control-Max-Age", "86400");
        return response;
    }
}
