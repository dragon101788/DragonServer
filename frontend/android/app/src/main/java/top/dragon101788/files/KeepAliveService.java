package top.dragon101788.files;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;

import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;

import org.json.JSONObject;

/**
 * 设备互联后台保活服务。
 *
 * <p>由用户在设备互联面板手动开启：前台服务（connectedDevice）保持进程存活，
 * 持有 PARTIAL_WAKE_LOCK / WifiLock 避免息屏后 CPU 与网络休眠，并通过原生
 * Handler 定时驱动 WebView 里的 P2P 心跳与重连（绕过浏览器后台定时器节流）。
 *
 * <p>约 {@link #IDLE_TIMEOUT_MS} 没有远程访问/传输时自动停止；用户关闭、
 * 退出登录、Activity 销毁或从最近任务划掉时也会停止。
 */
public class KeepAliveService extends Service {
    public static final long IDLE_TIMEOUT_MS = 30 * 60 * 1000L;
    private static final long TICK_MS = 20 * 1000L;
    private static final String CHANNEL_ID = "dragon_p2p_keepalive";
    private static final int NOTIFICATION_ID = 42811;
    private static final String ACTION_STOP = "top.dragon101788.files.keepalive.STOP";

    private static volatile boolean running = false;
    private static volatile long lastActivityAt = 0L;
    private static volatile String lastStopReason = "";

    private Handler handler;
    private PowerManager.WakeLock wakeLock;
    private WifiManager.WifiLock wifiLock;
    private ConnectivityManager connectivityManager;
    private ConnectivityManager.NetworkCallback networkCallback;

    private final Runnable tick = new Runnable() {
        @Override
        public void run() {
            if (!running || handler == null) return;
            if (!MainActivity.hasActivePage()) {
                stopWithReason("page");
                return;
            }
            long now = SystemClock.elapsedRealtime();
            if (lastActivityAt > 0 && now - lastActivityAt >= IDLE_TIMEOUT_MS) {
                MainActivity.evalInPage(
                        "window.__dragonKeepAliveChanged&&window.__dragonKeepAliveChanged('idle')");
                stopWithReason("idle");
                return;
            }
            MainActivity.evalInPage(
                    "window.__dragonP2pTick&&window.__dragonP2pTick()");
            handler.postDelayed(this, TICK_MS);
        }
    };

    public static boolean isRunning() {
        return running;
    }

    /** 远程访问/传输发生时调用，重置空闲计时。 */
    public static void touch() {
        if (running) lastActivityAt = SystemClock.elapsedRealtime();
    }

    public static void start(Context context) {
        Context app = context.getApplicationContext();
        Intent intent = new Intent(app, KeepAliveService.class);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            app.startForegroundService(intent);
        } else {
            app.startService(intent);
        }
    }

    public static void stop(Context context) {
        lastStopReason = "user";
        context.getApplicationContext().stopService(new Intent(context, KeepAliveService.class));
    }

    public static String stateJson(Context context) {
        JSONObject json = new JSONObject();
        try {
            boolean notificationGranted =
                    Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU
                            || ContextCompat.checkSelfPermission(
                                            context, Manifest.permission.POST_NOTIFICATIONS)
                                    == PackageManager.PERMISSION_GRANTED;
            json.put("running", running);
            json.put("idleTimeoutMs", IDLE_TIMEOUT_MS);
            json.put("batteryIgnored", InstallSupport.ignoresBatteryOptimizations(context));
            json.put("notificationGranted", notificationGranted);
            json.put("storageGranted", LocalFs.hasStorageAccess(context));
            json.put("lastStopReason", lastStopReason);
        } catch (Exception ignored) {
            // JSON 构造失败时返回空对象，前端使用默认值
        }
        return json.toString();
    }

    @Override
    public void onCreate() {
        super.onCreate();
        handler = new Handler(Looper.getMainLooper());
        createChannel();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            stopWithReason("user");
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
            stopSelf();
            return START_NOT_STICKY;
        }
        if (!running) {
            running = true;
            lastStopReason = "";
            lastActivityAt = SystemClock.elapsedRealtime();
            acquireLocks();
            registerNetworkCallback();
            handler.removeCallbacks(tick);
            handler.postDelayed(tick, TICK_MS);
        } else {
            lastActivityAt = SystemClock.elapsedRealtime();
        }
        return START_NOT_STICKY;
    }

    @Override
    public void onTaskRemoved(@Nullable Intent rootIntent) {
        // 从最近任务划掉 App 时 WebView 已销毁，无法继续维持 P2P，停止保活。
        stopWithReason("task");
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        running = false;
        if (handler != null) handler.removeCallbacks(tick);
        unregisterNetworkCallback();
        releaseLocks();
        try {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } catch (Exception ignored) {
            // 服务未处于前台时忽略
        }
        if (lastStopReason.isEmpty()) lastStopReason = "stopped";
        super.onDestroy();
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void stopWithReason(String reason) {
        lastStopReason = reason;
        if (handler != null) handler.removeCallbacks(tick);
        try {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } catch (Exception ignored) {
            // 服务未处于前台时忽略
        }
        stopSelf();
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager =
                (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return;
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                "设备互联保活",
                NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("在后台保持设备互联在线时显示");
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
        Intent stopIntent = new Intent(this, KeepAliveService.class).setAction(ACTION_STOP);
        PendingIntent stopPending = PendingIntent.getService(
                this,
                1,
                stopIntent,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        int minutes = (int) (IDLE_TIMEOUT_MS / 60000L);
        return new NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_p2p)
                .setContentTitle("设备互联运行中")
                .setContentText("正在后台保持在线；约 " + minutes + " 分钟无远程访问后自动结束")
                .setContentIntent(contentIntent)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setSilent(true)
                .setCategory(NotificationCompat.CATEGORY_SERVICE)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .addAction(0, "停止保活", stopPending)
                .build();
    }

    @SuppressLint("WakelockTimeout")
    @SuppressWarnings("deprecation")
    private void acquireLocks() {
        try {
            PowerManager power = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (power != null && wakeLock == null) {
                wakeLock = power.newWakeLock(
                        PowerManager.PARTIAL_WAKE_LOCK, "DragonServer:keepalive");
                wakeLock.setReferenceCounted(false);
                wakeLock.acquire();
            }
        } catch (Exception ignored) {
            // 个别系统限制唤醒锁时仍可用前台服务继续尝试保活
        }
        try {
            WifiManager wifi =
                    (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            if (wifi != null && wifiLock == null) {
                wifiLock = wifi.createWifiLock(
                        WifiManager.WIFI_MODE_FULL_HIGH_PERF, "DragonServer:keepalive");
                wifiLock.setReferenceCounted(false);
                wifiLock.acquire();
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

    private void registerNetworkCallback() {
        try {
            connectivityManager =
                    (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (connectivityManager == null) return;
            networkCallback = new ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(Network network) {
                    MainActivity.evalInPage(
                            "window.__dragonP2pNetworkChanged&&window.__dragonP2pNetworkChanged()");
                }
            };
            connectivityManager.registerDefaultNetworkCallback(networkCallback);
        } catch (Exception ignored) {
            networkCallback = null;
        }
    }

    private void unregisterNetworkCallback() {
        try {
            if (connectivityManager != null && networkCallback != null) {
                connectivityManager.unregisterNetworkCallback(networkCallback);
            }
        } catch (Exception ignored) {
            // 忽略注销异常
        }
        networkCallback = null;
    }
}
