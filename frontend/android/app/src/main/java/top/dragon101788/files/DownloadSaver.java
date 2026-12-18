package top.dragon101788.files;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.util.Log;
import android.webkit.MimeTypeMap;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * 把文件保存到手机系统 Download 目录。
 *
 * <p>Android 10+ 走 MediaStore，写公共下载目录不需要存储权限；
 * 更老的系统直接写公共目录，不可写时退回应用专属下载目录。
 * 支持两种来源：云盘直链（原生 HttpURLConnection 流式下载）和
 * 前端经隧道取到的分块数据（begin/append/finish，避免整文件常驻内存）。
 */
final class DownloadSaver {
    private static final String TAG = "DragonDownload";
    private static final String DEFAULT_MIME = "application/octet-stream";
    private static final Map<String, Session> SESSIONS = new ConcurrentHashMap<>();

    interface Callback {
        void onProgress(int percent);

        /** location 形如 Download/xxx，供界面提示。 */
        void onSuccess(String location);

        void onError(String message);
    }

    private static final class Session {
        final OutputTarget target;

        Session(OutputTarget target) {
            this.target = target;
        }
    }

    private DownloadSaver() {}

    static void startUrl(
            Context rawContext,
            String url,
            String rawName,
            String rawMime,
            Callback callback) {
        final Context context = rawContext.getApplicationContext();
        final String fileName = safeName(rawName);
        final String mime = resolveMime(fileName, rawMime);
        new Thread(() -> {
            OutputTarget target = null;
            try {
                target = openTarget(context, fileName, mime);
                downloadUrl(url, target.output, callback);
                String savedAs = target.finish();
                callback.onSuccess("Download/" + savedAs);
            } catch (Exception error) {
                Log.w(TAG, "url download failed", error);
                if (target != null) target.abort();
                callback.onError(shortMessage(error));
            }
        }, "dragon-download").start();
    }

    static void beginBlob(
            Context rawContext, String requestId, String rawName, String rawMime)
            throws IOException {
        final Context context = rawContext.getApplicationContext();
        final String fileName = safeName(rawName);
        final String mime = resolveMime(fileName, rawMime);
        OutputTarget target = openTarget(context, fileName, mime);
        Session previous = SESSIONS.put(requestId, new Session(target));
        if (previous != null) previous.target.abort();
    }

    static void appendBlob(String requestId, String base64) throws IOException {
        Session session = SESSIONS.get(requestId);
        if (session == null) throw new IOException("下载会话已失效");
        byte[] bytes = Base64.decode(base64 == null ? "" : base64, Base64.DEFAULT);
        session.target.output.write(bytes);
    }

    static void finishBlob(String requestId) throws IOException {
        Session session = SESSIONS.remove(requestId);
        if (session == null) throw new IOException("下载会话已失效");
        try {
            session.target.finish();
        } catch (Exception error) {
            session.target.abort();
            if (error instanceof IOException) throw (IOException) error;
            throw new IOException(shortMessage(error), error);
        }
    }

    static void cancelBlob(String requestId) {
        Session session = SESSIONS.remove(requestId);
        if (session != null) session.target.abort();
    }

    /** 一个正在写入的下载目标：MediaStore 的 uri 或旧系统上的普通文件。 */
    private static final class OutputTarget {
        final Context context;
        final Uri uri;
        final File file;
        final String displayName;
        final OutputStream output;

        OutputTarget(Context context, Uri uri, File file, String displayName, OutputStream output) {
            this.context = context;
            this.uri = uri;
            this.file = file;
            this.displayName = displayName;
            this.output = output;
        }

        /** 刷盘并结束写入，返回最终保存的文件名。 */
        String finish() throws IOException {
            output.flush();
            output.close();
            if (uri != null) {
                ContentValues done = new ContentValues();
                done.put(MediaStore.MediaColumns.IS_PENDING, 0);
                int updated = context.getContentResolver().update(uri, done, null, null);
                if (updated <= 0) throw new IOException("保存下载文件失败");
                return actualDisplayName(context, uri, displayName);
            }
            if (file != null) {
                try {
                    context.sendBroadcast(new Intent(
                            Intent.ACTION_MEDIA_SCANNER_SCAN_FILE, Uri.fromFile(file)));
                } catch (Exception ignored) {
                    // 扫描失败只影响相册/文件管理器索引，不影响文件本身
                }
                return file.getName();
            }
            return displayName;
        }

        void abort() {
            try {
                output.close();
            } catch (Exception ignored) {
                // 已关闭时忽略
            }
            if (uri != null) {
                try {
                    context.getContentResolver().delete(uri, null, null);
                } catch (Exception ignored) {
                    // 清理失败不影响错误提示
                }
            } else if (file != null) {
                //noinspection ResultOfMethodCallIgnored
                try {
                    file.delete();
                } catch (Exception ignored) {
                    // 清理失败不影响错误提示
                }
            }
        }
    }

    private static String actualDisplayName(Context context, Uri uri, String fallback) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return fallback;
        try (Cursor cursor = context.getContentResolver().query(
                uri, new String[]{MediaStore.MediaColumns.DISPLAY_NAME}, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                String name = cursor.getString(0);
                if (name != null && !name.isEmpty()) return name;
            }
        } catch (Exception ignored) {
            // 查询不到时用请求的文件名
        }
        return fallback;
    }

    private static OutputTarget openTarget(Context context, String name, String mime)
            throws IOException {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ContentResolver resolver = context.getContentResolver();
            ContentValues values = new ContentValues();
            values.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
            values.put(MediaStore.MediaColumns.MIME_TYPE, mime);
            values.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
            values.put(MediaStore.MediaColumns.IS_PENDING, 1);
            Uri uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            if (uri == null) throw new IOException("无法创建下载文件");
            OutputStream output = resolver.openOutputStream(uri);
            if (output == null) {
                resolver.delete(uri, null, null);
                throw new IOException("无法写入下载文件");
            }
            return new OutputTarget(context, uri, null, name, output);
        }
        File dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
        if (!dir.isDirectory() && !dir.mkdirs()) dir = null;
        if (dir == null || !dir.canWrite()) {
            dir = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
        }
        if (dir == null) dir = context.getDir("downloads", Context.MODE_PRIVATE);
        File target = uniqueFile(dir, name);
        OutputStream output = new FileOutputStream(target);
        return new OutputTarget(context, null, target, target.getName(), output);
    }

    private static void downloadUrl(String url, OutputStream output, Callback callback)
            throws IOException {
        HttpURLConnection connection = Network.open(url);
        connection.setConnectTimeout(15000);
        connection.setReadTimeout(60000);
        try {
            int status = connection.getResponseCode();
            if (status != HttpURLConnection.HTTP_OK
                    && status != HttpURLConnection.HTTP_PARTIAL) {
                throw new IOException("下载失败，HTTP " + status);
            }
            long total = connection.getContentLengthLong();
            byte[] buffer = new byte[64 * 1024];
            long received = 0;
            int lastPercent = -1;
            try (InputStream input = new BufferedInputStream(connection.getInputStream())) {
                int read;
                while ((read = input.read(buffer)) > 0) {
                    output.write(buffer, 0, read);
                    received += read;
                    if (total > 0) {
                        int percent = (int) Math.min(100, received * 100 / total);
                        if (percent != lastPercent) {
                            lastPercent = percent;
                            callback.onProgress(percent);
                        }
                    }
                }
            }
            output.flush();
        } finally {
            connection.disconnect();
        }
    }

    private static String resolveMime(String fileName, String rawMime) {
        if (rawMime != null && !rawMime.trim().isEmpty() && !DEFAULT_MIME.equals(rawMime)) {
            return rawMime.trim();
        }
        int dot = fileName.lastIndexOf('.');
        if (dot >= 0 && dot < fileName.length() - 1) {
            String ext = fileName.substring(dot + 1).toLowerCase(Locale.ROOT);
            String guessed = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
            if (guessed != null && !guessed.isEmpty()) return guessed;
        }
        return DEFAULT_MIME;
    }

    private static String safeName(String raw) {
        String name = raw == null ? "" : raw;
        int slash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
        if (slash >= 0) name = name.substring(slash + 1);
        name = name.replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_").trim();
        if (name.isEmpty() || ".".equals(name) || "..".equals(name)) name = "download";
        return name;
    }

    private static File uniqueFile(File dir, String name) {
        File target = new File(dir, name);
        if (!target.exists()) return target;
        int dot = name.lastIndexOf('.');
        String base = dot > 0 ? name.substring(0, dot) : name;
        String ext = dot > 0 ? name.substring(dot) : "";
        for (int index = 1; index < 1000; index += 1) {
            File candidate = new File(dir, base + " (" + index + ")" + ext);
            if (!candidate.exists()) return candidate;
        }
        return new File(dir, base + "-" + System.currentTimeMillis() + ext);
    }

    private static String shortMessage(Exception error) {
        String message = error.getMessage();
        return message == null || message.isEmpty() ? "下载失败" : message;
    }
}
