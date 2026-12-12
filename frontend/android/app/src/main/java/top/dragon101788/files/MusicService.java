package top.dragon101788.files;

import android.app.PendingIntent;
import android.content.Intent;

import androidx.annotation.Nullable;
import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.common.Player;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.session.MediaSession;
import androidx.media3.session.MediaSessionService;

/**
 * 音乐后台播放服务。
 *
 * Media3 的 MediaSessionService 负责前台通知、锁屏/通知栏控制和蓝牙 AVRCP；
 * 播放本地文件时使用 127.0.0.1 的 LocalFsServer，播放云盘时走本地 /stream 代理，
 * 这样 ExoPlayer 不需要信任自签名证书，也支持 Range 拖动。
 */
public class MusicService extends MediaSessionService {
    private ExoPlayer player;
    private MediaSession session;

    @Override
    public void onCreate() {
        super.onCreate();
        AudioAttributes attributes = new AudioAttributes.Builder()
                .setUsage(C.USAGE_MEDIA)
                .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
                .build();
        player = new ExoPlayer.Builder(this)
                .setAudioAttributes(attributes, true)
                .setHandleAudioBecomingNoisy(true)
                .build();
        player.setWakeMode(C.WAKE_MODE_NETWORK);

        Intent intent = new Intent(this, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent pendingIntent = PendingIntent.getActivity(
                this,
                0,
                intent,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        session = new MediaSession.Builder(this, player)
                .setSessionActivity(pendingIntent)
                .build();
        player.addListener(new Player.Listener() {
            @Override
            public void onEvents(Player ignored, Player.Events events) {
                MainActivity.notifyMusicChanged();
            }
        });
    }

    @Nullable
    @Override
    public MediaSession onGetSession(MediaSession.ControllerInfo controllerInfo) {
        return session;
    }

    @Override
    public void onTaskRemoved(@Nullable Intent rootIntent) {
        // 息屏/划掉任务后继续播放；空闲时才退出服务。
        if (player == null || (!player.isPlaying() && player.getPlaybackState() != Player.STATE_BUFFERING)) {
            stopSelf();
        }
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        if (session != null) {
            session.release();
            session = null;
        }
        if (player != null) {
            player.release();
            player = null;
        }
        super.onDestroy();
    }
}
