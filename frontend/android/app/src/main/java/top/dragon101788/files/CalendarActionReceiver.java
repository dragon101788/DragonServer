package top.dragon101788.files;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * 日历提醒通知的快捷按钮（完成 / 稍后提醒）：
 * 取消通知并把操作交给 MainActivity，由页面调用日历接口。
 */
public class CalendarActionReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null) return;
        int itemId = intent.getIntExtra(InboxNotifier.EXTRA_CALENDAR_ITEM_ID, 0);
        String action = intent.getStringExtra(InboxNotifier.EXTRA_CALENDAR_ACTION);
        String threadId = intent.getStringExtra(InboxNotifier.EXTRA_THREAD_ID);
        if (itemId <= 0 || action == null || action.isEmpty()) return;

        Context app = context.getApplicationContext();
        if (threadId != null && !threadId.isEmpty()) {
            InboxNotifier.cancel(app, threadId);
        }

        Intent open = new Intent(app, MainActivity.class);
        open.setAction(InboxNotifier.ACTION_CALENDAR_ACTION);
        open.putExtra(InboxNotifier.EXTRA_CALENDAR_ITEM_ID, itemId);
        open.putExtra(InboxNotifier.EXTRA_CALENDAR_ACTION, action);
        open.putExtra(InboxNotifier.EXTRA_THREAD_ID, threadId);
        open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK
                | Intent.FLAG_ACTIVITY_SINGLE_TOP
                | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        try {
            app.startActivity(open);
        } catch (Exception ignored) {
            // 系统限制后台启动时忽略
        }
    }
}
