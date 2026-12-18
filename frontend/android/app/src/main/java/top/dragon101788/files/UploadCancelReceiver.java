package top.dragon101788.files;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** 通知栏上传进度上的「取消」按钮：移除通知并通知页面中止对应上传任务。 */
public class UploadCancelReceiver extends BroadcastReceiver {
    static final String ACTION = "top.dragon101788.files.upload.CANCEL";
    static final String EXTRA_REQUEST_ID = "requestId";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null || !ACTION.equals(intent.getAction())) return;
        String requestId = intent.getStringExtra(EXTRA_REQUEST_ID);
        if (requestId == null || requestId.isEmpty()) return;
        DownloadNotifier.cancelUpload(context, requestId);
        MainActivity.cancelUploadFromNotification(requestId);
    }
}
