package top.dragon101788.files;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Log;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.util.Locale;

/**
 * 把云盘里的 APK 下载到手机 Download 目录，边下边回调进度。
 *
 * <p>Android 10+ 走 MediaStore，写公共下载目录不需要存储权限；
 * 更老的系统直接写公共目录，不可写时退回应用专属下载目录。
 * 下载完成后由调用方负责唤起系统安装器。
 */
final class ApkDownloader {
    private static final String TAG = "DragonApk";

    interface Callback {
        void onProgress(int percent);

        /** uri 与 file 二选一：MediaStore 给 uri，普通文件给 file。 */
        void onSuccess(Uri uri, File file);

        void onError(String message);
    }

    private ApkDownloader() {}

    static void start(Context rawContext, String url, String rawName, Callback callback) {
        final Context context = rawContext.getApplicationContext();
        final String fileName = safeName(rawName);
        new Thread(() -> {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    downloadToMediaStore(context, url, fileName, callback);
                } else {
                    downloadToFile(context, url, fileName, callback);
                }
            } catch (Exception error) {
                Log.w(TAG, "download failed", error);
                callback.onError(shortMessage(error));
            }
        }, "dragon-apk-download").start();
    }

    private static void downloadToMediaStore(
            Context context, String url, String name, Callback callback) throws IOException {
        ContentResolver resolver = context.getContentResolver();
        ContentValues values = new ContentValues();
        values.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
        values.put(
                MediaStore.MediaColumns.MIME_TYPE,
                "application/vnd.android.package-archive");
        values.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
        values.put(MediaStore.MediaColumns.IS_PENDING, 1);
        Uri uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
        if (uri == null) throw new IOException("无法创建下载文件");
        try {
            try (OutputStream output = resolver.openOutputStream(uri)) {
                if (output == null) throw new IOException("无法写入下载文件");
                stream(url, output, callback);
            }
            if (!looksLikeApk(resolver.openInputStream(uri))) {
                throw new IOException("下载内容不是有效的 APK");
            }
            ContentValues done = new ContentValues();
            done.put(MediaStore.MediaColumns.IS_PENDING, 0);
            resolver.update(uri, done, null, null);
            callback.onSuccess(uri, null);
        } catch (Exception error) {
            try {
                resolver.delete(uri, null, null);
            } catch (Exception ignored) {
                // 清理失败不影响错误提示
            }
            if (error instanceof IOException) throw (IOException) error;
            throw new IOException(shortMessage(error), error);
        }
    }

    private static void downloadToFile(
            Context context, String url, String name, Callback callback) throws IOException {
        File dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
        if (!dir.isDirectory() && !dir.mkdirs()) dir = null;
        if (dir == null || !dir.canWrite()) {
            dir = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
        }
        if (dir == null) dir = context.getDir("downloads", Context.MODE_PRIVATE);
        File target = uniqueFile(dir, name);
        try (OutputStream output = new FileOutputStream(target)) {
            stream(url, output, callback);
        } catch (Exception error) {
            //noinspection ResultOfMethodCallIgnored
            target.delete();
            if (error instanceof IOException) throw (IOException) error;
            throw new IOException(shortMessage(error), error);
        }
        if (!looksLikeApk(new FileInputStream(target))) {
            //noinspection ResultOfMethodCallIgnored
            target.delete();
            throw new IOException("下载内容不是有效的 APK");
        }
        callback.onSuccess(null, target);
    }

    private static void stream(String url, OutputStream output, Callback callback)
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

    private static boolean looksLikeApk(InputStream input) {
        if (input == null) return false;
        try (InputStream stream = input) {
            int first = stream.read();
            int second = stream.read();
            // APK 是 zip 包，开头必须是 "PK"。
            return first == 'P' && second == 'K';
        } catch (IOException error) {
            return false;
        }
    }

    private static String safeName(String raw) {
        String name = raw == null ? "" : raw;
        int slash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
        if (slash >= 0) name = name.substring(slash + 1);
        name = name.replaceAll("[\\\\/:*?\"<>|]", "_").trim();
        if (name.isEmpty()) name = "download.apk";
        if (!name.toLowerCase(Locale.ROOT).endsWith(".apk")) name += ".apk";
        return name;
    }

    private static File uniqueFile(File dir, String name) {
        File target = new File(dir, name);
        if (!target.exists()) return target;
        String base = name.substring(0, name.length() - 4);
        for (int index = 1; index < 1000; index += 1) {
            File candidate = new File(dir, base + " (" + index + ").apk");
            if (!candidate.exists()) return candidate;
        }
        return new File(dir, base + "-" + System.currentTimeMillis() + ".apk");
    }

    private static String shortMessage(Exception error) {
        String message = error.getMessage();
        return message == null || message.isEmpty() ? "下载失败" : message;
    }
}
