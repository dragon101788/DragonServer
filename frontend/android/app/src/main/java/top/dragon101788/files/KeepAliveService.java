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

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayDeque;
import java.util.Date;
import java.util.Locale;

/**
 * 设备互联后台保活服务。
 *
 * <p>由用户在设备互联面板手动开启：前台服务（connectedDevice）保持进程存活，
 * 持有 PARTIAL_WAKE_LOCK / WifiLock 避免息屏后 CPU 与网络休眠，并通过原生
 * Handler 定时驱动 WebView 里的 P2P 心跳与重连（绕过浏览器后台定时器节流）。
 *
 * <p>超过用户选择的空闲时长（默认 30 分钟，可在客户端选择 10 分钟 / 30 分钟 /
 * 2 小时 / 6 小时 / 1 天）没有远程访问/传输时自动停止；用户关闭、退出登录、
 * Activity 销毁或从最近任务划掉时也会停止。
 */
public class KeepAliveService extends Service {
    public static final long DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000L;
    public static final String EXTRA_IDLE_TIMEOUT_MS = "idle_timeout_ms";
    private static final long MIN_IDLE_TIMEOUT_MS = 60 * 1000L;
    private static final long MAX_IDLE_TIMEOUT_MS = 30 * 24 * 60 * 60 * 1000L;
    private static final long TICK_MS = 20 * 1000L;
    private static final String CHANNEL_ID = "dragon_p2p_keepalive";
    private static final int NOTIFICATION_ID = 42811;
    private static final String ACTION_STOP = "top.dragon101788.files.keepalive.STOP";
    private static final String PREFS_NAME = "dragon_keepalive";
    private static final String PREF_IDLE_TIMEOUT_MS = "idle_timeout_ms";
    private static final String PREF_EVENTS = "events";
    private static final int MAX_EVENTS = 80;
    private static final long TICK_GAP_LOG_MS = 45_000L;

    private static volatile boolean running = false;
    private static volatile long idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS;
    private static volatile long lastActivityAt = 0L;
    private static volatile String lastStopReason = "";
    private static volatile boolean wakeLockHeld = false;
    private static volatile boolean wifiLockHeld = false;
    private static volatile long startedAtWall = 0L;
    private static volatile long lastTickWall = 0L;
    private static volatile long lastTickAckWall = 0L;
    private static volatile long lastTickSentWall = 0L;
    private static volatile boolean jsStalled = false;
    private static volatile int tickCount = 0;
    private static final ArrayDeque<String> events = new ArrayDeque<>();
    private static boolean eventsLoaded = false;
    private static boolean lastDoze = false;
    private static boolean lastInteractive = true;
    private static boolean lastPowerSave = false;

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
            long wall = System.currentTimeMillis();
            if (lastTickWall > 0 && wall - lastTickWall > TICK_GAP_LOG_MS) {
                recordEvent(
                        KeepAliveService.this,
                        "tick_gap",
                        ((wall - lastTickWall) / 1000) + "s");
            }
            lastTickWall = wall;
            tickCount += 1;
            if (lastTickSentWall > 0 && lastTickAckWall < lastTickSentWall && !jsStalled) {
                jsStalled = true;
                recordEvent(KeepAliveService.this, "js_tick_stalled", "previous tick got no ack");
            }
            logPowerState();
            // 息屏/省电策略可能回收唤醒锁或 Wi-Fi 锁，定时检查并重新持有。
            if (!wakeLockHeld || !wifiLockHeld) acquireLocks();
            long now = SystemClock.elapsedRealtime();
            if (lastActivityAt > 0 && now - lastActivityAt >= idleTimeoutMs) {
                MainActivity.evalInPage(
                        "window.__dragonKeepAliveChanged&&window.__dragonKeepAliveChanged('idle')");
                stopWithReason("idle");
                return;
            }
            lastTickSentWall = wall;
            MainActivity.evalTick(() -> {
                lastTickAckWall = System.currentTimeMillis();
                if (jsStalled) {
                    jsStalled = false;
                    recordEvent(KeepAliveService.this, "js_tick_resumed", "");
                }
            });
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

    // ---------------- 保活诊断事件 ----------------

    /** 记录一条诊断事件，面板与 Download 目录日志文件都能看到，便于排查息屏掉线。 */
    public static synchronized void recordEvent(Context context, String name, String detail) {
        ensureEventsLoaded(context);
        String text = new SimpleDateFormat("MM-dd HH:mm:ss", Locale.US).format(new Date());
        String safeDetail = detail == null ? "" : detail.trim();
        String line = text + " " + name + (safeDetail.isEmpty() ? "" : " " + safeDetail);
        events.addLast(line);
        while (events.size() > MAX_EVENTS) events.removeFirst();
        saveEvents(context);
        appendLogFile(line);
    }

    private static synchronized void ensureEventsLoaded(Context context) {
        if (eventsLoaded) return;
        eventsLoaded = true;
        if (context == null) return;
        try {
            String saved = context.getApplicationContext()
                    .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                    .getString(PREF_EVENTS, "");
            if (saved != null && !saved.isEmpty()) {
                for (String line : saved.split("\n")) {
                    if (!line.isEmpty()) events.addLast(line);
                }
                while (events.size() > MAX_EVENTS) events.removeFirst();
            }
        } catch (Exception ignored) {
            // 读取失败时从空日志开始
        }
    }

    private static synchronized void saveEvents(Context context) {
        if (context == null) return;
        try {
            StringBuilder builder = new StringBuilder();
            for (String line : events) {
                if (builder.length() > 0) builder.append('\n');
                builder.append(line);
            }
            context.getApplicationContext()
                    .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                    .edit()
                    .putString(PREF_EVENTS, builder.toString())
                    .apply();
        } catch (Exception ignored) {
            // 持久化失败只影响下次重启后的历史记录
        }
    }

    private static synchronized String eventsText() {
        StringBuilder builder = new StringBuilder();
        for (String line : events) {
            if (builder.length() > 0) builder.append('\n');
            builder.append(line);
        }
        return builder.toString();
    }

    @SuppressWarnings("deprecation")
    private static void appendLogFile(String line) {
        try {
            File dir = new File(android.os.Environment.getExternalStorageDirectory(), "Download");
            if (!dir.isDirectory()) return;
            File file = new File(dir, "DragonKeepAlive.log");
            if (file.length() > 256 * 1024L) {
                // 超过 256KB 时只保留文件后半段，避免无限增长。
                file.delete();
            }
            FileOutputStream out = new FileOutputStream(file, true);
            try {
                out.write((line + "\n").getBytes(StandardCharsets.UTF_8));
            } finally {
                out.close();
            }
        } catch (Exception ignored) {
            // 没有存储权限或写入失败时忽略
        }
    }

    private void logPowerState() {
        try {
            PowerManager power = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (power == null) return;
            boolean interactive = power.isInteractive();
            boolean powerSave = power.isPowerSaveMode();
            boolean doze = Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && power.isDeviceIdleMode();
            if (interactive != lastInteractive) {
                lastInteractive = interactive;
                recordEvent(this, interactive ? "screen_on" : "screen_off", "");
            }
            if (powerSave != lastPowerSave) {
                lastPowerSave = powerSave;
                recordEvent(this, powerSave ? "power_save_on" : "power_save_off", "");
            }
            if (doze != lastDoze) {
                lastDoze = doze;
                recordEvent(this, doze ? "doze_on" : "doze_off", "");
            }
        } catch (Exception ignored) {
            // 诊断日志失败不影响保活
        }
    }

    public static void start(Context context) {
        start(context, readSavedTimeout(context));
    }

    /** 开启或更新保活空闲超时；已运行时再次调用会更新时长并重置空闲计时。 */
    public static void start(Context context, long timeoutMs) {
        Context app = context.getApplicationContext();
        long normalized = normalizeTimeout(timeoutMs);
        idleTimeoutMs = normalized;
        saveTimeout(app, normalized);
        recordEvent(app, "start_request", formatTimeout(normalized));
        Intent intent = new Intent(app, KeepAliveService.class);
        intent.putExtra(EXTRA_IDLE_TIMEOUT_MS, normalized);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            app.startForegroundService(intent);
        } else {
            app.startService(intent);
        }
    }

    private static long normalizeTimeout(long timeoutMs) {
        if (timeoutMs <= 0) return DEFAULT_IDLE_TIMEOUT_MS;
        if (timeoutMs < MIN_IDLE_TIMEOUT_MS) return MIN_IDLE_TIMEOUT_MS;
        if (timeoutMs > MAX_IDLE_TIMEOUT_MS) return MAX_IDLE_TIMEOUT_MS;
        return timeoutMs;
    }

    private static long readSavedTimeout(Context context) {
        try {
            return normalizeTimeout(
                    context.getApplicationContext()
                            .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                            .getLong(PREF_IDLE_TIMEOUT_MS, DEFAULT_IDLE_TIMEOUT_MS));
        } catch (Exception ignored) {
            return DEFAULT_IDLE_TIMEOUT_MS;
        }
    }

    private static void saveTimeout(Context context, long timeoutMs) {
        try {
            context.getApplicationContext()
                    .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                    .edit()
                    .putLong(PREF_IDLE_TIMEOUT_MS, timeoutMs)
                    .apply();
        } catch (Exception ignored) {
            // 偏好写入失败时仍使用内存中的时长
        }
    }

    private static String formatTimeout(long timeoutMs) {
        long minute = 60 * 1000L;
        long hour = 60 * minute;
        long day = 24 * hour;
        if (timeoutMs >= day && timeoutMs % day == 0) return (timeoutMs / day) + " 天";
        if (timeoutMs >= hour && timeoutMs % hour == 0) return (timeoutMs / hour) + " 小时";
        long minutes = Math.max(1, Math.round(timeoutMs / (double) minute));
        return minutes + " 分钟";
    }

    public static void stop(Context context) {
        stop(context, "user");
    }

    /** Activity 销毁时停止保活，原因与用户手动关闭区分开便于诊断。 */
    public static void stopForActivity(Context context) {
        stop(context, "activity");
    }

    public static void stop(Context context, String reason) {
        lastStopReason = reason;
        recordEvent(context, "stop_request", reason);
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
            json.put("idleTimeoutMs", running ? idleTimeoutMs : readSavedTimeout(context));
            json.put("batteryIgnored", InstallSupport.ignoresBatteryOptimizations(context));
            json.put("notificationGranted", notificationGranted);
            json.put("storageGranted", LocalFs.hasStorageAccess(context));
            json.put("lastStopReason", lastStopReason);
            json.put("wakeLockHeld", wakeLockHeld);
            json.put("wifiLockHeld", wifiLockHeld);
            json.put("manufacturer", Build.MANUFACTURER);
            json.put("model", Build.MODEL);
            json.put("sdkInt", Build.VERSION.SDK_INT);
            json.put("startedAt", startedAtWall);
            json.put("lastTickAt", lastTickWall);
            json.put("lastTickAckAt", lastTickAckWall);
            json.put("jsStalled", jsStalled);
            json.put("tickCount", tickCount);
            ensureEventsLoaded(context);
            json.put("events", eventsText());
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
        if (intent != null && intent.hasExtra(EXTRA_IDLE_TIMEOUT_MS)) {
            long requested = normalizeTimeout(
                    intent.getLongExtra(EXTRA_IDLE_TIMEOUT_MS, DEFAULT_IDLE_TIMEOUT_MS));
            idleTimeoutMs = requested;
            saveTimeout(this, requested);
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
            startedAtWall = System.currentTimeMillis();
            lastTickWall = startedAtWall;
            lastTickAckWall = 0L;
            lastTickSentWall = 0L;
            jsStalled = false;
            tickCount = 0;
            lastActivityAt = SystemClock.elapsedRealtime();
            acquireLocks();
            registerNetworkCallback();
            recordEvent(
                    this,
                    "service_started",
                    "timeout=" + formatTimeout(idleTimeoutMs)
                            + " wake=" + wakeLockHeld
                            + " wifi=" + wifiLockHeld);
            logPowerState();
            handler.removeCallbacks(tick);
            handler.postDelayed(tick, TICK_MS);
        } else {
            lastActivityAt = SystemClock.elapsedRealtime();
            acquireLocks();
            try {
                NotificationManager manager =
                        (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
                if (manager != null) manager.notify(NOTIFICATION_ID, buildNotification());
            } catch (Exception ignored) {
                // 通知刷新失败不影响保活
            }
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
        if (lastStopReason.isEmpty()) {
            lastStopReason = "stopped";
            recordEvent(this, "service_destroyed", "no-reason");
        } else {
            recordEvent(this, "service_destroyed", lastStopReason);
        }
        super.onDestroy();
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void stopWithReason(String reason) {
        lastStopReason = reason;
        recordEvent(this, "stop_with_reason", reason);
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
        String duration = formatTimeout(idleTimeoutMs);
        return new NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_p2p)
                .setContentTitle("设备互联运行中")
                .setContentText("正在后台保持在线；约 " + duration + "无远程访问后自动结束")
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
            if (wakeLock == null || !wakeLock.isHeld()) {
                PowerManager power = (PowerManager) getSystemService(Context.POWER_SERVICE);
                if (power != null) {
                    if (wakeLock == null) {
                        wakeLock = power.newWakeLock(
                                PowerManager.PARTIAL_WAKE_LOCK, "DragonServer:keepalive");
                        wakeLock.setReferenceCounted(false);
                    }
                    wakeLock.acquire();
                }
            }
            wakeLockHeld = wakeLock != null && wakeLock.isHeld();
        } catch (Exception ignored) {
            wakeLockHeld = false;
            // 个别系统限制唤醒锁时仍可用前台服务继续尝试保活
        }
        try {
            WifiManager wifi =
                    (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            if (wifi != null) {
                if (wifiLock == null || !wifiLock.isHeld()) {
                    if (wifiLock == null) {
                        wifiLock = wifi.createWifiLock(
                                WifiManager.WIFI_MODE_FULL_HIGH_PERF, "DragonServer:keepalive");
                        if (wifiLock != null) wifiLock.setReferenceCounted(false);
                    }
                    if (wifiLock != null) wifiLock.acquire();
                    // 部分新系统不接受高速模式，退回普通模式保持 Wi-Fi 常开。
                    if (wifiLock == null || !wifiLock.isHeld()) {
                        if (wifiLock != null) {
                            try {
                                wifiLock.release();
                            } catch (Exception ignored) {
                                // 忽略
                            }
                        }
                        wifiLock = wifi.createWifiLock(
                                WifiManager.WIFI_MODE_FULL, "DragonServer:keepalive");
                        if (wifiLock != null) {
                            wifiLock.setReferenceCounted(false);
                            wifiLock.acquire();
                        }
                    }
                }
            }
            wifiLockHeld = wifiLock != null && wifiLock.isHeld();
        } catch (Exception ignored) {
            wifiLockHeld = false;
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
        wakeLockHeld = false;
        try {
            if (wifiLock != null) {
                if (wifiLock.isHeld()) wifiLock.release();
                wifiLock = null;
            }
        } catch (Exception ignored) {
            // 忽略释放异常
        }
        wifiLockHeld = false;
    }

    private void registerNetworkCallback() {
        try {
            connectivityManager =
                    (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (connectivityManager == null) return;
            networkCallback = new ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(Network network) {
                    recordEvent(KeepAliveService.this, "network_available", "");
                    MainActivity.evalInPage(
                            "window.__dragonP2pNetworkChanged&&window.__dragonP2pNetworkChanged()");
                }

                @Override
                public void onLost(Network network) {
                    recordEvent(KeepAliveService.this, "network_lost", "");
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
