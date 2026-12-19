package top.dragon101788.files;

import android.Manifest;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;

import androidx.core.app.NotificationCompat;
import androidx.core.app.RemoteInput;
import androidx.core.content.ContextCompat;

/**
 * 通用消息中心的系统通知。
 *
 * <p>高优先级通道（横幅 / 锁屏 / 声音 / 振动），点击打开消息中心对应会话；
 * question 类消息附带通知栏直接回复（RemoteInput）。
 */
public class InboxNotifier {
    public static final String CHANNEL_ID = "dragon_inbox";
    public static final String ACTION_OPEN_INBOX = "top.dragon101788.files.inbox.OPEN";
    public static final String ACTION_INBOX_REPLY = "top.dragon101788.files.inbox.REPLY";
    public static final String ACTION_CALENDAR_ACTION = "top.dragon101788.files.calendar.ACTION";
    public static final String EXTRA_THREAD_ID = "inbox_thread_id";
    public static final String EXTRA_MESSAGE_ID = "inbox_message_id";
    public static final String EXTRA_KIND = "inbox_kind";
    public static final String EXTRA_REPLY_TEXT = "inbox_reply_text";
    public static final String EXTRA_CALENDAR_ITEM_ID = "calendar_item_id";
    public static final String EXTRA_CALENDAR_ACTION = "calendar_action";
    public static final String KEY_TEXT_REPLY = "inbox_reply_input";

    private static int notificationId(String threadId) {
        String key = threadId == null ? "" : threadId;
        return 42850 + (Math.abs(key.hashCode()) % 1000);
    }

    private static void ensureChannel(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager =
                (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return;
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                "消息通知",
                NotificationManager.IMPORTANCE_HIGH);
        channel.setDescription("AI、脚本和其他用户发来的消息与提问");
        channel.enableVibration(true);
        channel.setShowBadge(true);
        manager.createNotificationChannel(channel);
    }

    public static boolean canNotify(Context context) {
        if (Build.VERSION.SDK_INT < 33) return true;
        return ContextCompat.checkSelfPermission(
                context, Manifest.permission.POST_NOTIFICATIONS)
                == PackageManager.PERMISSION_GRANTED;
    }

    public static boolean show(
            Context context,
            String threadId,
            String title,
            String body,
            String kind,
            int messageId) {
        Context app = context.getApplicationContext();
        ensureChannel(app);
        if (!canNotify(app)) return false;

        String safeThread = threadId == null ? "" : threadId;
        String safeTitle = title == null || title.isEmpty() ? "新消息" : title;
        String safeBody = body == null ? "" : body;
        String safeKind = kind == null ? "text" : kind;

        Intent open = new Intent(app, MainActivity.class);
        open.setAction(ACTION_OPEN_INBOX);
        open.putExtra(EXTRA_THREAD_ID, safeThread);
        open.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent contentIntent = PendingIntent.getActivity(
                app,
                notificationId(safeThread),
                open,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);

        NotificationCompat.Builder builder = new NotificationCompat.Builder(app, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_p2p)
                .setContentTitle(safeTitle)
                .setContentText(safeBody)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(safeBody))
                .setContentIntent(contentIntent)
                .setAutoCancel(true)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setDefaults(NotificationCompat.DEFAULT_ALL);

        if ("question".equals(safeKind) || "text".equals(safeKind) || "notice".equals(safeKind)) {
            RemoteInput remoteInput = new RemoteInput.Builder(KEY_TEXT_REPLY)
                    .setLabel("回复")
                    .build();
            Intent replyIntent = new Intent(app, InboxReplyReceiver.class);
            replyIntent.setAction(ACTION_INBOX_REPLY);
            replyIntent.putExtra(EXTRA_THREAD_ID, safeThread);
            replyIntent.putExtra(EXTRA_MESSAGE_ID, messageId);
            replyIntent.putExtra(EXTRA_KIND, safeKind);
            int replyFlags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                replyFlags |= PendingIntent.FLAG_MUTABLE;
            }
            PendingIntent replyPending = PendingIntent.getBroadcast(
                    app,
                    notificationId(safeThread) + 1,
                    replyIntent,
                    replyFlags);
            NotificationCompat.Action replyAction = new NotificationCompat.Action.Builder(
                    android.R.drawable.ic_menu_send,
                    "回复",
                    replyPending)
                    .addRemoteInput(remoteInput)
                    .setAllowGeneratedReplies(true)
                    .build();
            builder.addAction(replyAction);
        }

        NotificationManager manager =
                (NotificationManager) app.getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return false;
        try {
            manager.notify(notificationId(safeThread), builder.build());
            return true;
        } catch (Exception error) {
            return false;
        }
    }

    public static void cancel(Context context, String threadId) {
        Context app = context.getApplicationContext();
        NotificationManager manager =
                (NotificationManager) app.getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return;
        try {
            manager.cancel(notificationId(threadId));
        } catch (Exception ignored) {
            // 忽略
        }
    }

    private static NotificationCompat.Action calendarAction(
            Context app,
            String threadId,
            int itemId,
            String action,
            String label,
            int iconRes,
            int requestOffset) {
        Intent intent = new Intent(app, CalendarActionReceiver.class);
        intent.setAction(ACTION_CALENDAR_ACTION);
        intent.putExtra(EXTRA_THREAD_ID, threadId == null ? "" : threadId);
        intent.putExtra(EXTRA_CALENDAR_ITEM_ID, itemId);
        intent.putExtra(EXTRA_CALENDAR_ACTION, action);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }
        int base = notificationId(threadId);
        PendingIntent pending = PendingIntent.getBroadcast(
                app, base + requestOffset, intent, flags);
        return new NotificationCompat.Action.Builder(iconRes, label, pending).build();
    }

    /** 日历提醒通知：点击打开日历并定位条目，附带完成 / 稍后提醒快捷按钮。 */
    public static boolean showCalendar(
            Context context,
            String threadId,
            String title,
            String body,
            int itemId,
            boolean isTodo) {
        Context app = context.getApplicationContext();
        ensureChannel(app);
        if (!canNotify(app)) return false;

        String safeThread = threadId == null ? "" : threadId;
        String safeTitle = title == null || title.isEmpty() ? "日历提醒" : title;
        String safeBody = body == null ? "" : body;

        Intent open = new Intent(app, MainActivity.class);
        open.setAction(ACTION_OPEN_INBOX);
        open.putExtra(EXTRA_THREAD_ID, safeThread);
        open.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent contentIntent = PendingIntent.getActivity(
                app,
                notificationId(safeThread),
                open,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);

        NotificationCompat.Builder builder = new NotificationCompat.Builder(app, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_p2p)
                .setContentTitle(safeTitle)
                .setContentText(safeBody)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(safeBody))
                .setContentIntent(contentIntent)
                .setAutoCancel(true)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(NotificationCompat.CATEGORY_REMINDER)
                .setDefaults(NotificationCompat.DEFAULT_ALL);

        if (isTodo) {
            builder.addAction(calendarAction(
                    app, safeThread, itemId, "done",
                    "完成", android.R.drawable.ic_menu_agenda, 2));
        }
        builder.addAction(calendarAction(
                app, safeThread, itemId, "snooze:10",
                "稍后 10 分钟", android.R.drawable.ic_popup_reminder, 3));
        builder.addAction(calendarAction(
                app, safeThread, itemId, "snooze:60",
                "稍后 1 小时", android.R.drawable.ic_popup_reminder, 4));

        NotificationManager manager =
                (NotificationManager) app.getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return false;
        try {
            manager.notify(notificationId(safeThread), builder.build());
            return true;
        } catch (Exception error) {
            return false;
        }
    }
}
