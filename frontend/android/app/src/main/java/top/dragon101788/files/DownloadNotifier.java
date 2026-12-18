package top.dragon101788.files;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;

import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;

import java.util.Locale;

/**
 * 文件传输通知：下载/上传进行中显示带进度条的常驻通知，结束后更新为结果提示。
 * 下载完成后点击通知可直接打开文件，并提供「查看所在文件夹」操作；
 * 上传完成后点击通知会在应用内打开目标目录。同一 requestId 复用一个通知 id；
 * Android 13+ 没有通知权限时静默跳过。
 */
final class DownloadNotifier {
    private static final String CHANNEL_ID = "dragon_downloads";
    private static final String UPLOAD_CHANNEL_ID = "dragon_uploads";
    private static final int BASE_ID = 43000;
    private static final int UPLOAD_BASE_ID = 45000;

    private DownloadNotifier() {}

    private static boolean allowed(Context context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return ContextCompat.checkSelfPermission(
                    context, android.Manifest.permission.POST_NOTIFICATIONS)
                    == PackageManager.PERMISSION_GRANTED;
        }
        return true;
    }

    private static NotificationManager manager(Context context) {
        return (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
    }

    private static void ensureChannel(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = manager(context);
        if (nm == null) return;
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                "文件下载",
                NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("显示文件下载进度与保存结果");
        channel.setShowBadge(false);
        nm.createNotificationChannel(channel);
    }

    private static void ensureUploadChannel(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = manager(context);
        if (nm == null) return;
        NotificationChannel channel = new NotificationChannel(
                UPLOAD_CHANNEL_ID,
                "文件上传",
                NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("显示文件上传进度与结果");
        channel.setShowBadge(false);
        nm.createNotificationChannel(channel);
    }

    private static int idOf(String requestId) {
        return BASE_ID + Math.abs(String.valueOf(requestId).hashCode() % 2000);
    }

    private static int uploadIdOf(String requestId) {
        return UPLOAD_BASE_ID + Math.abs(String.valueOf(requestId).hashCode() % 2000);
    }

    private static PendingIntent appIntent(Context context, int requestCode) {
        Intent open = new Intent(context, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        return PendingIntent.getActivity(
                context,
                requestCode,
                open,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    /** 打开应用并导航到指定虚拟路径（由 MainActivity 转给页面内 __dragonOpenPath）。 */
    private static PendingIntent openPathIntent(Context context, int requestCode, String path) {
        Intent open = new Intent(context, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP)
                .putExtra(MainActivity.EXTRA_OPEN_PATH, path);
        return PendingIntent.getActivity(
                context,
                requestCode,
                open,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    private static NotificationCompat.Builder base(
            Context context, String channelId, String title, PendingIntent contentIntent) {
        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, channelId)
                .setSmallIcon(R.drawable.ic_stat_p2p)
                .setContentIntent(contentIntent)
                .setOnlyAlertOnce(true);
        builder.setContentTitle(title);
        return builder;
    }

    static void progress(
            Context context, String requestId, String fileName, int percent, boolean cancellable) {
        if (!allowed(context)) return;
        ensureChannel(context);
        NotificationManager nm = manager(context);
        if (nm == null) return;
        int safePercent = Math.max(0, Math.min(100, percent));
        NotificationCompat.Builder builder = base(
                context,
                CHANNEL_ID,
                "正在下载 " + fileName,
                appIntent(context, idOf(requestId)))
                .setContentText(String.format(Locale.ROOT, "%d%%", safePercent))
                .setProgress(100, safePercent, false)
                .setOngoing(true)
                .setSilent(true)
                .setPriority(NotificationCompat.PRIORITY_LOW);
        if (cancellable) {
            Intent cancel = new Intent(context, DownloadCancelReceiver.class)
                    .setAction(DownloadCancelReceiver.ACTION)
                    .putExtra(DownloadCancelReceiver.EXTRA_REQUEST_ID, requestId);
            PendingIntent cancelPending = PendingIntent.getBroadcast(
                    context,
                    idOf(requestId) + 5000,
                    cancel,
                    PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
            builder.addAction(0, "取消", cancelPending);
        }
        try {
            nm.notify(idOf(requestId), builder.build());
        } catch (Exception ignored) {
            // 通知失败不影响下载
        }
    }

    static void cancel(Context context, String requestId) {
        NotificationManager nm = manager(context);
        if (nm == null) return;
        try {
            nm.cancel(idOf(requestId));
        } catch (Exception ignored) {
            // 忽略
        }
    }

    static void finish(
            Context context,
            String requestId,
            String fileName,
            boolean ok,
            String detail) {
        if (!allowed(context)) return;
        ensureChannel(context);
        NotificationManager nm = manager(context);
        if (nm == null) return;
        String text = ok
                ? (detail == null || detail.isEmpty() ? "已保存到 Download" : "已保存到 " + detail)
                : (detail == null || detail.isEmpty() ? "下载失败" : detail);
        DownloadSaver.SavedFile saved = ok ? DownloadSaver.savedFile(requestId) : null;

        PendingIntent contentIntent = null;
        if (saved != null) {
            Intent view = saved.viewIntent(context);
            if (view != null) {
                try {
                    contentIntent = PendingIntent.getActivity(
                            context,
                            idOf(requestId),
                            view,
                            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
                } catch (Exception ignored) {
                    contentIntent = null;
                }
            }
        }
        if (contentIntent == null) {
            contentIntent = appIntent(context, idOf(requestId));
        }

        NotificationCompat.Builder builder = base(
                context,
                CHANNEL_ID,
                ok ? "下载完成：" + fileName : "下载未完成：" + fileName,
                contentIntent)
                .setContentText(text)
                .setOngoing(false)
                .setAutoCancel(true)
                .setPriority(ok
                        ? NotificationCompat.PRIORITY_DEFAULT
                        : NotificationCompat.PRIORITY_LOW);
        if (ok && saved != null) {
            PendingIntent folder = openPathIntent(
                    context,
                    idOf(requestId) + 7000,
                    saved.folderVirtualPath());
            builder.addAction(0, "查看所在文件夹", folder);
        }
        if (!ok) {
            builder.setProgress(100, 0, false);
        }
        try {
            nm.notify(idOf(requestId), builder.build());
        } catch (Exception ignored) {
            // 通知失败不影响下载
        }
    }

    /** 上传进行中更新系统通知（进度条），cancellable 时显示取消按钮。 */
    static void uploadProgress(
            Context context, String requestId, String fileName, int percent, boolean cancellable) {
        if (!allowed(context)) return;
        ensureUploadChannel(context);
        NotificationManager nm = manager(context);
        if (nm == null) return;
        int safePercent = Math.max(0, Math.min(100, percent));
        NotificationCompat.Builder builder = base(
                context,
                UPLOAD_CHANNEL_ID,
                "正在上传 " + fileName,
                appIntent(context, uploadIdOf(requestId)))
                .setContentText(String.format(Locale.ROOT, "%d%%", safePercent))
                .setProgress(100, safePercent, false)
                .setOngoing(true)
                .setSilent(true)
                .setPriority(NotificationCompat.PRIORITY_LOW);
        if (cancellable) {
            Intent cancel = new Intent(context, UploadCancelReceiver.class)
                    .setAction(UploadCancelReceiver.ACTION)
                    .putExtra(UploadCancelReceiver.EXTRA_REQUEST_ID, requestId);
            PendingIntent cancelPending = PendingIntent.getBroadcast(
                    context,
                    uploadIdOf(requestId) + 5000,
                    cancel,
                    PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
            builder.addAction(0, "取消", cancelPending);
        }
        try {
            nm.notify(uploadIdOf(requestId), builder.build());
        } catch (Exception ignored) {
            // 通知失败不影响上传
        }
    }

    static void cancelUpload(Context context, String requestId) {
        NotificationManager nm = manager(context);
        if (nm == null) return;
        try {
            nm.cancel(uploadIdOf(requestId));
        } catch (Exception ignored) {
            // 忽略
        }
    }

    /** 上传结束通知：成功显示目标目录/结果，失败显示原因；点击打开 openPath 所在目录。 */
    static void uploadFinish(
            Context context,
            String requestId,
            String fileName,
            boolean ok,
            String detail,
            String openPath) {
        if (!allowed(context)) return;
        ensureUploadChannel(context);
        NotificationManager nm = manager(context);
        if (nm == null) return;
        String text = ok
                ? (detail == null || detail.isEmpty() ? "上传完成" : detail)
                : (detail == null || detail.isEmpty() ? "上传失败" : detail);
        PendingIntent contentIntent = openPath != null && !openPath.isEmpty()
                ? openPathIntent(context, uploadIdOf(requestId) + 7000, openPath)
                : appIntent(context, uploadIdOf(requestId));
        NotificationCompat.Builder builder = base(
                context,
                UPLOAD_CHANNEL_ID,
                ok ? "上传完成：" + fileName : "上传失败：" + fileName,
                contentIntent)
                .setContentText(text)
                .setOngoing(false)
                .setAutoCancel(true)
                .setPriority(ok
                        ? NotificationCompat.PRIORITY_DEFAULT
                        : NotificationCompat.PRIORITY_LOW);
        try {
            nm.notify(uploadIdOf(requestId), builder.build());
        } catch (Exception ignored) {
            // 通知失败不影响上传
        }
    }
}
