package top.dragon101788.files;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

import androidx.core.app.RemoteInput;

/**
 * 通知栏直接回复：把用户输入的文字交给 MainActivity，由页面调用消息中心回复接口。
 */
public class InboxReplyReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null) return;
        CharSequence text = null;
        try {
            java.util.Map<String, CharSequence> results =
                    RemoteInput.getResultsFromIntent(intent);
            if (results != null) {
                text = results.get(InboxNotifier.KEY_TEXT_REPLY);
            }
        } catch (Exception ignored) {
            // 解析失败时忽略
        }
        if (text == null) text = intent.getCharSequenceExtra(InboxNotifier.EXTRA_REPLY_TEXT);
        String replyText = text == null ? "" : text.toString().trim();
        String threadId = intent.getStringExtra(InboxNotifier.EXTRA_THREAD_ID);
        if (replyText.isEmpty() || threadId == null || threadId.isEmpty()) return;

        int messageId = intent.getIntExtra(InboxNotifier.EXTRA_MESSAGE_ID, 0);
        String kind = intent.getStringExtra(InboxNotifier.EXTRA_KIND);
        if (kind == null) kind = "text";

        Context app = context.getApplicationContext();
        InboxNotifier.cancel(app, threadId);

        Intent open = new Intent(app, MainActivity.class);
        open.setAction(InboxNotifier.ACTION_OPEN_INBOX);
        open.putExtra(InboxNotifier.EXTRA_THREAD_ID, threadId);
        open.putExtra(InboxNotifier.EXTRA_MESSAGE_ID, messageId);
        open.putExtra(InboxNotifier.EXTRA_KIND, kind);
        open.putExtra(InboxNotifier.EXTRA_REPLY_TEXT, replyText);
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
