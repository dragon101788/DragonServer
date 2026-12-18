package top.dragon101788.files;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** 通知栏「取消」按钮：取消原生分块写入并通知页面中止当前下载任务。 */
public class DownloadCancelReceiver extends BroadcastReceiver {
    static final String ACTION = "top.dragon101788.files.download.CANCEL";
    static final String EXTRA_REQUEST_ID = "requestId";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null || !ACTION.equals(intent.getAction())) return;
        String requestId = intent.getStringExtra(EXTRA_REQUEST_ID);
        if (requestId == null || requestId.isEmpty()) return;
        DownloadNotifier.cancel(context, requestId);
        DownloadSaver.discardBlob(context, requestId);
        MainActivity.cancelDownloadFromNotification(requestId);
    }
}
