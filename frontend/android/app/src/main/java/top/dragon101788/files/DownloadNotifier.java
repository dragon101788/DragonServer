package top.dragon101788.files;

import android.app.Notification;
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
 * 下载通知：下载进行中显示带进度条的常驻通知，结束后更新为“已保存到 Download”或失败提示。
 * 同一 requestId 复用一个通知 id；Android 13+ 没有通知权限时静默跳过。
 */
final class DownloadNotifier {
    private static final String CHANNEL_ID = "dragon_downloads";
    private static final int BASE_ID = 43000;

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

    private static int idOf(String requestId) {
        return BASE_ID + Math.abs(String.valueOf(requestId).hashCode() % 2000);
    }

    private static NotificationCompat.Builder base(Context context, String title) {
        Intent open = new Intent(context, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent contentIntent = PendingIntent.getActivity(
                context,
                1,
                open,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL_ID)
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
        NotificationCompat.Builder builder = base(context, "正在下载 " + fileName)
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
        NotificationCompat.Builder builder = base(
                context,
                ok ? "下载完成：" + fileName : "下载未完成：" + fileName)
                .setContentText(text)
                .setOngoing(false)
                .setAutoCancel(true)
                .setPriority(ok
                        ? NotificationCompat.PRIORITY_DEFAULT
                        : NotificationCompat.PRIORITY_LOW);
        if (!ok) {
            builder.setProgress(100, 0, false);
        }
        try {
            nm.notify(idOf(requestId), builder.build());
        } catch (Exception ignored) {
            // 通知失败不影响下载
        }
    }
}
