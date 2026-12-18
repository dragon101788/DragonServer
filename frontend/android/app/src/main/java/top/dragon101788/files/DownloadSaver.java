package top.dragon101788.files;

import android.content.ClipData;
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
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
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
    private static final Map<String, ResumableSession> RESUMABLE_SESSIONS =
            new ConcurrentHashMap<>();
    private static final Map<String, HttpURLConnection> URL_CONNECTIONS =
            new ConcurrentHashMap<>();
    /** 最近保存完成的文件，供完成通知点击后直接打开文件或所在目录。 */
    private static final Map<String, SavedFile> SAVED = new ConcurrentHashMap<>();

    /** 已保存到 Download 的文件信息（MediaStore uri 或旧系统上的普通文件）。 */
    static final class SavedFile {
        final Uri uri;
        final File file;
        final String name;
        final String mime;

        SavedFile(Uri uri, File file, String name, String mime) {
            this.uri = uri;
            this.file = file;
            this.name = name;
            this.mime = mime;
        }

        Uri contentUri(Context context) throws IOException {
            if (uri != null) return uri;
            if (file == null) return null;
            return androidx.core.content.FileProvider.getUriForFile(
                    context, context.getPackageName() + ".fileprovider", file);
        }

        /** 系统查看器打开该文件的 Intent；无法生成时返回 null。 */
        Intent viewIntent(Context context) {
            try {
                Uri target = contentUri(context);
                if (target == null) return null;
                Intent intent = new Intent(Intent.ACTION_VIEW);
                intent.setDataAndType(target, mime);
                intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION
                        | Intent.FLAG_ACTIVITY_NEW_TASK);
                // Android 11+ 通过 PendingIntent 授予 URI 权限时还需要 ClipData 携带同一个 URI。
                intent.setClipData(ClipData.newRawUri("", target));
                return intent;
            } catch (Exception ignored) {
                return null;
            }
        }

        /** 文件所在目录对应的应用内虚拟路径（本机存储视图可直接打开）。 */
        String folderVirtualPath() {
            if (uri != null) return "/_device/Download";
            if (file != null) {
                try {
                    File primary = Environment.getExternalStorageDirectory();
                    String root = primary.getCanonicalPath();
                    File parentFile = file.getParentFile();
                    String parent = parentFile == null ? "" : parentFile.getCanonicalPath();
                    if (parent.equals(root)) return "/_device";
                    if (parent.startsWith(root + File.separator)) {
                        return "/_device/" + parent.substring(root.length() + 1)
                                .replace(File.separatorChar, '/');
                    }
                } catch (Exception ignored) {
                    // 取不到真实目录时回退到公共 Download
                }
            }
            return "/_device/Download";
        }
    }

    static SavedFile savedFile(String requestId) {
        return requestId == null ? null : SAVED.get(requestId);
    }

    private static void rememberSaved(String requestId, SavedFile saved) {
        if (requestId == null || saved == null) return;
        if (SAVED.size() > 80) {
            java.util.Iterator<String> iterator = SAVED.keySet().iterator();
            if (iterator.hasNext()) {
                iterator.next();
                iterator.remove();
            }
        }
        SAVED.put(requestId, saved);
    }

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

    /** 断点续传下载：先写入应用缓存目录的临时分片文件，完成后再转存到 Download。 */
    private static final class ResumableSession {
        final Context context;
        final File partFile;
        final File metaFile;
        final String fileName;
        final String mime;
        final OutputStream output;

        ResumableSession(
                Context context,
                File partFile,
                File metaFile,
                String fileName,
                String mime,
                OutputStream output) {
            this.context = context;
            this.partFile = partFile;
            this.metaFile = metaFile;
            this.fileName = fileName;
            this.mime = mime;
            this.output = output;
        }
    }

    private DownloadSaver() {}

    static void startUrl(
            Context rawContext,
            String requestId,
            String url,
            String rawName,
            String rawMime,
            Callback callback) {
        final Context context = rawContext.getApplicationContext();
        final String fileName = safeName(rawName);
        final String mime = resolveMime(fileName, rawMime);
        SAVED.remove(requestId);
        new Thread(() -> {
            OutputTarget target = null;
            try {
                target = openTarget(context, fileName, mime);
                downloadUrl(requestId, url, target.output, callback);
                SavedFile saved = target.finish();
                rememberSaved(requestId, saved);
                callback.onSuccess("Download/" + saved.name);
            } catch (Exception error) {
                Log.w(TAG, "url download failed", error);
                if (target != null) target.abort();
                callback.onError(shortMessage(error));
            } finally {
                URL_CONNECTIONS.remove(requestId);
            }
        }, "dragon-download").start();
    }

    static void cancelUrl(String requestId) {
        HttpURLConnection connection = URL_CONNECTIONS.remove(requestId);
        if (connection != null) {
            try {
                connection.disconnect();
            } catch (Exception ignored) {
                // 忽略
            }
        }
    }

    static void beginBlob(
            Context rawContext, String requestId, String rawName, String rawMime)
            throws IOException {
        final Context context = rawContext.getApplicationContext();
        final String fileName = safeName(rawName);
        final String mime = resolveMime(fileName, rawMime);
        SAVED.remove(requestId);
        OutputTarget target = openTarget(context, fileName, mime);
        Session previous = SESSIONS.put(requestId, new Session(target));
        if (previous != null) previous.target.abort();
    }

    private static String partKey(String requestId) {
        return String.valueOf(requestId).replaceAll("[^A-Za-z0-9._-]", "_");
    }

    private static File partDir(Context context) throws IOException {
        File dir = new File(context.getCacheDir(), "download-parts");
        if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("无法创建下载缓存目录");
        return dir;
    }

    private static String readMeta(File metaFile) {
        if (!metaFile.isFile()) return "";
        try (InputStream in = new FileInputStream(metaFile)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[1024];
            int read;
            while ((read = in.read(buffer)) > 0) out.write(buffer, 0, read);
            return out.toString("UTF-8");
        } catch (Exception ignored) {
            return "";
        }
    }

    /** 开始/恢复前端分块下载，返回已写入的字节数（0 表示从头开始）。 */
    static long beginBlobResumable(
            Context rawContext, String requestId, String rawName, String rawMime)
            throws IOException {
        final Context context = rawContext.getApplicationContext();
        final String fileName = safeName(rawName);
        final String mime = resolveMime(fileName, rawMime);
        final String key = partKey(requestId);
        final File dir = partDir(context);
        final File partFile = new File(dir, key + ".part");
        final File metaFile = new File(dir, key + ".meta");
        final String wantedMeta = fileName + "\n" + mime;
        SAVED.remove(requestId);
        ResumableSession previous = RESUMABLE_SESSIONS.remove(requestId);
        if (previous != null) {
            try {
                previous.output.close();
            } catch (Exception ignored) {
                // 忽略旧输出流关闭失败
            }
        }
        if (partFile.isFile() && wantedMeta.equals(readMeta(metaFile))) {
            // 继续写已有分片
        } else {
            // 文件名或类型变化时丢弃旧分片重新开始。
            //noinspection ResultOfMethodCallIgnored
            partFile.delete();
            try (FileOutputStream metaOut = new FileOutputStream(metaFile)) {
                metaOut.write(wantedMeta.getBytes("UTF-8"));
            }
        }
        long offset = partFile.isFile() ? partFile.length() : 0L;
        OutputStream output = new FileOutputStream(partFile, true);
        RESUMABLE_SESSIONS.put(
                requestId,
                new ResumableSession(context, partFile, metaFile, fileName, mime, output));
        return offset;
    }

    static void appendBlob(String requestId, String base64) throws IOException {
        byte[] bytes = Base64.decode(base64 == null ? "" : base64, Base64.DEFAULT);
        ResumableSession resumable = RESUMABLE_SESSIONS.get(requestId);
        if (resumable != null) {
            resumable.output.write(bytes);
            return;
        }
        Session session = SESSIONS.get(requestId);
        if (session == null) throw new IOException("下载会话已失效");
        session.target.output.write(bytes);
    }

    static void finishBlob(String requestId) throws IOException {
        ResumableSession resumable = RESUMABLE_SESSIONS.remove(requestId);
        if (resumable != null) {
            try {
                resumable.output.flush();
                resumable.output.close();
            } catch (Exception ignored) {
                // 关闭失败不影响后续转存
            }
            OutputTarget target = null;
            try {
                target = openTarget(resumable.context, resumable.fileName, resumable.mime);
                try (InputStream in = new BufferedInputStream(new FileInputStream(resumable.partFile))) {
                    byte[] buffer = new byte[64 * 1024];
                    int read;
                    while ((read = in.read(buffer)) > 0) {
                        target.output.write(buffer, 0, read);
                    }
                }
                SavedFile saved = target.finish();
                rememberSaved(requestId, saved);
                //noinspection ResultOfMethodCallIgnored
                resumable.partFile.delete();
                //noinspection ResultOfMethodCallIgnored
                resumable.metaFile.delete();
                return;
            } catch (Exception error) {
                if (target != null) target.abort();
                if (error instanceof IOException) throw (IOException) error;
                throw new IOException(shortMessage(error), error);
            }
        }
        Session session = SESSIONS.remove(requestId);
        if (session == null) throw new IOException("下载会话已失效");
        try {
            SavedFile saved = session.target.finish();
            rememberSaved(requestId, saved);
        } catch (Exception error) {
            session.target.abort();
            if (error instanceof IOException) throw (IOException) error;
            throw new IOException(shortMessage(error), error);
        }
    }

    /** 暂停：关闭输出流但保留分片，供网络恢复后继续下载。 */
    static void pauseBlob(String requestId) {
        ResumableSession resumable = RESUMABLE_SESSIONS.remove(requestId);
        if (resumable != null) {
            try {
                resumable.output.flush();
                resumable.output.close();
            } catch (Exception ignored) {
                // 忽略
            }
        }
    }

    static void cancelBlob(String requestId) {
        ResumableSession resumable = RESUMABLE_SESSIONS.remove(requestId);
        if (resumable != null) {
            try {
                resumable.output.close();
            } catch (Exception ignored) {
                // 忽略
            }
            //noinspection ResultOfMethodCallIgnored
            resumable.partFile.delete();
            //noinspection ResultOfMethodCallIgnored
            resumable.metaFile.delete();
        }
        Session session = SESSIONS.remove(requestId);
        if (session != null) session.target.abort();
    }

    /** 取消并清理该任务在应用缓存里的断点分片文件（含已暂停/重启后的残留）。 */
    static void discardBlob(Context rawContext, String requestId) {
        cancelBlob(requestId);
        cancelUrl(requestId);
        try {
            File dir = new File(rawContext.getApplicationContext().getCacheDir(), "download-parts");
            String key = partKey(requestId);
            //noinspection ResultOfMethodCallIgnored
            new File(dir, key + ".part").delete();
            //noinspection ResultOfMethodCallIgnored
            new File(dir, key + ".meta").delete();
        } catch (Exception ignored) {
            // 清理失败不影响取消结果
        }
    }

    /** 一个正在写入的下载目标：MediaStore 的 uri 或旧系统上的普通文件。 */
    private static final class OutputTarget {
        final Context context;
        final Uri uri;
        final File file;
        final String displayName;
        final String mime;
        final OutputStream output;

        OutputTarget(
                Context context,
                Uri uri,
                File file,
                String displayName,
                String mime,
                OutputStream output) {
            this.context = context;
            this.uri = uri;
            this.file = file;
            this.displayName = displayName;
            this.mime = mime;
            this.output = output;
        }

        /** 刷盘并结束写入，返回最终保存的文件信息。 */
        SavedFile finish() throws IOException {
            output.flush();
            output.close();
            if (uri != null) {
                ContentValues done = new ContentValues();
                done.put(MediaStore.MediaColumns.IS_PENDING, 0);
                int updated = context.getContentResolver().update(uri, done, null, null);
                if (updated <= 0) throw new IOException("保存下载文件失败");
                return new SavedFile(
                        uri, null, actualDisplayName(context, uri, displayName), mime);
            }
            if (file != null) {
                try {
                    context.sendBroadcast(new Intent(
                            Intent.ACTION_MEDIA_SCANNER_SCAN_FILE, Uri.fromFile(file)));
                } catch (Exception ignored) {
                    // 扫描失败只影响相册/文件管理器索引，不影响文件本身
                }
                return new SavedFile(null, file, file.getName(), mime);
            }
            return new SavedFile(null, null, displayName, mime);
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
            return new OutputTarget(context, uri, null, name, mime, output);
        }
        File dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
        if (!dir.isDirectory() && !dir.mkdirs()) dir = null;
        if (dir == null || !dir.canWrite()) {
            dir = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
        }
        if (dir == null) dir = context.getDir("downloads", Context.MODE_PRIVATE);
        File target = uniqueFile(dir, name);
        OutputStream output = new FileOutputStream(target);
        return new OutputTarget(context, null, target, target.getName(), mime, output);
    }

    private static void downloadUrl(
            String requestId, String url, OutputStream output, Callback callback)
            throws IOException {
        HttpURLConnection connection = Network.open(url);
        URL_CONNECTIONS.put(requestId, connection);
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
