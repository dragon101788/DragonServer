package top.dragon101788.files;

import android.annotation.SuppressLint;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;

import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;

/**
 * AI 回合运行期间的临时前台保活服务。
 *
 * <p>由前端在检测到有回合运行/等待回答时开启、全部结束后关闭：前台服务避免进程
 * 被系统冻结，PARTIAL_WAKE_LOCK / WifiLock 避免息屏后 CPU 与网络休眠，原生
 * Handler 定时驱动 WebView 里的 AI WebSocket 心跳与重连，保证息屏时也能收到
 * agent_turn_complete 事件并播放完成提示音。
 */
public class AiTaskService extends Service {
    private static final String CHANNEL_ID = "dragon_ai_task";
    private static final int NOTIFICATION_ID = 42812;
    private static final long TICK_MS = 15 * 1000L;

    private static volatile boolean active = false;
    private static volatile boolean running = false;

    private Handler handler;
    private PowerManager.WakeLock wakeLock;
    private WifiManager.WifiLock wifiLock;

    private final Runnable tick = new Runnable() {
        @Override
        public void run() {
            if (!running || !active || handler == null) return;
            if (!MainActivity.hasActivePage()) {
                active = false;
                stopSelf();
                return;
            }
            acquireLocks();
            MainActivity.evalAgentTick();
            handler.postDelayed(this, TICK_MS);
        }
    };

    /** 开启或关闭 AI 任务保活；开启失败时返回 false（前端安静降级）。 */
    public static boolean setActive(Context context, boolean enabled) {
        Context app = context.getApplicationContext();
        if (!enabled) {
            active = false;
            try {
                app.stopService(new Intent(app, AiTaskService.class));
            } catch (Exception ignored) {
                // 服务未运行时忽略
            }
            return true;
        }
        if (active) return true;
        active = true;
        try {
            Intent intent = new Intent(app, AiTaskService.class);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                app.startForegroundService(intent);
            } else {
                app.startService(intent);
            }
            return true;
        } catch (Exception ignored) {
            // 后台启动前台服务受限等情况下安静降级，不影响正常对话
            active = false;
            return false;
        }
    }

    public static void stop(Context context) {
        setActive(context, false);
    }

    public static boolean isActive() {
        return active;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        handler = new Handler(Looper.getMainLooper());
        createChannel();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (!active) {
            stopSelf();
            return START_NOT_STICKY;
        }
        try {
            Notification notification = buildNotification();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(
                        NOTIFICATION_ID,
                        notification,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE);
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
        } catch (Exception error) {
            active = false;
            stopSelf();
            return START_NOT_STICKY;
        }
        if (!running) {
            running = true;
            acquireLocks();
            if (handler == null) handler = new Handler(Looper.getMainLooper());
            handler.removeCallbacks(tick);
            handler.postDelayed(tick, TICK_MS);
        }
        return START_NOT_STICKY;
    }

    @Override
    public void onTaskRemoved(@Nullable Intent rootIntent) {
        active = false;
        stopSelf();
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        running = false;
        active = false;
        if (handler != null) handler.removeCallbacks(tick);
        releaseLocks();
        try {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } catch (Exception ignored) {
            // 服务未处于前台时忽略
        }
        super.onDestroy();
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager =
                (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return;
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                "AI 任务运行中",
                NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("AI 回合运行期间显示，保持后台连接以接收完成提醒");
        channel.setShowBadge(false);
        channel.enableVibration(false);
        channel.setSound(null, null);
        manager.createNotificationChannel(channel);
    }

    private Notification buildNotification() {
        Intent open = new Intent(this, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent contentIntent = PendingIntent.getActivity(
                this,
                0,
                open,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        return new NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_p2p)
                .setContentTitle("AI 任务运行中")
                .setContentText("正在后台执行，完成后会播放提示音")
                .setContentIntent(contentIntent)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setSilent(true)
                .setCategory(NotificationCompat.CATEGORY_SERVICE)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .build();
    }

    @SuppressLint("WakelockTimeout")
    @SuppressWarnings("deprecation")
    private void acquireLocks() {
        try {
            if (wakeLock == null || !wakeLock.isHeld()) {
                PowerManager power = (PowerManager) getSystemService(Context.POWER_SERVICE);
                if (power != null) {
                    if (wakeLock == null) {
                        wakeLock = power.newWakeLock(
                                PowerManager.PARTIAL_WAKE_LOCK, "DragonServer:aitask");
                        wakeLock.setReferenceCounted(false);
                    }
                    if (!wakeLock.isHeld()) wakeLock.acquire();
                }
            }
        } catch (Exception ignored) {
            // 个别系统限制唤醒锁时仍可依靠前台服务保活
        }
        try {
            WifiManager wifi =
                    (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            if (wifi != null && (wifiLock == null || !wifiLock.isHeld())) {
                if (wifiLock == null) {
                    wifiLock = wifi.createWifiLock(
                            WifiManager.WIFI_MODE_FULL_HIGH_PERF, "DragonServer:aitask");
                    if (wifiLock != null) wifiLock.setReferenceCounted(false);
                }
                if (wifiLock != null) wifiLock.acquire();
                if (wifiLock == null || !wifiLock.isHeld()) {
                    if (wifiLock != null) {
                        try {
                            wifiLock.release();
                        } catch (Exception ignored) {
                            // 忽略
                        }
                    }
                    wifiLock = wifi.createWifiLock(
                            WifiManager.WIFI_MODE_FULL, "DragonServer:aitask");
                    if (wifiLock != null) {
                        wifiLock.setReferenceCounted(false);
                        wifiLock.acquire();
                    }
                }
            }
        } catch (Exception ignored) {
            // Wi-Fi 锁获取失败不影响前台服务
        }
    }

    private void releaseLocks() {
        try {
            if (wakeLock != null) {
                if (wakeLock.isHeld()) wakeLock.release();
                wakeLock = null;
            }
        } catch (Exception ignored) {
            // 忽略释放异常
        }
        try {
            if (wifiLock != null) {
                if (wifiLock.isHeld()) wifiLock.release();
                wifiLock = null;
            }
        } catch (Exception ignored) {
            // 忽略释放异常
        }
    }
}
