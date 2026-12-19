package top.dragon101788.files;

import android.content.Context;
import android.content.pm.PackageInfo;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * 客户端本体（APK）更新检查与下载。
 *
 * <p>从服务器 {@code /client_release/latest.json} 获取发布目录中的最新 Android 版本，
 * 与本机 versionName / versionCode 比较；较旧时下载到应用私有目录并校验大小、SHA256 与
 * APK 头，由调用方唤起系统安装器。界面热更新仍由 {@link UiUpdater} 负责。
 */
final class ClientUpdater {
    interface Progress {
        void onPercent(int percent);
    }

    static final class Result {
        final String status; // latest / downloaded / error
        final String version;
        final String error;
        final File apkFile;
        final List<String> notes;

        Result(String status, String version, String error, File apkFile, List<String> notes) {
            this.status = status;
            this.version = version == null ? "" : version;
            this.error = error == null ? "" : error;
            this.apkFile = apkFile;
            this.notes = notes == null ? new ArrayList<>() : notes;
        }

        static Result latest(String version) {
            return new Result("latest", version, "", null, null);
        }

        static Result error(String message) {
            return new Result("error", "", message, null, null);
        }

        static Result downloaded(String version, File file, List<String> notes) {
            return new Result("downloaded", version, "", file, notes);
        }
    }

    private ClientUpdater() {}

    static Result checkAndDownload(Context context, String apiBase, Progress progress) {
        if (apiBase == null || apiBase.isEmpty()) {
            return Result.error("未配置服务器地址");
        }
        final String currentVersion;
        final long currentCode;
        try {
            PackageInfo info = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            currentVersion = info.versionName == null ? "" : info.versionName;
            currentCode = android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.P
                    ? info.getLongVersionCode()
                    : info.versionCode;
        } catch (Exception error) {
            return Result.error("读取本机版本失败");
        }

        try {
            JSONObject manifest = fetchManifest(apiBase);
            JSONObject android = manifest == null ? null : manifest.optJSONObject("android");
            if (android == null) {
                return Result.latest(currentVersion);
            }
            String version = android.optString("version", "").trim();
            if (version.isEmpty()) {
                return Result.error("发布清单缺少 Android 版本");
            }
            long versionCode = android.optLong("versionCode", 0L);
            if (!isNewer(version, versionCode, currentVersion, currentCode)) {
                return Result.latest(currentVersion);
            }

            String fileName = safeApkName(android.optString("file", ""), version);
            long size = android.optLong("size", 0L);
            String sha256 = android.optString("sha256", "").trim().toLowerCase(Locale.ROOT);
            List<String> notes = parseNotes(android.optJSONArray("notes"));

            File root = new File(context.getFilesDir(), "updates");
            if (!root.isDirectory() && !root.mkdirs()) {
                return Result.error("无法创建更新目录");
            }
            File target = new File(root, fileName);

            boolean reuse = target.isFile()
                    && target.length() > 0
                    && (size <= 0 || target.length() == size);
            if (reuse && !sha256.isEmpty()) {
                reuse = sha256.equalsIgnoreCase(sha256Of(target));
            }
            if (!reuse) {
                download(apiBase, android, target, size, sha256, progress);
            }
            cleanupOtherFiles(root, fileName);
            return Result.downloaded(version, target, notes);
        } catch (Exception error) {
            String message = error.getMessage();
            return Result.error(message == null || message.isEmpty() ? "检查客户端更新失败" : message);
        }
    }

    private static List<String> parseNotes(JSONArray array) {
        List<String> notes = new ArrayList<>();
        if (array == null) return notes;
        for (int index = 0; index < array.length() && notes.size() < 20; index += 1) {
            String text = array.optString(index, "").trim();
            if (!text.isEmpty()) notes.add(text);
        }
        return notes;
    }

    private static JSONObject fetchManifest(String apiBase) throws IOException {
        HttpURLConnection connection = Network.open(apiBase + "/client_release/latest.json");
        connection.setConnectTimeout(6000);
        connection.setReadTimeout(15000);
        connection.setUseCaches(false);
        try {
            int status = connection.getResponseCode();
            if (status != HttpURLConnection.HTTP_OK) {
                throw new IOException("检查客户端版本失败，HTTP " + status);
            }
            try (InputStream input = connection.getInputStream()) {
                return new JSONObject(readText(input));
            }
        } catch (org.json.JSONException error) {
            throw new IOException("发布清单格式不正确", error);
        } finally {
            connection.disconnect();
        }
    }

    private static void download(
            String apiBase,
            JSONObject android,
            File target,
            long expectedSize,
            String expectedSha256,
            Progress progress) throws IOException {
        String url = android.optString("url", "");
        if (url.isEmpty()) url = "/client_release/" + target.getName();
        if (url.startsWith("/")) {
            url = apiBase + url;
        } else if (!url.startsWith("http://") && !url.startsWith("https://")) {
            url = apiBase + "/client_release/" + url;
        }

        File part = new File(target.getParentFile(), target.getName() + ".part");
        if (part.exists() && !part.delete()) {
            throw new IOException("无法清理旧临时文件");
        }
        HttpURLConnection connection = Network.open(url);
        connection.setConnectTimeout(15000);
        connection.setReadTimeout(60000);
        try {
            int status = connection.getResponseCode();
            if (status != HttpURLConnection.HTTP_OK) {
                throw new IOException("下载安装包失败，HTTP " + status);
            }
            long total = connection.getContentLengthLong();
            if (total <= 0 && expectedSize > 0) total = expectedSize;
            byte[] buffer = new byte[64 * 1024];
            long received = 0;
            int lastPercent = -1;
            if (progress != null) progress.onPercent(0);
            try (InputStream input = new BufferedInputStream(connection.getInputStream());
                 FileOutputStream output = new FileOutputStream(part)) {
                int read;
                while ((read = input.read(buffer)) > 0) {
                    output.write(buffer, 0, read);
                    received += read;
                    if (total > 0) {
                        int percent = (int) Math.min(100, received * 100 / total);
                        if (percent != lastPercent) {
                            lastPercent = percent;
                            if (progress != null) progress.onPercent(percent);
                        }
                    }
                }
            }
            if (expectedSize > 0 && received != expectedSize) {
                throw new IOException("安装包大小不一致（" + received + "/" + expectedSize + "）");
            }
            if (!expectedSha256.isEmpty()) {
                String actual = sha256Of(part);
                if (!expectedSha256.equalsIgnoreCase(actual)) {
                    throw new IOException("安装包校验失败（SHA256 不一致）");
                }
            }
            if (!looksLikeApk(part)) {
                throw new IOException("下载内容不是有效的 APK");
            }
            if (target.exists() && !target.delete()) {
                throw new IOException("无法替换旧安装包");
            }
            if (!part.renameTo(target)) {
                throw new IOException("无法保存安装包");
            }
        } catch (IOException error) {
            //noinspection ResultOfMethodCallIgnored
            part.delete();
            throw error;
        } finally {
            connection.disconnect();
        }
    }

    private static void cleanupOtherFiles(File root, String keepName) {
        File[] children = root.listFiles();
        if (children == null) return;
        for (File child : children) {
            if (child.getName().equals(keepName)) continue;
            //noinspection ResultOfMethodCallIgnored
            child.delete();
        }
    }

    private static String safeApkName(String raw, String version) {
        String name = raw == null ? "" : raw.trim();
        int slash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
        if (slash >= 0) name = name.substring(slash + 1);
        if (name.isEmpty()) name = "DragonFiles-" + version + "-debug.apk";
        if (!name.toLowerCase(Locale.ROOT).endsWith(".apk")) name += ".apk";
        name = name.replaceAll("[\\\\/:*?\"<>|]", "_");
        if (name.contains("..")) name = name.replace("..", "_");
        return name;
    }

    static boolean isNewer(String newVersion, long newCode, String currentVersion, long currentCode) {
        int cmp = compareVersions(newVersion, currentVersion);
        if (cmp > 0) return true;
        if (cmp < 0) return false;
        return newCode > 0 && newCode > currentCode;
    }

    static int compareVersions(String left, String right) {
        String[] a = (left == null ? "" : left).trim().split("\\.");
        String[] b = (right == null ? "" : right).trim().split("\\.");
        int length = Math.max(a.length, b.length);
        for (int index = 0; index < length; index += 1) {
            long av = parsePart(index < a.length ? a[index] : "0");
            long bv = parsePart(index < b.length ? b[index] : "0");
            if (av > bv) return 1;
            if (av < bv) return -1;
        }
        return 0;
    }

    private static long parsePart(String value) {
        String text = value == null ? "" : value.trim();
        int end = 0;
        while (end < text.length() && Character.isDigit(text.charAt(end))) end += 1;
        if (end == 0) return 0L;
        try {
            return Long.parseLong(text.substring(0, end));
        } catch (NumberFormatException error) {
            return 0L;
        }
    }

    private static boolean looksLikeApk(File file) {
        try (InputStream input = new FileInputStream(file)) {
            int first = input.read();
            int second = input.read();
            return first == 'P' && second == 'K';
        } catch (IOException error) {
            return false;
        }
    }

    private static String sha256Of(File file) throws IOException {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            try (InputStream input = new BufferedInputStream(new FileInputStream(file))) {
                byte[] buffer = new byte[64 * 1024];
                int read;
                while ((read = input.read(buffer)) > 0) {
                    digest.update(buffer, 0, read);
                }
            }
            byte[] bytes = digest.digest();
            StringBuilder builder = new StringBuilder(bytes.length * 2);
            for (byte value : bytes) {
                builder.append(String.format(Locale.ROOT, "%02x", value & 0xff));
            }
            return builder.toString();
        } catch (java.security.NoSuchAlgorithmException error) {
            throw new IOException("设备不支持 SHA-256", error);
        }
    }

    private static String readText(InputStream input) throws IOException {
        try (ByteArrayOutputStream output = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[16 * 1024];
            int read;
            while ((read = input.read(buffer)) > 0) {
                output.write(buffer, 0, read);
            }
            return new String(output.toByteArray(), StandardCharsets.UTF_8);
        }
    }
}
