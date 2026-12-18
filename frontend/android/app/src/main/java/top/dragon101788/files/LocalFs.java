package top.dragon101788.files;

import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Matrix;
import android.graphics.Paint;
import android.graphics.RectF;
import android.media.ExifInterface;
import android.media.MediaMetadataRetriever;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.storage.StorageManager;
import android.os.storage.StorageVolume;
import android.webkit.MimeTypeMap;

import androidx.core.content.FileProvider;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;

/**
 * 手机共享存储的访问层。
 *
 * 只允许访问内部存储根目录和可移除存储卷；/Android/data、/Android/obb 与系统分区
 * 在未 root 的设备上本来就不可读，这里统一当作受限目录处理。
 */
public final class LocalFs {
    private static final int MAX_SEARCH_RESULTS = 500;
    private static final int MAX_SEARCH_VISITS = 20000;
    private static final int MAX_SEARCH_DEPTH = 16;

    private LocalFs() {}

    /* ---------------------------------------------------------------- 存储卷 */

    public static File primaryRoot() {
        return Environment.getExternalStorageDirectory();
    }

    public static List<File> storageRoots(Context context) {
        List<File> roots = new ArrayList<>();
        File primary = primaryRoot();
        if (primary != null) roots.add(primary);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            StorageManager manager =
                    (StorageManager) context.getSystemService(Context.STORAGE_SERVICE);
            if (manager != null) {
                for (StorageVolume volume : manager.getStorageVolumes()) {
                    File dir = volume.getDirectory();
                    if (dir != null && !samePath(dir, primary) && !roots.contains(dir)) {
                        roots.add(dir);
                    }
                }
            }
        }

        if (roots.size() <= 1) {
            File[] dirs = context.getExternalFilesDirs(null);
            if (dirs != null) {
                for (File dir : dirs) {
                    if (dir == null) continue;
                    File root = volumeRootOf(dir);
                    if (root != null && !samePath(root, primary) && !roots.contains(root)) {
                        roots.add(root);
                    }
                }
            }
        }
        return roots;
    }

    /** 从 /storage/XXXX/Android/data/<pkg>/files 反推 /storage/XXXX */
    private static File volumeRootOf(File appDir) {
        String[] parts = appDir.getAbsolutePath().split(File.separator);
        if (parts.length >= 4 && "storage".equals(parts[1])) {
            if ("emulated".equals(parts[2]) && parts.length >= 5) {
                return new File("/storage/emulated/" + parts[3]);
            }
            return new File("/storage/" + parts[2]);
        }
        return null;
    }

    public static JSONObject rootsJson(Context context) throws Exception {
        JSONObject result = new JSONObject();
        File primary = primaryRoot();
        result.put("primary", primary == null ? "" : primary.getAbsolutePath());
        JSONArray volumes = new JSONArray();
        for (File root : storageRoots(context)) {
            if (primary != null && samePath(root, primary)) continue;
            if (!root.isDirectory()) continue;
            JSONObject volume = new JSONObject();
            volume.put("id", root.getName());
            volume.put("label", root.getName());
            volume.put("path", root.getAbsolutePath());
            volumes.put(volume);
        }
        result.put("volumes", volumes);
        return result;
    }

    /* ---------------------------------------------------------------- 路径安全 */

    public static boolean hasStorageAccess(Context context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            return Environment.isExternalStorageManager();
        }
        return context.checkSelfPermission(android.Manifest.permission.READ_EXTERNAL_STORAGE)
                == PackageManager.PERMISSION_GRANTED;
    }

    /**
     * 规范化并校验路径：必须是共享存储卷内的真实路径。
     * 不存在的路径（如待创建的目录）用父目录做校验。
     */
    public static File resolve(Context context, String rawPath) throws IOException {
        if (rawPath == null || rawPath.trim().isEmpty()) {
            throw new IOException("路径为空");
        }
        File file = new File(rawPath);
        if (!file.isAbsolute()) throw new IOException("必须是绝对路径");

        File canonical = file.getCanonicalFile();
        File existing = canonical;
        while (existing != null && !existing.exists()) {
            existing = existing.getParentFile();
        }
        if (existing == null) throw new IOException("路径无效");

        for (File root : storageRoots(context)) {
            File canonicalRoot;
            try {
                canonicalRoot = root.getCanonicalFile();
            } catch (IOException error) {
                continue;
            }
            if (isInside(canonicalRoot, canonical)) {
                if (isRestricted(canonicalRoot, canonical)) {
                    throw new IOException("系统限制访问该目录");
                }
                return canonical;
            }
        }
        throw new IOException("不允许访问该路径");
    }

    public static boolean isVolumeRoot(Context context, File file) {
        File canonical;
        try {
            canonical = file.getCanonicalFile();
        } catch (IOException error) {
            return false;
        }
        for (File root : storageRoots(context)) {
            try {
                if (samePath(root.getCanonicalFile(), canonical)) return true;
            } catch (IOException ignored) {
                // 忽略不可用的卷
            }
        }
        return false;
    }

    private static boolean isRestricted(File root, File file) {
        File data = new File(new File(root, "Android"), "data");
        File obb = new File(new File(root, "Android"), "obb");
        return isInside(data, file) || isInside(obb, file);
    }

    private static boolean isInside(File dir, File file) {
        String dirPath;
        String filePath;
        try {
            dirPath = dir.getCanonicalPath();
            filePath = file.getCanonicalPath();
        } catch (IOException error) {
            return false;
        }
        return filePath.equals(dirPath) || filePath.startsWith(dirPath + File.separator);
    }

    private static boolean samePath(File a, File b) {
        try {
            return a.getCanonicalPath().equals(b.getCanonicalPath());
        } catch (IOException error) {
            return false;
        }
    }

    /* ---------------------------------------------------------------- 列表 / 属性 */

    public static JSONObject statJson(Context context, File file) throws Exception {
        File root = rootOf(context, file);
        JSONObject item = new JSONObject();
        item.put("name", file.getName().isEmpty() ? file.getAbsolutePath() : file.getName());
        item.put("path", file.getAbsolutePath());
        item.put("dir", file.isDirectory());
        item.put("size", file.isFile() ? file.length() : 0);
        item.put("mtime", file.lastModified());
        item.put("mime", file.isDirectory() ? "httpd/unix-directory" : mimeOf(file.getName()));
        item.put("restricted", root == null || isRestricted(root, file));
        return item;
    }

    public static JSONObject listJson(Context context, File dir) throws Exception {
        JSONObject result = new JSONObject();
        result.put("path", dir.getAbsolutePath());
        JSONArray items = new JSONArray();
        File[] children = dir.listFiles();
        if (children == null) children = new File[0];

        File root = rootOf(context, dir);
        Arrays.sort(children, new Comparator<File>() {
            @Override
            public int compare(File a, File b) {
                if (a.isDirectory() != b.isDirectory()) return a.isDirectory() ? -1 : 1;
                return a.getName().compareToIgnoreCase(b.getName());
            }
        });

        for (File child : children) {
            try {
                JSONObject item = new JSONObject();
                item.put("name", child.getName());
                item.put("path", child.getAbsolutePath());
                item.put("dir", child.isDirectory());
                item.put("size", child.isFile() ? child.length() : 0);
                item.put("mtime", child.lastModified());
                item.put("mime", child.isDirectory() ? "httpd/unix-directory" : mimeOf(child.getName()));
                item.put("restricted", root == null || isRestricted(root, child));
                items.put(item);
            } catch (Exception ignored) {
                // 单个条目异常不影响整个目录
            }
        }
        result.put("entries", items);
        return result;
    }

    private static File rootOf(Context context, File file) {
        for (File root : storageRoots(context)) {
            if (isInside(root, file)) return root;
        }
        return null;
    }

    /* ---------------------------------------------------------------- 搜索 */

    public static JSONArray searchJson(Context context, File start, String query) throws Exception {
        String needle = query == null ? "" : query.trim().toLowerCase(Locale.ROOT);
        JSONArray items = new JSONArray();
        if (needle.isEmpty()) return items;

        List<File> queue = new ArrayList<>();
        List<Integer> depths = new ArrayList<>();
        queue.add(start);
        depths.add(0);
        int visited = 0;

        while (!queue.isEmpty() && items.length() < MAX_SEARCH_RESULTS && visited < MAX_SEARCH_VISITS) {
            File dir = queue.remove(0);
            int depth = depths.remove(0);
            if (depth > MAX_SEARCH_DEPTH) continue;
            File root = rootOf(context, dir);
            if (root == null || isRestricted(root, dir)) continue;
            File[] children = dir.listFiles();
            if (children == null) continue;
            for (File child : children) {
                visited += 1;
                if (visited >= MAX_SEARCH_VISITS) break;
                if (child.isDirectory()) {
                    if (!isRestricted(root, child)) {
                        queue.add(child);
                        depths.add(depth + 1);
                    }
                }
                if (child.getName().toLowerCase(Locale.ROOT).contains(needle)) {
                    items.put(statJson(context, child));
                }
                if (items.length() >= MAX_SEARCH_RESULTS) break;
            }
        }
        return items;
    }

    /* ---------------------------------------------------------------- 缩略图 */

    public static synchronized File thumbnail(Context context, File file, int size) throws IOException {
        if (file.isDirectory()) return folderThumbnail(context, file, size);
        int target = Math.max(48, Math.min(size, 1024));
        File cacheDir = thumbCacheDir(context);
        String key = file.getAbsolutePath() + "|" + file.length() + "|" + file.lastModified() + "|" + target;
        File cached = new File(cacheDir, sha1(key) + ".jpg");
        if (cached.isFile() && cached.length() > 0) return cached;

        String mime = mimeOf(file.getName());
        Bitmap bitmap = null;
        if (mime.startsWith("image/")) {
            bitmap = decodeImage(file, target);
        } else if (mime.startsWith("video/")) {
            bitmap = decodeVideo(file, target);
        }
        if (bitmap == null) throw new IOException("无法生成缩略图");

        Bitmap scaled = scaleTo(bitmap, target);
        if (scaled != bitmap) bitmap.recycle();

        File tmp = new File(cacheDir, cached.getName() + ".tmp");
        try (FileOutputStream out = new FileOutputStream(tmp)) {
            if (!scaled.compress(Bitmap.CompressFormat.JPEG, 82, out)) {
                throw new IOException("缩略图编码失败");
            }
        } finally {
            scaled.recycle();
        }
        if (cached.exists()) {
            //noinspection ResultOfMethodCallIgnored
            cached.delete();
        }
        if (!tmp.renameTo(cached)) throw new IOException("缩略图缓存写入失败");
        return cached;
    }

    /**
     * 文件夹缩略图：和云盘一样，用目录里最多 4 个图片/视频拼成马赛克。
     * 只扫描当前目录（不递归），避免在手机上遍历整棵目录树。
     */
    private static File folderThumbnail(Context context, File dir, int size) throws IOException {
        int target = Math.max(64, Math.min(size, 512));
        File cacheDir = thumbCacheDir(context);
        String key = "folder|" + dir.getAbsolutePath() + "|" + dir.lastModified() + "|" + target;
        File cached = new File(cacheDir, sha1(key) + ".jpg");
        if (cached.isFile() && cached.length() > 0) return cached;

        // 空目录负缓存：目录 mtime 一变 key 就变，不会挡住后来新增的图片。
        File emptyMarker = new File(cacheDir, sha1(key) + ".none");
        if (emptyMarker.isFile()) throw new IOException("目录里没有可用的图片或视频");

        List<Bitmap> tiles = new ArrayList<>();
        try {
            for (File child : folderMediaCandidates(dir)) {
                if (tiles.size() >= 4) break;
                String name = child.getName().toLowerCase(Locale.ROOT);
                Bitmap bitmap = isFolderImage(name)
                        ? decodeImage(child, target)
                        : decodeVideo(child, target);
                if (bitmap != null) tiles.add(bitmap);
            }
            if (tiles.isEmpty()) {
                try {
                    //noinspection ResultOfMethodCallIgnored
                    emptyMarker.createNewFile();
                } catch (IOException ignored) {
                    // 负缓存写不进去也不影响返回错误
                }
                throw new IOException("目录里没有可用的图片或视频");
            }

            Bitmap mosaic = Bitmap.createBitmap(target, target, Bitmap.Config.ARGB_8888);
            try {
                Canvas canvas = new Canvas(mosaic);
                canvas.drawColor(Color.rgb(240, 240, 240));
                for (int index = 0; index < tiles.size(); index += 1) {
                    drawCenterCrop(canvas, tiles.get(index), folderTile(index, tiles.size(), target));
                }
                File tmp = new File(cacheDir, cached.getName() + ".tmp");
                try (FileOutputStream out = new FileOutputStream(tmp)) {
                    if (!mosaic.compress(Bitmap.CompressFormat.JPEG, 82, out)) {
                        throw new IOException("缩略图编码失败");
                    }
                }
                if (cached.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    cached.delete();
                }
                if (!tmp.renameTo(cached)) throw new IOException("缩略图缓存写入失败");
            } finally {
                mosaic.recycle();
            }
        } finally {
            for (Bitmap tile : tiles) tile.recycle();
        }
        //noinspection ResultOfMethodCallIgnored
        emptyMarker.delete();
        return cached;
    }

    /** 目录内按名称排序的图片/视频候选，最多检查 24 个，避免大目录拖慢列表。 */
    private static List<File> folderMediaCandidates(File dir) {
        File[] children = dir.listFiles();
        if (children == null) return new ArrayList<>();
        Arrays.sort(children, (a, b) -> a.getName().compareToIgnoreCase(b.getName()));
        List<File> candidates = new ArrayList<>();
        for (File child : children) {
            if (!child.isFile()) continue;
            String name = child.getName().toLowerCase(Locale.ROOT);
            if (!isFolderImage(name) && !isFolderVideo(name)) continue;
            candidates.add(child);
            if (candidates.size() >= 24) break;
        }
        return candidates;
    }

    private static boolean isFolderImage(String name) {
        return name.endsWith(".jpg") || name.endsWith(".jpeg") || name.endsWith(".png")
                || name.endsWith(".gif") || name.endsWith(".bmp") || name.endsWith(".webp")
                || name.endsWith(".heic") || name.endsWith(".heif") || name.endsWith(".avif");
    }

    private static boolean isFolderVideo(String name) {
        return name.endsWith(".mp4") || name.endsWith(".m4v") || name.endsWith(".mov")
                || name.endsWith(".mkv") || name.endsWith(".avi") || name.endsWith(".flv")
                || name.endsWith(".wmv") || name.endsWith(".webm") || name.endsWith(".3gp");
    }

    /** 1 张铺满；2 张左右；3 张左大右两小；4 张 2x2。 */
    private static RectF folderTile(int index, int count, int size) {
        float half = size / 2f;
        switch (count) {
            case 1:
                return new RectF(0, 0, size, size);
            case 2:
                return new RectF(index * half, 0, (index + 1) * half, size);
            case 3:
                if (index == 0) return new RectF(0, 0, half, size);
                return new RectF(half, (index - 1) * half, size, index * half);
            default:
                return new RectF(
                        (index % 2) * half,
                        (index / 2) * half,
                        (index % 2 + 1) * half,
                        (index / 2 + 1) * half);
        }
    }

    private static void drawCenterCrop(Canvas canvas, Bitmap bitmap, RectF dst) {
        if (bitmap.getWidth() <= 0 || bitmap.getHeight() <= 0) return;
        float scale = Math.max(dst.width() / bitmap.getWidth(), dst.height() / bitmap.getHeight());
        float width = bitmap.getWidth() * scale;
        float height = bitmap.getHeight() * scale;
        RectF target = new RectF(
                dst.left + (dst.width() - width) / 2f,
                dst.top + (dst.height() - height) / 2f,
                dst.left + (dst.width() + width) / 2f,
                dst.top + (dst.height() + height) / 2f);
        Paint paint = new Paint(Paint.FILTER_BITMAP_FLAG | Paint.ANTI_ALIAS_FLAG);
        canvas.save();
        canvas.clipRect(dst);
        canvas.drawBitmap(bitmap, null, target, paint);
        canvas.restore();
    }

    private static File thumbCacheDir(Context context) throws IOException {
        File cacheDir = new File(context.getCacheDir(), "thumbs");
        if (!cacheDir.isDirectory() && !cacheDir.mkdirs()) {
            throw new IOException("无法创建缩略图缓存目录");
        }
        return cacheDir;
    }

    private static Bitmap decodeImage(File file, int target) {
        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        BitmapFactory.decodeFile(file.getAbsolutePath(), bounds);
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null;

        int sample = 1;
        while (bounds.outWidth / (sample * 2) >= target && bounds.outHeight / (sample * 2) >= target) {
            sample *= 2;
        }
        BitmapFactory.Options options = new BitmapFactory.Options();
        options.inSampleSize = sample;
        Bitmap bitmap = BitmapFactory.decodeFile(file.getAbsolutePath(), options);
        if (bitmap == null) return null;

        int rotation = 0;
        try {
            ExifInterface exif = new ExifInterface(file.getAbsolutePath());
            int orientation = exif.getAttributeInt(
                    ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL);
            if (orientation == ExifInterface.ORIENTATION_ROTATE_90) rotation = 90;
            else if (orientation == ExifInterface.ORIENTATION_ROTATE_180) rotation = 180;
            else if (orientation == ExifInterface.ORIENTATION_ROTATE_270) rotation = 270;
        } catch (Exception ignored) {
            // 没有 EXIF 或格式不支持时保持原方向
        }
        if (rotation == 0) return bitmap;
        Matrix matrix = new Matrix();
        matrix.postRotate(rotation);
        Bitmap rotated = Bitmap.createBitmap(
                bitmap, 0, 0, bitmap.getWidth(), bitmap.getHeight(), matrix, true);
        if (rotated != bitmap) bitmap.recycle();
        return rotated;
    }

    private static Bitmap decodeVideo(File file, int target) {
        MediaMetadataRetriever retriever = new MediaMetadataRetriever();
        try {
            retriever.setDataSource(file.getAbsolutePath());
            Bitmap frame;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
                frame = retriever.getScaledFrameAtTime(
                        -1, MediaMetadataRetriever.OPTION_CLOSEST_SYNC, target, target);
            } else {
                frame = retriever.getFrameAtTime(-1);
            }
            return frame;
        } catch (Exception error) {
            return null;
        } finally {
            try {
                retriever.release();
            } catch (Exception ignored) {
                // 忽略释放异常
            }
        }
    }

    private static Bitmap scaleTo(Bitmap source, int target) {
        int width = source.getWidth();
        int height = source.getHeight();
        int longest = Math.max(width, height);
        if (longest <= target) return source;
        float ratio = (float) target / longest;
        return Bitmap.createScaledBitmap(
                source, Math.max(1, Math.round(width * ratio)), Math.max(1, Math.round(height * ratio)), true);
    }

    /* ---------------------------------------------------------------- 文件操作 */

    public static void mkdir(File file) throws IOException {
        if (file.exists()) throw new IOException("同名文件或目录已存在");
        if (!file.mkdirs()) throw new IOException("创建文件夹失败");
    }

    public static void delete(File file) throws IOException {
        if (!deleteRecursive(file)) throw new IOException("删除失败");
    }

    public static void move(File source, File target) throws IOException {
        if (samePath(source, target)) return;
        if (target.exists()) throw new IOException("目标已存在");
        File parent = target.getParentFile();
        if (parent != null && !parent.isDirectory() && !parent.mkdirs()) {
            throw new IOException("目标目录不可写");
        }
        if (source.renameTo(target)) return;
        copy(source, target);
        delete(source);
    }

    public static void replace(File source, File target) throws IOException {
        if (!source.exists()) throw new IOException("源文件不存在");
        if (source.isDirectory()) throw new IOException("仅支持替换文件");
        if (samePath(source, target)) return;
        if (target.isDirectory()) throw new IOException("目标位置是文件夹");
        File parent = target.getParentFile();
        if (parent != null && !parent.isDirectory() && !parent.mkdirs()) {
            throw new IOException("目标目录不可写");
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            try {
                java.nio.file.Files.move(
                        source.toPath(),
                        target.toPath(),
                        java.nio.file.StandardCopyOption.REPLACE_EXISTING,
                        java.nio.file.StandardCopyOption.ATOMIC_MOVE);
                return;
            } catch (java.nio.file.AtomicMoveNotSupportedException ignored) {
                java.nio.file.Files.move(
                        source.toPath(),
                        target.toPath(),
                        java.nio.file.StandardCopyOption.REPLACE_EXISTING);
                return;
            }
        }
        if (target.exists() && !target.delete()) throw new IOException("无法替换目标文件");
        if (!source.renameTo(target)) {
            copy(source, target);
            delete(source);
        }
    }

    public static void copy(File source, File target) throws IOException {
        if (source.isDirectory()) {
            if (!target.isDirectory() && !target.mkdirs()) throw new IOException("创建目录失败");
            File[] children = source.listFiles();
            if (children != null) {
                for (File child : children) {
                    copy(child, new File(target, child.getName()));
                }
            }
            return;
        }
        File parent = target.getParentFile();
        if (parent != null && !parent.isDirectory() && !parent.mkdirs()) {
            throw new IOException("目标目录不可写");
        }
        try (InputStream in = new FileInputStream(source);
             FileOutputStream out = new FileOutputStream(target)) {
            byte[] buffer = new byte[64 * 1024];
            int read;
            while ((read = in.read(buffer)) > 0) {
                out.write(buffer, 0, read);
            }
        }
    }

    private static boolean deleteRecursive(File file) {
        if (file.isDirectory()) {
            File[] children = file.listFiles();
            if (children != null) {
                for (File child : children) {
                    if (!deleteRecursive(child)) return false;
                }
            }
        }
        return file.delete();
    }

    /** 分块写入；offset=0 时截断重建。 */
    public static void writeChunk(File target, long offset, InputStream body, long length) throws IOException {
        File parent = target.getParentFile();
        if (parent != null && !parent.isDirectory() && !parent.mkdirs()) {
            throw new IOException("目标目录不可写");
        }
        try (java.io.RandomAccessFile out = new java.io.RandomAccessFile(target, "rw")) {
            if (offset == 0) out.setLength(0);
            out.seek(offset);
            byte[] buffer = new byte[64 * 1024];
            long remaining = length;
            while (remaining > 0) {
                int want = (int) Math.min(buffer.length, remaining);
                int read = body.read(buffer, 0, want);
                if (read < 0) break;
                out.write(buffer, 0, read);
                remaining -= read;
            }
        }
    }

    /* ---------------------------------------------------------------- 打开方式 */

    public static void open(Context context, File file) throws IOException {
        if (!file.isFile()) throw new IOException("不是文件");
        String mime = mimeOf(file.getName());
        Uri uri = FileProvider.getUriForFile(
                context, context.getPackageName() + ".fileprovider", file);
        Intent intent = new Intent(Intent.ACTION_VIEW);
        intent.setDataAndType(uri, mime);
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            context.startActivity(intent);
        } catch (android.content.ActivityNotFoundException error) {
            Intent share = new Intent(Intent.ACTION_SEND);
            share.setType(mime);
            share.putExtra(Intent.EXTRA_STREAM, uri);
            share.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            try {
                context.startActivity(Intent.createChooser(share, file.getName()));
            } catch (android.content.ActivityNotFoundException second) {
                throw new IOException("没有可以打开该文件的应用");
            }
        }
    }

    /* ---------------------------------------------------------------- 工具 */

    public static String mimeOf(String name) {
        String extension = "";
        int dot = name.lastIndexOf('.');
        if (dot >= 0 && dot < name.length() - 1) {
            extension = name.substring(dot + 1).toLowerCase(Locale.ROOT);
        }
        String mime = extension.isEmpty()
                ? null
                : MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension);
        if (mime != null) return mime;
        switch (extension) {
            case "jpg":
            case "jpeg":
                return "image/jpeg";
            case "png":
                return "image/png";
            case "gif":
                return "image/gif";
            case "webp":
                return "image/webp";
            case "heic":
            case "heif":
                return "image/heic";
            case "mp4":
                return "video/mp4";
            case "mkv":
                return "video/x-matroska";
            case "webm":
                return "video/webm";
            case "mp3":
                return "audio/mpeg";
            case "flac":
                return "audio/flac";
            case "m4a":
                return "audio/mp4";
            case "wav":
                return "audio/wav";
            case "txt":
            case "log":
                return "text/plain";
            case "md":
                return "text/markdown";
            case "json":
                return "application/json";
            case "pdf":
                return "application/pdf";
            case "apk":
                return "application/vnd.android.package-archive";
            default:
                return "application/octet-stream";
        }
    }

    private static String sha1(String value) {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-1");
            byte[] bytes = digest.digest(value.getBytes("UTF-8"));
            StringBuilder builder = new StringBuilder(bytes.length * 2);
            for (byte b : bytes) builder.append(String.format("%02x", b));
            return builder.toString();
        } catch (Exception error) {
            return Integer.toHexString(value.hashCode());
        }
    }

    public static byte[] readAll(File file) throws IOException {
        try (FileInputStream in = new FileInputStream(file);
             ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[16 * 1024];
            int read;
            while ((read = in.read(buffer)) > 0) out.write(buffer, 0, read);
            return out.toByteArray();
        }
    }
}
